// CloudFormation drift: what was changed outside CloudFormation since the last
// deploy, such as an edit in the console. Sync compares the code with the
// deployed template and can't see that. Detection runs in AWS, takes seconds to
// minutes, and only starts when the user asks for it.

import type { StackDriftStatus, StackResourceDrift } from "@aws-sdk/client-cloudformation";
import { mapWithLimit } from "./app-status";
import { type AwsLive, explainAwsError, type LiveResource, nestedStackArn, type StackDrift, worstDrift } from "./aws";
import type { AssemblyModel, StackInfo } from "./model";

export interface DriftedProperty {
	/** Path in the resource's properties, such as "/Environment/Variables/STAGE". */
	path: string;
	/** What the deployed template says. Undefined when the property was added outside it. */
	expected?: string;
	/** What the resource has now. Undefined when the property was removed. */
	actual?: string;
}

export interface DriftedResource {
	logicalId: string;
	type: string;
	/** Construct path of the nested stack the resource is deployed in. */
	nestedStack?: string;
	deleted: boolean;
	properties: DriftedProperty[];
}

/** One finished detection, nested stacks included. */
export interface DriftReport extends StackDrift {
	checkedAt: string;
	resources: DriftedResource[];
	/** How many resources CloudFormation compared. */
	compared: number;
	/** Types of the resources it didn't compare, one entry per resource. */
	notCompared: string[];
	/** Parts that couldn't be checked, e.g. "no permission for cloudformation:DetectStackDrift". */
	warnings: string[];
}

type DriftCalls = Pick<AwsLive, "resourcesOf" | "startDriftDetection" | "driftDetection" | "resourceDrifts">;

export interface DetectOptions {
	signal: AbortSignal;
	pollMs?: number;
	timeoutMs?: number;
}

/** CloudFormation never compares these: metadata isn't a resource, and a nested stack is checked on its own. */
const NEVER_COMPARED = new Set(["AWS::CDK::Metadata", "AWS::CloudFormation::Stack"]);

/** Runs a detection on a stack and on each of its nested stacks, which CloudFormation leaves out. */
export async function detectDrift(
	aws: DriftCalls,
	model: AssemblyModel,
	stack: StackInfo,
	opts: DetectOptions,
): Promise<DriftReport> {
	const deployed = await aws.resourcesOf(model, stack);
	const targets: { name: string; nestedStack?: string }[] = [{ name: stack.stackName }];
	const warnings: string[] = [];
	for (const nested of stack.nested) {
		const arn = nestedStackArn(deployed, nested);
		if (arn) targets.push({ name: arn, nestedStack: nested.path });
		else warnings.push(`${nested.path}: nested stack not deployed`);
	}

	const parts = await mapWithLimit(targets, 4, async ({ name, nestedStack }) => {
		try {
			return { nestedStack, ...(await detectOne(aws, stack, name, opts)) };
		} catch (err) {
			// The stack itself has to be readable. A nested one that isn't is a gap in the answer.
			if (!nestedStack || opts.signal.aborted) throw err;
			return { nestedStack, status: "UNKNOWN" as const, drifts: [], warning: explainAwsError(err) };
		}
	});

	const resources: DriftedResource[] = [];
	const compared = new Set<string>();
	const key = (nestedStack: string | undefined, logicalId: string | undefined) => `${nestedStack ?? ""}|${logicalId}`;
	for (const { nestedStack, drifts, warning } of parts) {
		if (warning) warnings.push(nestedStack ? `${nestedStack}: ${warning}` : warning);
		for (const drift of drifts) {
			const status = drift.StackResourceDriftStatus;
			if (status === "IN_SYNC" || status === "MODIFIED" || status === "DELETED") {
				compared.add(key(nestedStack, drift.LogicalResourceId));
			}
			if (status === "MODIFIED" || status === "DELETED") resources.push(driftedResource(drift, nestedStack));
		}
	}
	return {
		status: worstDrift(parts.map((part) => part.status)),
		checkedAt: new Date().toISOString(),
		resources,
		compared: compared.size,
		notCompared: deployed.filter((r) => isGap(r) && !compared.has(key(r.nestedStack, r.logicalId))).map((r) => r.type),
		warnings,
	};
}

const isGap = ({ type }: LiveResource) => !NEVER_COMPARED.has(type);

async function detectOne(aws: DriftCalls, stack: StackInfo, name: string, opts: DetectOptions) {
	const { signal, pollMs = 3000, timeoutMs = 15 * 60_000 } = opts;
	const deadline = Date.now() + timeoutMs;
	const id = await aws.startDriftDetection(stack, name);
	for (;;) {
		signal.throwIfAborted();
		const detection = await aws.driftDetection(stack, id);
		if (detection.DetectionStatus !== "DETECTION_IN_PROGRESS") {
			const failed = detection.DetectionStatus === "DETECTION_FAILED";
			// A failed detection still has the resources it could compare.
			const drifts = await aws.resourceDrifts(stack, name);
			const status: StackDriftStatus | undefined =
				failed && detection.StackDriftStatus !== "DRIFTED" ? "UNKNOWN" : detection.StackDriftStatus;
			return {
				status,
				drifts,
				warning: failed ? (detection.DetectionStatusReason ?? "drift detection failed") : undefined,
			};
		}
		if (Date.now() > deadline) throw new Error("Drift detection timed out. CloudFormation is still running it.");
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
}

function driftedResource(drift: StackResourceDrift, nestedStack: string | undefined): DriftedResource {
	return {
		logicalId: drift.LogicalResourceId ?? "",
		type: drift.ResourceType ?? "",
		nestedStack,
		deleted: drift.StackResourceDriftStatus === "DELETED",
		properties: (drift.PropertyDifferences ?? []).map((difference) => ({
			path: difference.PropertyPath ?? "",
			// CloudFormation writes the missing side as the text "null".
			expected: difference.DifferenceType === "ADD" ? undefined : difference.ExpectedValue,
			actual: difference.DifferenceType === "REMOVE" ? undefined : difference.ActualValue,
		})),
	};
}

/** The detections of this window: which stacks are being checked, and the last answer for each. */
export class DriftChecks {
	readonly reports = new Map<string, DriftReport>();
	readonly errors = new Map<string, string>();
	/** How many detections have ended. A quick one can start and end between two states of the page. */
	finished = 0;
	private readonly active = new Map<string, AbortController>();

	/** `changed` is called when a detection starts and when it ends. */
	constructor(private readonly changed: () => void) {}

	get running(): string[] {
		return [...this.active.keys()];
	}

	/** Starts a detection, unless one is running for this stack. Never rejects: a failure is kept in `errors`. */
	async run(stackPath: string, detect: (signal: AbortSignal) => Promise<DriftReport>): Promise<void> {
		if (this.active.has(stackPath)) return;
		const run = new AbortController();
		this.active.set(stackPath, run);
		this.errors.delete(stackPath);
		this.changed();
		try {
			const report = await detect(run.signal);
			if (!run.signal.aborted) this.reports.set(stackPath, report);
		} catch (err) {
			if (!run.signal.aborted) this.errors.set(stackPath, explainAwsError(err));
		}
		if (run.signal.aborted) return;
		this.active.delete(stackPath);
		this.finished++;
		this.changed();
	}

	/** Another app, environment or account: running detections are dropped, and nothing known applies. */
	forget() {
		for (const run of this.active.values()) run.abort();
		this.active.clear();
		this.reports.clear();
		this.errors.clear();
	}
}
