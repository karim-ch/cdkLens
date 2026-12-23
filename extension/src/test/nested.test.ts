// NestedStack: a stack deployed by another stack's template. Its resources live in
// a separate *.nested.template.json but are traced and diffed with their parent.
// The assembly is written by hand, shaped like what `cdk synth` produces.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { loadAssembly, resourcesUnder } from "../core/assembly";
import { AwsLive, localTemplateOf, logGroupsFor, pendingChanges } from "../core/aws";
import { diffAssemblies } from "../core/diff";
import type { AssemblyModel } from "../core/model";
import { reachOf, traceConstruct } from "../core/trace";
import { removeFolder } from "./remove-folder";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const templateUrl = (hash: string) => `https://s3.amazonaws.com/assets/${hash}.json`;
const CHILD_ID = "ChildNestedStackChildNestedStackResource1";
const INNER_ID = "InnerNestedStackInnerNestedStackResource2";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-nested-"));
const lib = path.join(root, "lib");
const frame = (name: string, file: string, line: number) => `new ${name} (${path.join(lib, file)}:${line}:1)`;

/** One synth of a Parent stack > Child nested stack > Inner nested stack. Only the nested bucket's name varies. */
function writeAssembly(name: string, bucketName: string, hash: string): AssemblyModel {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	// The template file is named by the resource's metadata (older CDK) or only by its asset hash.
	const nestedStack = (metadata?: object) => ({
		Type: "AWS::CloudFormation::Stack",
		Properties: { TemplateURL: templateUrl(hash) },
		Metadata: metadata,
	});
	const write = (file: string, content: unknown) => fs.writeFileSync(path.join(dir, file), JSON.stringify(content));
	write("Parent.template.json", {
		Resources: {
			Topic1: { Type: "AWS::SNS::Topic" },
			[CHILD_ID]: nestedStack({ "aws:asset:path": "ParentChild.nested.template.json" }),
		},
	});
	write("ParentChild.nested.template.json", {
		Resources: {
			Bucket1: { Type: "AWS::S3::Bucket", Properties: { BucketName: bucketName } },
			[INNER_ID]: nestedStack(),
		},
	});
	write("ParentChildInner.nested.template.json", { Resources: { Queue1: { Type: "AWS::SQS::Queue" } } });

	const entry = (logicalId: string, ...stack: string[]) => [
		{ type: "aws:cdk:logicalId", data: logicalId },
		{ type: "aws:cdk:creationStack", data: stack },
	];
	write("Parent.metadata.json", {
		"/Parent/Topic/Resource": entry("Topic1", frame("Topic", "parent.ts", 2)),
		"/Parent/Child.NestedStack/Child.NestedStackResource": entry(CHILD_ID, frame("NestedStack", "parent.ts", 3)),
		"/Parent/Child/Bucket/Resource": entry("Bucket1", frame("Bucket", "child.ts", 2), frame("Child", "parent.ts", 3)),
		"/Parent/Child/Inner.NestedStack/Inner.NestedStackResource": entry(INNER_ID, frame("NestedStack", "child.ts", 3)),
		"/Parent/Child/Inner/Queue/Resource": entry(
			"Queue1",
			frame("Queue", "inner.ts", 2),
			frame("Inner", "child.ts", 3),
			frame("Child", "parent.ts", 3),
		),
	});
	write("Parent.assets.json", { files: { [hash]: { source: { path: "ParentChildInner.nested.template.json" } } } });
	write("manifest.json", {
		artifacts: {
			"Parent.assets": { type: "cdk:asset-manifest", properties: { file: "Parent.assets.json" } },
			Parent: {
				type: "aws:cloudformation:stack",
				environment: "aws://123456789012/eu-west-1",
				properties: { templateFile: "Parent.template.json", stackName: "Parent" },
			},
		},
	});
	return loadAssembly(dir);
}

before(() => {
	fs.mkdirSync(lib, { recursive: true });
	fs.writeFileSync(path.join(lib, "parent.ts"), '// parent\nnew Topic(this, "Topic");\nnew Child(this, "Child");\n');
	fs.writeFileSync(path.join(lib, "child.ts"), '// child\nnew Bucket(this, "Bucket");\nnew Inner(this, "Inner");\n');
	fs.writeFileSync(path.join(lib, "inner.ts"), '// inner\nnew Queue(this, "Queue");\n');
});
after(() => removeFolder(root));

describe("nested stacks in the model", () => {
	it("adds their resources to the stack that deploys them, at any depth", () => {
		const model = writeAssembly("model", "orders", HASH_A);
		assert.equal(model.stacks.size, 1);
		assert.equal(model.resources.size, 5);
		const stack = model.stacks.get("/Parent")!;
		assert.deepEqual(
			stack.nested.map((n) => [n.path, n.parent, n.logicalId]),
			[
				["/Parent/Child", undefined, CHILD_ID],
				["/Parent/Child/Inner", "/Parent/Child", INNER_ID],
			],
		);

		const at = (p: string) => model.resources.get(p)!;
		assert.equal(at("/Parent/Topic/Resource").nestedStack, undefined);
		assert.equal(at("/Parent/Child/Bucket/Resource").nestedStack, "/Parent/Child");
		assert.equal(at("/Parent/Child/Bucket/Resource").stackPath, "/Parent");
		assert.equal(at("/Parent/Child/Bucket/Resource").type, "AWS::S3::Bucket");
		assert.equal(at("/Parent/Child/Inner/Queue/Resource").nestedStack, "/Parent/Child/Inner");
		// Each nested stack's own resource is part of the template one level up.
		assert.equal(at("/Parent/Child.NestedStack/Child.NestedStackResource").nestedStack, undefined);
		assert.equal(at("/Parent/Child/Inner.NestedStack/Inner.NestedStackResource").nestedStack, "/Parent/Child");
		assert.equal(resourcesUnder(model, "/Parent/Child").length, 3);
	});

	it("traces nested resources to the code that created them", () => {
		const model = writeAssembly("trace", "orders", HASH_A);
		const lines = (p: string) => traceConstruct(model, p).map((f) => `${path.basename(f.file)}:${f.line}`);
		assert.deepEqual(lines("/Parent/Child/Bucket/Resource"), ["child.ts:2", "parent.ts:3"]);
		assert.deepEqual(lines("/Parent/Child/Inner/Queue"), ["inner.ts:2", "child.ts:3", "parent.ts:3"]);

		const reach = reachOf(model, path.join(lib, "parent.ts"), 3);
		assert.equal(reach.resources.length, 3);
		assert.deepEqual(reach.stacks, ["/Parent"]);
	});
});

describe("nested stacks in a diff", () => {
	it("shows a change inside a nested stack, with its replacement, under the parent stack", () => {
		const before = writeAssembly("diff-before", "orders", HASH_A);
		const after = writeAssembly("diff-after", "orders-v2", HASH_B);
		const { stacks, totals } = diffAssemblies(before, after);
		assert.equal(stacks.length, 1);
		assert.equal(stacks[0].stackPath, "/Parent");
		const bucket = stacks[0].resources.find((r) => r.logicalId === "Bucket1")!;
		assert.equal(bucket.constructPath, "/Parent/Child/Bucket/Resource");
		assert.equal(bucket.nestedStack, "/Parent/Child");
		assert.equal(bucket.replacement, true);
		assert.deepEqual(bucket.properties, ["BucketName"]);
		assert.ok(totals.replacements >= 1);
	});

	it("reports nothing when nested templates are unchanged", () => {
		const first = writeAssembly("same-1", "orders", HASH_A);
		const second = writeAssembly("same-2", "orders", HASH_A);
		assert.equal(diffAssemblies(first, second).totals.resources, 0);
	});
});

/** A CloudFormation client that answers from a table of stacks. Anything else fails the test. */
function fakeCloudFormation(stacks: Record<string, { resources: object[]; template?: object }>) {
	const calls: string[] = [];
	const client = {
		destroy: () => {},
		calls,
		send: async (command: { constructor: { name: string }; input: { StackName: string } }) => {
			const kind = command.constructor.name;
			const stack = stacks[command.input.StackName];
			calls.push(`${kind} ${command.input.StackName}`);
			if (!stack) throw new Error(`Stack [${command.input.StackName}] does not exist`);
			if (kind === "ListStackResourcesCommand") return { StackResourceSummaries: stack.resources };
			if (kind === "DescribeStacksCommand") {
				const lastUpdated = new Date("2026-01-01T00:00:00Z");
				return {
					Stacks: [{ StackId: command.input.StackName, StackStatus: "UPDATE_COMPLETE", LastUpdatedTime: lastUpdated }],
				};
			}
			if (kind === "GetTemplateCommand") return { TemplateBody: JSON.stringify(stack.template) };
			throw new Error(`unexpected ${kind}`);
		},
	};
	return client;
}

const CHILD_ARN = "arn:aws:cloudformation:eu-west-1:123456789012:stack/Parent-Child-AAA/1111";
const INNER_ARN = "arn:aws:cloudformation:eu-west-1:123456789012:stack/Parent-Child-Inner-BBB/2222";
const summary = (LogicalResourceId: string, ResourceType: string, PhysicalResourceId: string) => ({
	LogicalResourceId,
	ResourceType,
	PhysicalResourceId,
	ResourceStatus: "UPDATE_COMPLETE",
});

describe("nested stacks live (stubbed AWS)", () => {
	const aws = new AwsLive({ region: "eu-west-1" });
	const fake = fakeCloudFormation({
		Parent: {
			resources: [
				summary("Topic1", "AWS::SNS::Topic", "topic-arn"),
				summary(CHILD_ID, "AWS::CloudFormation::Stack", CHILD_ARN),
			],
			template: {
				Resources: {
					Topic1: { Type: "AWS::SNS::Topic" },
					[CHILD_ID]: { Type: "AWS::CloudFormation::Stack", Properties: { TemplateURL: templateUrl(HASH_B) } },
				},
			},
		},
		[CHILD_ARN]: {
			resources: [
				summary("Bucket1", "AWS::S3::Bucket", "orders"),
				summary(INNER_ID, "AWS::CloudFormation::Stack", INNER_ARN),
			],
			template: {
				Resources: {
					Bucket1: { Type: "AWS::S3::Bucket", Properties: { BucketName: "orders" } },
					[INNER_ID]: { Type: "AWS::CloudFormation::Stack", Properties: { TemplateURL: templateUrl(HASH_B) } },
				},
			},
		},
		[INNER_ARN]: {
			resources: [summary("Queue1", "AWS::SQS::Queue", "queue-url")],
			template: { Resources: { Queue1: { Type: "AWS::SQS::Queue" } } },
		},
	});
	// The client is looked up by "<profile>|<region>"; a stack without an account needs no identity call.
	(aws as unknown as { cloudFormation: Map<string, unknown> }).cloudFormation.set("|eu-west-1", fake);
	after(() => aws.dispose());

	it("lists nested resources through the parent resource's ARN, mapped to their constructs", async () => {
		const model = writeAssembly("live-resources", "orders", HASH_A);
		const resources = await aws.resourcesOf(model, model.stacks.get("/Parent")!);
		assert.deepEqual(
			resources.map((r) => [r.logicalId, r.nestedStack, r.constructPath]),
			[
				["Topic1", undefined, "/Parent/Topic/Resource"],
				[CHILD_ID, undefined, "/Parent/Child.NestedStack/Child.NestedStackResource"],
				["Bucket1", "/Parent/Child", "/Parent/Child/Bucket/Resource"],
				[INNER_ID, "/Parent/Child", "/Parent/Child/Inner.NestedStack/Inner.NestedStackResource"],
				["Queue1", "/Parent/Child/Inner", "/Parent/Child/Inner/Queue/Resource"],
			],
		);
	});

	it("is in sync when only asset hashes differ, and finds a change inside a nested stack", async () => {
		const model = writeAssembly("live-diff", "orders", HASH_A);
		const stack = model.stacks.get("/Parent")!;
		const resources = await aws.resourcesOf(model, stack);
		const deployed = JSON.parse(fs.readFileSync(stack.templateFile, "utf8"));
		deployed.Resources[CHILD_ID].Properties.TemplateURL = templateUrl(HASH_B);

		const same = await pendingChanges(aws, model, stack, deployed, resources);
		assert.equal(same.totals.resources, 0);

		// The deployed bucket has another name than the local code: replacing it is the pending change.
		const drifted = writeAssembly("live-drift", "orders-v2", HASH_A);
		const driftedStack = drifted.stacks.get("/Parent")!;
		const pending = await pendingChanges(aws, drifted, driftedStack, deployed, resources);
		assert.deepEqual(
			pending.stacks[0].resources.map((r) => [r.logicalId, r.nestedStack, r.replacement]),
			[["Bucket1", "/Parent/Child", true]],
		);
		assert.equal(pending.stacks[0].resources[0].constructPath, "/Parent/Child/Bucket/Resource");
	});

	it("refuses to call a stack in sync when its nested stacks can't be located", async () => {
		const model = writeAssembly("live-unknown", "orders", HASH_A);
		const stack = model.stacks.get("/Parent")!;
		await assert.rejects(pendingChanges(aws, model, stack, {}, undefined), /nested stacks/);
	});

	it("keeps log group lookups to the template each resource belongs to", () => {
		const model = writeAssembly("live-logs", "orders", HASH_A);
		const stack = model.stacks.get("/Parent")!;
		const groups = logGroupsFor(
			[
				{
					logicalId: "Bucket1",
					type: "AWS::Logs::LogGroup",
					physicalId: "/nested/group",
					nestedStack: "/Parent/Child",
				},
			],
			localTemplateOf(stack),
		);
		assert.deepEqual(groups, [{ name: "/nested/group", sources: ["Bucket1"] }]);
	});
});
