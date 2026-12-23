// What the lens shows when AWS refuses some reads. Each test swaps one call for
// a permission error, the way a narrow IAM role would.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { checkStack } from "../core/app-status";
import { AwsLive, explainAwsError, type LiveStackSummary } from "../core/aws";
import type { AssemblyModel, StackInfo } from "../core/model";

const denied = (action: string) => {
	const err = new Error(
		`User: arn:aws:sts::123456789012:assumed-role/ReadOnly/me is not authorized to perform: ${action} on resource: x`,
	);
	err.name = "AccessDeniedException";
	return err;
};

const TEMPLATE = { Resources: { Topic: { Type: "AWS::SNS::Topic", Properties: {} } } };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-access-"));
const templateFile = path.join(dir, "Stack.template.json");
fs.writeFileSync(templateFile, JSON.stringify(TEMPLATE));

const stack: StackInfo = {
	path: "/Stack",
	artifactId: "Stack",
	displayName: "Stack",
	templateFile,
	stackName: "Stack",
	region: "eu-west-1",
	dependencies: [],
	nested: [],
};
const model = { resources: new Map(), stacks: new Map([[stack.path, stack]]) } as unknown as AssemblyModel;
const summary: LiveStackSummary = {
	stackPath: "/Stack",
	stackName: "Stack",
	region: "eu-west-1",
	status: "deployed",
	rawStatus: "UPDATE_COMPLETE",
};

/** A fake AWS view: everything readable unless a test overrides a call. */
function fakeAws(overrides: Record<string, unknown> = {}): AwsLive {
	return {
		deployedTemplate: async () => TEMPLATE,
		resourcesOf: async () => [
			{ logicalId: "Alarm", type: "AWS::CloudWatch::Alarm", physicalId: "alarm-1" },
			{ logicalId: "Svc", type: "AWS::ECS::Service", physicalId: "arn:aws:ecs:eu-west-1:1:service/c/s" },
		],
		alarmStates: async () => [{ name: "alarm-1", state: "OK" }],
		ecsServices: async () => [
			{ arn: "arn:aws:ecs:eu-west-1:1:service/c/s", name: "s", desired: 1, running: 1, pending: 0 },
		],
		...overrides,
	} as unknown as AwsLive;
}

describe("refused reads", () => {
	it("is synced and healthy when everything can be read", async () => {
		const status = await checkStack(fakeAws(), model, stack, summary);
		assert.equal(status.sync, "Synced");
		assert.equal(status.health, "Healthy");
		assert.deepEqual(status.warnings, []);
	});

	it("keeps sync when ECS is refused, and says why health is unknown", async () => {
		const aws = fakeAws({
			ecsServices: async () => {
				throw denied("ecs:DescribeServices");
			},
		});
		const status = await checkStack(aws, model, stack, summary);
		assert.equal(status.sync, "Synced");
		assert.equal(status.health, "Unknown");
		assert.deepEqual(status.warnings, ["ECS services: no permission for ecs:DescribeServices"]);
	});

	it("still reports a firing alarm when ECS is refused", async () => {
		const aws = fakeAws({
			alarmStates: async () => [{ name: "alarm-1", state: "ALARM" }],
			ecsServices: async () => {
				throw denied("ecs:DescribeServices");
			},
		});
		const status = await checkStack(aws, model, stack, summary);
		assert.equal(status.health, "Degraded");
		assert.equal(status.warnings.length, 1);
	});

	it("keeps health when the template is refused, and says why sync is unknown", async () => {
		const aws = fakeAws({
			deployedTemplate: async () => {
				throw denied("cloudformation:GetTemplate");
			},
		});
		const status = await checkStack(aws, model, stack, summary);
		assert.equal(status.sync, "Unknown");
		assert.equal(status.health, "Healthy");
		assert.match(status.warnings[0], /cloudformation:GetTemplate/);
	});

	it("can't judge health without the resource list", async () => {
		const aws = fakeAws({
			resourcesOf: async () => {
				throw denied("cloudformation:ListStackResources");
			},
		});
		const status = await checkStack(aws, model, stack, summary);
		assert.equal(status.sync, "Synced");
		assert.equal(status.health, "Unknown");
	});

	it("marks only the stacks of a region it can't list", async () => {
		const other: StackInfo = { ...stack, path: "/Other", stackName: "Other", region: "us-east-1" };
		const twoRegions = {
			...model,
			stacks: new Map([
				[stack.path, stack],
				[other.path, other],
			]),
		} as AssemblyModel;
		const aws = new AwsLive({ region: "eu-west-1" });
		Object.assign(aws, {
			identity: async () => ({ account: "123456789012", arn: "arn" }),
			listDeployedStacks: async (region: string) => {
				if (region === "us-east-1") throw denied("cloudformation:DescribeStacks");
				return new Map([["Stack", { StackName: "Stack", StackStatus: "UPDATE_COMPLETE" }]]);
			},
		});
		const summaries = await aws.summaries(twoRegions);
		aws.dispose();
		const byPath = new Map(summaries.map((s) => [s.stackPath, s]));
		assert.equal(byPath.get("/Stack")?.status, "deployed");
		assert.equal(byPath.get("/Other")?.status, "unreadable");
		assert.match(byPath.get("/Other")?.error ?? "", /us-east-1: no permission for cloudformation:DescribeStacks/);
	});

	it("explains errors in a few words", () => {
		assert.equal(explainAwsError(denied("ecs:DescribeServices")), "no permission for ecs:DescribeServices");
		const forbidden = Object.assign(new Error("Forbidden"), { name: "AccessDenied" });
		assert.equal(explainAwsError(forbidden), "access denied (Forbidden)");
		assert.equal(explainAwsError(new Error("Rate exceeded")), "Rate exceeded");
		assert.match(
			explainAwsError(new Error("Could not load credentials from any providers")),
			/no AWS credentials found/,
		);
	});
});
