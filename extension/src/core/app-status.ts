// Argo CD-style status for every stack: is what's deployed what the code says
// (sync), and is it working (health). Plus the inputs for the live pages: the
// metrics worth charting for a stack, and recent deploy events across the app.

import {
	type AlarmState,
	type AwsLive,
	constructPathsIn,
	type EcsServiceState,
	explainAwsError,
	type LiveResource,
	type LiveStackSummary,
	type MetricQuery,
	pendingChanges,
	type StackDrift,
} from "./aws";
import type { AssemblyDiff } from "./diff";
import type { AssemblyModel, StackInfo } from "./model";

/** Same vocabulary as Argo CD, so it reads the same to anyone who has used it. */
export type SyncStatus = "Synced" | "OutOfSync" | "Missing" | "Unknown";
export type HealthStatus = "Healthy" | "Progressing" | "Degraded" | "Missing" | "Unknown";

export interface StackStatus {
	stackPath: string;
	stackName: string;
	region: string;
	sync: SyncStatus;
	health: HealthStatus;
	/** Why the health is what it is, in plain words. Empty when healthy. */
	reasons: string[];
	cfnStatus?: string;
	lastUpdated?: string;
	stackId?: string;
	/** What deploying the local code would change. */
	pending?: AssemblyDiff;
	/** Changes made outside CloudFormation, as of the last detection. Separate from sync and health. */
	drift?: StackDrift;
	alarms: (AlarmState & { constructPath?: string })[];
	services: (EcsServiceState & { constructPath?: string })[];
	/** Reads that failed, e.g. "ECS services: no permission for ecs:DescribeServices". */
	warnings: string[];
	error?: string;
	checkedAt: string;
}

export interface DeployEvent {
	time: string;
	stackPath: string;
	stackName: string;
	logicalId: string;
	type?: string;
	status: string;
	reason?: string;
	constructPath?: string;
}

/**
 * Checks every stack, a few at a time, reporting each one as soon as it's known.
 * Once `signal` is aborted, the stacks not asked yet are skipped.
 */
export async function checkApp(
	aws: AwsLive,
	model: AssemblyModel,
	summaries: LiveStackSummary[],
	onStatus: (status: StackStatus) => void,
	signal: AbortSignal,
): Promise<void> {
	const byPath = new Map(summaries.map((s) => [s.stackPath, s]));
	await mapWithLimit([...model.stacks.values()], 4, async (stack) => {
		if (signal.aborted) return;
		onStatus(await checkStack(aws, model, stack, byPath.get(stack.path)));
	});
}

export async function checkStack(
	aws: AwsLive,
	model: AssemblyModel,
	stack: StackInfo,
	summary: LiveStackSummary | undefined,
): Promise<StackStatus> {
	const base = {
		stackPath: stack.path,
		stackName: stack.stackName,
		region: summary?.region ?? stack.region ?? "",
		cfnStatus: summary?.rawStatus,
		lastUpdated: summary?.lastUpdated,
		stackId: summary?.stackId,
		drift: summary?.drift,
		alarms: [],
		services: [],
		reasons: [],
		warnings: [],
		checkedAt: new Date().toISOString(),
	};
	if (!summary || summary.status === "other-account" || summary.status === "unreadable") {
		return { ...base, sync: "Unknown", health: "Unknown", error: summary?.error ?? "No deploy status available." };
	}
	if (summary.status === "not-deployed") {
		return { ...base, sync: "Missing", health: "Missing", reasons: ["not deployed"] };
	}

	// Every read stands alone. A role that can read CloudFormation but not ECS
	// still gets a correct sync status, and health says what it couldn't see.
	const warnings: string[] = [];
	const attempt = async <T>(what: string, run: () => Promise<T>): Promise<T | undefined> => {
		try {
			return await run();
		} catch (err) {
			warnings.push(`${what}: ${explainAwsError(err)}`);
			return undefined;
		}
	};

	const [deployed, resources] = await Promise.all([
		attempt("deployed template", () => aws.deployedTemplate(stack, summary)),
		attempt("stack resources", () => aws.resourcesOf(model, stack)),
	]);
	const pending = await attempt("local template", async () =>
		deployed ? pendingChanges(aws, model, stack, deployed, resources) : undefined,
	);
	const [alarms, services] = resources
		? await Promise.all([
				attempt("CloudWatch alarms", () => alarmsOf(aws, summary.region, resources, stack.account)),
				attempt("ECS services", () => servicesOf(aws, summary.region, resources, stack.account)),
			])
		: [undefined, undefined];

	const judged = judgeHealth(summary, alarms ?? [], services ?? []);
	// Bad news stands even with gaps; "Healthy" only when everything could be checked.
	const sawEverything = resources !== undefined && alarms !== undefined && services !== undefined;
	const health = judged.health === "Healthy" && !sawEverything ? "Unknown" : judged.health;
	return {
		...base,
		sync: !pending ? "Unknown" : pending.totals.resources > 0 ? "OutOfSync" : "Synced",
		health,
		reasons: judged.reasons,
		warnings,
		pending,
		alarms: alarms ?? [],
		services: services ?? [],
	};
}

/**
 * Health, worst first: a failed deploy or a firing alarm is Degraded; a deploy
 * or an ECS rollout in flight is Progressing; anything short of its desired
 * task count without a rollout is Degraded.
 */
export function judgeHealth(
	summary: LiveStackSummary,
	alarms: AlarmState[],
	services: EcsServiceState[],
): { health: HealthStatus; reasons: string[] } {
	const degraded: string[] = [];
	const progressing: string[] = [];

	if (summary.status === "failed") degraded.push(`last deploy ended in ${summary.rawStatus}`);
	if (summary.status === "in-progress") progressing.push(`deploying (${summary.rawStatus})`);
	for (const alarm of alarms) if (alarm.state === "ALARM") degraded.push(`alarm ${alarm.name} is firing`);
	for (const service of services) {
		if (service.running >= service.desired) continue;
		const tasks = `${service.name}: ${service.running}/${service.desired} tasks running`;
		if (service.rollout === "IN_PROGRESS" || service.pending > 0) progressing.push(tasks);
		else degraded.push(tasks);
	}

	if (degraded.length > 0) return { health: "Degraded", reasons: [...degraded, ...progressing] };
	if (progressing.length > 0) return { health: "Progressing", reasons: progressing };
	return { health: "Healthy", reasons: [] };
}

async function alarmsOf(aws: AwsLive, region: string, resources: LiveResource[], account?: string) {
	const alarmResources = resources.filter((r) => r.type === "AWS::CloudWatch::Alarm" && r.physicalId);
	if (alarmResources.length === 0) return [];
	const constructOf = new Map(alarmResources.map((r) => [r.physicalId, r.constructPath]));
	const states = await aws.alarmStates(region, [...constructOf.keys()] as string[], account);
	return states.map((state) => ({ ...state, constructPath: constructOf.get(state.name) }));
}

async function servicesOf(aws: AwsLive, region: string, resources: LiveResource[], account?: string) {
	const serviceResources = resources.filter((r) => r.type === "AWS::ECS::Service" && r.physicalId?.startsWith("arn:"));
	if (serviceResources.length === 0) return [];
	const constructOf = new Map(serviceResources.map((r) => [r.physicalId, r.constructPath]));
	const states = await aws.ecsServices(region, [...constructOf.keys()] as string[], account);
	return states.map((state) => ({ ...state, constructPath: constructOf.get(state.arn) }));
}

/**
 * The CloudWatch metrics worth a chart for these resources: errors and load for
 * functions, CPU and memory for ECS services, backlog for queues, capacity for
 * tables. Capped, so a huge stack doesn't turn into a wall of charts.
 */
export function metricQueriesFor(resources: LiveResource[], limit = 24): MetricQuery[] {
	const queries: MetricQuery[] = [];
	for (const resource of resources) {
		const id = resource.physicalId;
		const owner = resource.constructPath ?? resource.logicalId;
		if (!id) continue;
		const add = (
			label: string,
			namespace: string,
			metric: string,
			dimensions: Record<string, string>,
			stat: MetricQuery["stat"],
			unit?: string,
		) => queries.push({ label, resource: owner, namespace, metric, dimensions, stat, unit });

		switch (resource.type) {
			case "AWS::Lambda::Function":
				add("Invocations", "AWS/Lambda", "Invocations", { FunctionName: id }, "Sum");
				add("Errors", "AWS/Lambda", "Errors", { FunctionName: id }, "Sum");
				add("Duration", "AWS/Lambda", "Duration", { FunctionName: id }, "Average", "ms");
				break;
			case "AWS::ECS::Service": {
				const [, cluster, service] = id.match(/service\/([^/]+)\/(.+)$/) ?? [];
				if (!cluster || !service) break;
				add("CPU", "AWS/ECS", "CPUUtilization", { ClusterName: cluster, ServiceName: service }, "Average", "%");
				add("Memory", "AWS/ECS", "MemoryUtilization", { ClusterName: cluster, ServiceName: service }, "Average", "%");
				break;
			}
			case "AWS::SQS::Queue": {
				// The physical id of a queue is its URL; metrics use the name at the end of it.
				const queue = id.split("/").pop() ?? id;
				add("Messages waiting", "AWS/SQS", "ApproximateNumberOfMessagesVisible", { QueueName: queue }, "Maximum");
				add("Oldest message age", "AWS/SQS", "ApproximateAgeOfOldestMessage", { QueueName: queue }, "Maximum", "s");
				break;
			}
			case "AWS::DynamoDB::Table":
				add("Read capacity used", "AWS/DynamoDB", "ConsumedReadCapacityUnits", { TableName: id }, "Sum");
				add("Write capacity used", "AWS/DynamoDB", "ConsumedWriteCapacityUnits", { TableName: id }, "Sum");
				break;
		}
	}
	return queries.slice(0, limit);
}

/**
 * Deploy events from the last `windowMs` across the app, newest first, each
 * pinned to the construct it belongs to. Only stacks updated in that window
 * are asked, so this stays cheap on a large app.
 */
export async function recentDeployEvents(
	aws: AwsLive,
	model: AssemblyModel,
	summaries: LiveStackSummary[],
	windowMs: number,
): Promise<{ events: DeployEvent[]; skipped: string[] }> {
	const since = Date.now() - windowMs;
	const active = summaries.filter(
		(s) => s.status === "in-progress" || (s.lastUpdated && new Date(s.lastUpdated).getTime() > since),
	);
	const skipped: string[] = [];
	const perStack = await mapWithLimit(active, 3, async (summary) => {
		const stack = model.stacks.get(summary.stackPath);
		if (!stack) return [];
		const constructPathOf = constructPathsIn(model, stack);
		// One stack that can't be read shouldn't hide the others.
		const events = await aws.eventsSince(stack, since).catch((err) => {
			skipped.push(`${stack.displayName} (${explainAwsError(err)})`);
			return [];
		});
		return events.map((event): DeployEvent => {
			const constructPath = constructPathOf.get(event.LogicalResourceId ?? "");
			return {
				time: event.Timestamp?.toISOString() ?? "",
				stackPath: stack.path,
				stackName: stack.stackName,
				logicalId: event.LogicalResourceId ?? "",
				type: event.ResourceType,
				status: event.ResourceStatus ?? "",
				reason: event.ResourceStatusReason,
				constructPath,
			};
		});
	});
	return { events: perStack.flat().sort((a, b) => b.time.localeCompare(a.time)), skipped };
}

/** Like Promise.all over `items`, but with at most `limit` calls in flight. */
export async function mapWithLimit<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await run(items[index]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}
