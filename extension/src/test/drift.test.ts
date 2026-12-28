// Drift detection, against made-up CloudFormation answers.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AwsLive, type LiveResource, worstDrift } from "../core/aws";
import { DriftChecks, type DriftReport, detectDrift } from "../core/drift";
import type { AssemblyModel, StackInfo } from "../core/model";

const CHILD_ARN = "arn:aws:cloudformation:eu-west-1:1:stack/Parent-Child/1";
const CHILD = { path: "/Parent/Child", logicalId: "Child", templateFile: "" };
const stack = { path: "/Parent", stackName: "Parent", nested: [CHILD] } as unknown as StackInfo;
const model = { stacks: new Map([[stack.path, stack]]), resources: new Map() } as unknown as AssemblyModel;
const never = new AbortController().signal;

const resource = (logicalId: string, type: string, nestedStack?: string): LiveResource => ({
	logicalId,
	type,
	nestedStack,
	physicalId: logicalId === "Child" ? CHILD_ARN : logicalId,
});
const DEPLOYED = [
	resource("Fn", "AWS::Lambda::Function"),
	resource("Custom", "Custom::Thing"),
	resource("CDKMetadata", "AWS::CDK::Metadata"),
	resource("Child", "AWS::CloudFormation::Stack"),
	resource("Queue", "AWS::SQS::Queue", CHILD.path),
];

type Calls = Parameters<typeof detectDrift>[0];

/** Answers per stack name. The detection id is the name. */
function fakeAws(
	drifts: Record<string, object[]>,
	detection: (name: string) => object = () => ({
		DetectionStatus: "DETECTION_COMPLETE",
		StackDriftStatus: "IN_SYNC",
	}),
): Calls {
	return {
		resourcesOf: async () => DEPLOYED,
		startDriftDetection: async (_stack: StackInfo, name: string) => name,
		driftDetection: async (_stack: StackInfo, id: string) => detection(id),
		resourceDrifts: async (_stack: StackInfo, name: string) => drifts[name] ?? [],
	} as unknown as Calls;
}

const inSync = (LogicalResourceId: string) => ({ LogicalResourceId, StackResourceDriftStatus: "IN_SYNC" });

describe("detectDrift", () => {
	it("waits for the detection and lists what changed, nested stacks included", async () => {
		let polls = 0;
		const aws = fakeAws(
			{
				Parent: [
					{
						LogicalResourceId: "Fn",
						ResourceType: "AWS::Lambda::Function",
						StackResourceDriftStatus: "MODIFIED",
						PropertyDifferences: [
							{ PropertyPath: "/MemorySize", ExpectedValue: "512", ActualValue: "2048", DifferenceType: "NOT_EQUAL" },
							{ PropertyPath: "/Timeout", ExpectedValue: "null", ActualValue: "60", DifferenceType: "ADD" },
							{ PropertyPath: "/Layers/0", ExpectedValue: "x", ActualValue: "null", DifferenceType: "REMOVE" },
						],
					},
				],
				[CHILD_ARN]: [
					{ LogicalResourceId: "Queue", ResourceType: "AWS::SQS::Queue", StackResourceDriftStatus: "DELETED" },
				],
			},
			() =>
				++polls < 3
					? { DetectionStatus: "DETECTION_IN_PROGRESS" }
					: { DetectionStatus: "DETECTION_COMPLETE", StackDriftStatus: "DRIFTED" },
		);
		const report = await detectDrift(aws, model, stack, { signal: never, pollMs: 1 });
		assert.equal(report.status, "Drifted");
		assert.equal(report.compared, 2);
		// Neither the metadata nor the nested stack resource counts as a gap.
		assert.deepEqual(report.notCompared, ["Custom::Thing"]);
		assert.deepEqual(report.warnings, []);
		const [fn, queue] = report.resources;
		assert.deepEqual(fn.properties, [
			{ path: "/MemorySize", expected: "512", actual: "2048" },
			{ path: "/Timeout", expected: undefined, actual: "60" },
			{ path: "/Layers/0", expected: "x", actual: undefined },
		]);
		assert.deepEqual([queue.logicalId, queue.nestedStack, queue.deleted], ["Queue", CHILD.path, true]);
	});

	it("never says in sync when a part couldn't be checked", async () => {
		const failed = fakeAws({ Parent: [inSync("Fn")], [CHILD_ARN]: [inSync("Queue")] }, (name) =>
			name === "Parent"
				? { DetectionStatus: "DETECTION_FAILED", StackDriftStatus: "IN_SYNC", DetectionStatusReason: "no access to Fn" }
				: { DetectionStatus: "DETECTION_COMPLETE", StackDriftStatus: "IN_SYNC" },
		);
		const partial = await detectDrift(failed, model, stack, { signal: never });
		assert.equal(partial.status, "Unknown");
		assert.equal(partial.compared, 2);
		assert.deepEqual(partial.warnings, ["no access to Fn"]);

		const childDenied = fakeAws({ Parent: [inSync("Fn")] }, (name) => {
			if (name === "Parent") return { DetectionStatus: "DETECTION_COMPLETE", StackDriftStatus: "IN_SYNC" };
			throw new Error("User x is not authorized to perform: cloudformation:DetectStackDrift on y");
		});
		const report = await detectDrift(childDenied, model, stack, { signal: never });
		assert.equal(report.status, "Unknown");
		assert.deepEqual(report.warnings, ["/Parent/Child: no permission for cloudformation:DetectStackDrift"]);
	});

	it("fails when the stack itself can't be checked, takes too long, or isn't wanted any more", async () => {
		const denied = fakeAws({}, () => {
			throw new Error("denied");
		});
		await assert.rejects(detectDrift(denied, model, stack, { signal: never }), /denied/);
		const slow = fakeAws({}, () => ({ DetectionStatus: "DETECTION_IN_PROGRESS" }));
		await assert.rejects(detectDrift(slow, model, stack, { signal: never, pollMs: 1, timeoutMs: 5 }), /timed out/);
		await assert.rejects(detectDrift(slow, model, stack, { signal: AbortSignal.abort() }), /abort/i);
	});
});

describe("worstDrift", () => {
	it("is in sync only when every stack is", () => {
		assert.equal(worstDrift(["IN_SYNC", "DRIFTED", undefined]), "Drifted");
		assert.equal(worstDrift(["IN_SYNC", "NOT_CHECKED"]), "NotChecked");
		assert.equal(worstDrift(["IN_SYNC", undefined]), "NotChecked");
		assert.equal(worstDrift(["IN_SYNC", "UNKNOWN"]), "Unknown");
		assert.equal(worstDrift(["IN_SYNC", "IN_SYNC"]), "InSync");
	});
});

describe("drift in the stack summaries", () => {
	it("comes with the listing, and counts the nested stacks", async () => {
		const aws = new AwsLive({ region: "eu-west-1" });
		const deployed = (StackName: string, status: string, rest = {}) => ({
			StackName,
			StackId: `arn/${StackName}`,
			StackStatus: "UPDATE_COMPLETE",
			DriftInformation: { StackDriftStatus: status, LastCheckTimestamp: new Date("2026-01-02T00:00:00Z") },
			...rest,
		});
		const kinds: string[] = [];
		const client = {
			destroy: () => {},
			send: async (command: { constructor: { name: string } }) => {
				kinds.push(command.constructor.name);
				return {
					Stacks: [
						deployed("Parent", "IN_SYNC"),
						deployed("Parent-Child", "DRIFTED", { RootId: "arn/Parent" }),
						deployed("Other", "IN_SYNC"),
					],
				};
			},
		};
		(aws as unknown as { cloudFormation: Map<string, unknown> }).cloudFormation.set("|eu-west-1", client);
		(aws as unknown as { whoAmI: Map<string, unknown> }).whoAmI.set("", Promise.resolve({ account: "1", arn: "" }));
		const names = ["Parent", "Other", "Gone"];
		const stacks = new Map(
			names.map((stackName) => [`/${stackName}`, { path: `/${stackName}`, stackName, nested: [] }]),
		);
		const summaries = await aws.summaries({ stacks } as unknown as AssemblyModel);
		assert.deepEqual(
			summaries.map((s) => s.drift),
			[
				{ status: "Drifted", checkedAt: "2026-01-02T00:00:00.000Z" },
				{ status: "InSync", checkedAt: "2026-01-02T00:00:00.000Z" },
				undefined,
			],
		);
		assert.deepEqual(kinds, ["DescribeStacksCommand"]);
		aws.dispose();
	});
});

describe("DriftChecks", () => {
	const report = { status: "InSync", checkedAt: "x" } as DriftReport;

	it("runs one detection per stack, and keeps the last report when a later one fails", async () => {
		let changes = 0;
		const checks = new DriftChecks(() => changes++);
		const first = checks.run("/S", async () => report);
		assert.deepEqual(checks.running, ["/S"]);
		await checks.run("/S", async () => assert.fail("a second detection started"));
		await first;
		assert.deepEqual(checks.running, []);
		assert.equal(changes, 2);
		assert.equal(checks.finished, 1);
		await checks.run("/S", async () => {
			throw new Error("denied");
		});
		assert.equal(checks.errors.get("/S"), "denied");
		assert.equal(checks.finished, 2);
		assert.equal(checks.reports.get("/S"), report);
	});

	it("drops a detection that ends after the environment changed", async () => {
		const checks = new DriftChecks(() => {});
		let finish = (_: DriftReport) => {};
		const old = checks.run("/S", () => new Promise((resolve) => (finish = resolve)));
		checks.forget();
		const fresh = checks.run("/S", () => new Promise(() => {}));
		finish(report);
		await old;
		assert.equal(checks.reports.size, 0);
		// The one started since is still running.
		assert.deepEqual(checks.running, ["/S"]);
		void fresh;
	});
});
