// Made-up AWS answers for the sample app, for the VS Code test and the
// screenshots: no call leaves the machine. Between them the six stacks show
// every state: in sync, out of sync, deploying, failed, alarming, not deployed.

import * as fs from "node:fs";
import {
	type AlarmState,
	AwsLive,
	constructPathsIn,
	type DeployFailure,
	type LiveResource,
	type LiveStackDetail,
	type LiveStackSummary,
	type MetricQuery,
	pendingChanges,
} from "../core/aws";
import type { AssemblyModel, StackInfo } from "../core/model";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const HOUR = 3600_000;
const ECS_SERVICE = `arn:aws:ecs:${REGION}:${ACCOUNT}:service/shop/fraud-check`;

type Template = { Resources: Record<string, { Type: string; Properties: Record<string, unknown> }> };

const STATUS: Record<string, string | undefined> = {
	"/Dev/Orders": "UPDATE_ROLLBACK_COMPLETE",
	"/Dev/Payments": "UPDATE_IN_PROGRESS",
	"/Dev/Catalog": undefined,
};

/** In sync with the code, but its function was changed in the console. */
const DRIFTED = "/Prod/Catalog";

/** What is deployed is the local template, except for these stacks. */
const DEPLOYED: Record<string, (template: Template) => void> = {
	"/Prod/Orders": (template) => {
		for (const { Type, Properties } of Object.values(template.Resources)) {
			if (Type === "AWS::Lambda::Function") Properties.MemorySize = 256;
			if (Type === "AWS::DynamoDB::Table") Properties.KeySchema = [{ AttributeName: "id", KeyType: "HASH" }];
		}
	},
	"/Prod/Payments": (template) => {
		template.Resources.LegacyAuditQueue = { Type: "AWS::SQS::Queue", Properties: { MessageRetentionPeriod: 345600 } };
	},
};

export interface Demo {
	/** Set to make signing in fail with this message. */
	signInError?: string;
	/** How many times each call was made. */
	calls: Record<string, number>;
}

/** Replaces every AWS call of AwsLive in this process. */
export function installDemoAws(): Demo {
	const demo: Demo = { calls: {} };
	const answers: Partial<Record<keyof AwsLive, (...args: never[]) => Promise<unknown>>> = {
		identity: async () => {
			if (demo.signInError) throw new Error(demo.signInError);
			return { account: ACCOUNT, arn: `arn:aws:sts::${ACCOUNT}:assumed-role/ReadOnly/demo` };
		},
		summaries: async (model: AssemblyModel) => [...model.stacks.values()].map((stack) => summaryOf(model, stack)),
		deployedTemplate: async (stack: StackInfo) => deployedTemplate(stack),
		resourcesOf: async (model: AssemblyModel, stack: StackInfo) => resourcesOf(model, stack),
		detail: async (model: AssemblyModel, stack: StackInfo) => detailOf(model, stack),
		alarmStates: async (_region: string, names: string[]) => names.map(alarmState),
		ecsServices: async () => [
			{ arn: ECS_SERVICE, name: "fraud-check", desired: 3, running: 2, pending: 1, rollout: "IN_PROGRESS" },
		],
		metricSeries: async (_region: string, queries: MetricQuery[], hours: number) =>
			queries.map((query, i) => ({ ...query, points: points(query, hours, i * 11) })),
		eventsSince: async (stack: StackInfo, since: number) => eventsOf(stack).filter((e) => Number(e.Timestamp) > since),
		recentLogs: async () => logLines(),
		startDriftDetection: async () => "detection",
		driftDetection: async () => ({ DetectionStatus: "DETECTION_COMPLETE", StackDriftStatus: "DRIFTED" }),
		resourceDrifts: async (stack: StackInfo) => driftsOf(stack),
	};
	for (const [name, answer] of Object.entries(answers)) {
		const counted = (...args: never[]) => {
			demo.calls[name] = (demo.calls[name] ?? 0) + 1;
			return answer(...args);
		};
		Object.assign(AwsLive.prototype, { [name]: counted });
	}
	return demo;
}

function summaryOf(model: AssemblyModel, stack: StackInfo): LiveStackSummary {
	const base = { stackPath: stack.path, stackName: stack.stackName, region: REGION, account: stack.account };
	const rawStatus = stack.path in STATUS ? STATUS[stack.path] : "UPDATE_COMPLETE";
	if (!rawStatus) return { ...base, status: "not-deployed" };
	const index = [...model.stacks.keys()].indexOf(stack.path);
	const deploying = rawStatus.endsWith("IN_PROGRESS");
	return {
		...base,
		status: deploying ? "in-progress" : rawStatus.includes("ROLLBACK") ? "failed" : "deployed",
		rawStatus,
		lastUpdated: new Date(Date.now() - (deploying ? HOUR / 20 : (2 + index * 9) * HOUR)).toISOString(),
		stackId: `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/${stack.stackName}/0000000${index}`,
		drift:
			stack.path === DRIFTED
				? { status: "Drifted", checkedAt: new Date(Date.now() - HOUR).toISOString() }
				: { status: "NotChecked" },
	};
}

function deployedTemplate(stack: StackInfo): Template {
	const template = JSON.parse(fs.readFileSync(stack.templateFile, "utf8")) as Template;
	DEPLOYED[stack.path]?.(template);
	return template;
}

function resourcesOf(model: AssemblyModel, stack: StackInfo): LiveResource[] {
	const resources: LiveResource[] = [...constructPathsIn(model, stack)].map(([logicalId, constructPath]) => ({
		logicalId,
		constructPath,
		physicalId: `${stack.stackName}-${logicalId}`.slice(0, 64),
		type: model.resources.get(constructPath)?.type ?? "",
		status: "UPDATE_COMPLETE",
	}));
	if (stack.path === "/Dev/Payments") {
		resources[0].status = "UPDATE_IN_PROGRESS";
		resources.push({
			logicalId: "FraudCheck",
			physicalId: ECS_SERVICE,
			type: "AWS::ECS::Service",
			status: "CREATE_COMPLETE",
		});
	}
	return resources;
}

async function detailOf(model: AssemblyModel, stack: StackInfo): Promise<LiveStackDetail> {
	const summary = summaryOf(model, stack);
	if (summary.status === "not-deployed") return { ...summary, resources: [], failures: [], warnings: [] };
	const resources = resourcesOf(model, stack);
	const nested = { deployedNestedTemplate: async () => undefined };
	return {
		...summary,
		resources,
		failures: summary.status === "failed" ? [failureIn(resources)] : [],
		pending: await pendingChanges(nested, model, stack, deployedTemplate(stack), resources),
		warnings: [],
	};
}

function driftsOf(stack: StackInfo) {
	return Object.entries(deployedTemplate(stack).Resources).map(([LogicalResourceId, { Type }]) => {
		const changed = Type === "AWS::Lambda::Function";
		return {
			LogicalResourceId,
			ResourceType: Type,
			StackResourceDriftStatus: changed ? "MODIFIED" : /IAM|Permission/.test(Type) ? "NOT_CHECKED" : "IN_SYNC",
			PropertyDifferences: changed
				? [
						{ PropertyPath: "/MemorySize", ExpectedValue: "512", ActualValue: "2048", DifferenceType: "NOT_EQUAL" },
						{ PropertyPath: "/Timeout", ExpectedValue: "null", ActualValue: "60", DifferenceType: "ADD" },
					]
				: [],
		};
	});
}

function failureIn(resources: LiveResource[]): DeployFailure {
	const lambda = resources.find((r) => r.type === "AWS::Lambda::Function") as LiveResource;
	return {
		logicalId: lambda.logicalId,
		type: lambda.type,
		constructPath: lambda.constructPath,
		status: "UPDATE_FAILED",
		reason: "Resource handler returned message: \"'MemorySize' value failed to satisfy constraint\" (Status Code: 400)",
	};
}

function alarmState(name: string): AlarmState {
	const firing = name.includes("Prod-Payments");
	return {
		name,
		state: firing ? "ALARM" : "OK",
		reason: firing ? "Threshold Crossed: 3 datapoints [9, 12, 8] were greater than the threshold (5)." : undefined,
		since: new Date(Date.now() - 2 * HOUR).toISOString(),
	};
}

/** Smooth, repeatable numbers, so the charts look the same on every run. */
function points(query: MetricQuery, hours: number, seed: number) {
	const step = 300_000;
	const base = { Invocations: 40, Errors: 0.4, Duration: 120 }[query.label] ?? 10;
	const end = Math.floor(Date.now() / step) * step;
	return Array.from({ length: (hours * HOUR) / step + 1 }, (_, i) => {
		const wave = Math.sin((i + seed) / 5) * 0.3 + Math.sin((i * 7 + seed) / 3) * 0.1;
		return { time: end - hours * HOUR + i * step, value: Number((base * (1 + wave)).toFixed(2)) };
	});
}

function eventsOf(stack: StackInfo) {
	const template = deployedTemplate(stack);
	const updated = Object.entries(template.Resources).filter(([, r]) => /Lambda::Function|Queue$/.test(r.Type));
	const failed = STATUS[stack.path]?.includes("ROLLBACK");
	return updated.map(([logicalId, { Type }], i) => ({
		LogicalResourceId: logicalId,
		ResourceType: Type,
		ResourceStatus: failed && i === 0 ? "UPDATE_FAILED" : "UPDATE_COMPLETE",
		ResourceStatusReason: failed && i === 0 ? "'MemorySize' value failed to satisfy constraint" : undefined,
		Timestamp: new Date(Date.now() - (2 + i * 7) * HOUR),
	}));
}

function logLines() {
	return Array.from({ length: 30 }, (_, i) => ({
		time: Date.now() - (30 - i) * 60_000,
		message: `INFO  request ${1000 + i} GET /orders 200 ${20 + ((i * 13) % 60)}ms`,
	}));
}
