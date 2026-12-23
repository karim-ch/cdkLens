import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { AwsLive, comparable, consoleUrl, type LiveResource, logGroupsFor } from "../core/aws";
import { diffTemplates } from "../core/diff";
import { TemplateCache } from "../core/template-cache";
import { removeFolder } from "./remove-folder";

const HASH = "a".repeat(64);

describe("comparable", () => {
	it("masks asset hashes so unbundled synths compare cleanly", () => {
		const t = { Resources: { F: { Properties: { Code: { S3Key: `${HASH}.zip` }, Image: `123.dkr.ecr/x:${HASH}` } } } };
		assert.deepEqual(comparable(t), {
			Resources: { F: { Properties: { Code: { S3Key: "<asset>.zip" }, Image: "123.dkr.ecr/x:<asset>" } } },
		});
	});

	it("reads text the way CloudFormation returns it, with ? for anything outside ASCII", () => {
		const alarm = (AlarmDescription: string) => ({ Resources: { A: { Properties: { AlarmDescription } } } });
		assert.deepEqual(comparable(alarm("Too slow — check é 🔥")), alarm("Too slow ? check ? ?"));
	});

	it("leaves real differences visible", () => {
		const before = { Resources: { Q: { Type: "AWS::SQS::Queue", Properties: { MessageRetentionPeriod: 1209600 } } } };
		const after = { Resources: { Q: { Type: "AWS::SQS::Queue", Properties: { MessageRetentionPeriod: 604800 } } } };
		const d = diffTemplates(comparable(before), comparable(after), "/S", "S", new Map([["Q", "/S/Queue/Resource"]]));
		assert.equal(d.totals.resources, 1);
		assert.equal(d.stacks[0].resources[0].constructPath, "/S/Queue/Resource");
	});

	it("names a changed deletion policy, which is not a property", () => {
		const logs = (DeletionPolicy: string) => ({ Resources: { L: { Type: "AWS::Logs::LogGroup", DeletionPolicy } } });
		const d = diffTemplates(logs("Retain"), logs("Delete"), "/S", "S", new Map());
		assert.deepEqual(d.stacks[0].resources[0].properties, ["DeletionPolicy"]);
	});

	it("ignores CDK's version-reporting resource", () => {
		const before = { Resources: { CDKMetadata: { Type: "AWS::CDK::Metadata", Properties: { Analytics: "x" } } } };
		const d = diffTemplates(before, { Resources: {} }, "/S", "S", new Map());
		assert.equal(d.totals.resources, 0);
	});
});

describe("TemplateCache", () => {
	const deployed = { stackId: "arn:aws:cloudformation:eu-west-1:1:stack/S/1", lastUpdated: "2026-10-16T10:00:00.000Z" };
	const counting = () => {
		let calls = 0;
		const download = async () => ({ Resources: {}, n: ++calls });
		return { download, calls: () => calls };
	};

	it("downloads a template once per stack version, across runs", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-templates-"));
		const version = { ...deployed, rawStatus: "UPDATE_COMPLETE" };
		const first = counting();
		const cache = new TemplateCache(dir);
		assert.deepEqual(await cache.get(version, first.download), { Resources: {}, n: 1 });
		assert.deepEqual(await cache.get(version, first.download), { Resources: {}, n: 1 });
		assert.equal(first.calls(), 1);

		// A new run reads it from disk.
		const second = counting();
		assert.deepEqual(await new TemplateCache(dir).get(version, second.download), { Resources: {}, n: 1 });
		assert.equal(second.calls(), 0);
		removeFolder(dir);
	});

	it("downloads again after a deploy or a rollback, and always mid-deploy", async () => {
		const cache = new TemplateCache();
		const { download, calls } = counting();
		await cache.get({ ...deployed, rawStatus: "UPDATE_COMPLETE" }, download);
		await cache.get({ ...deployed, rawStatus: "UPDATE_ROLLBACK_COMPLETE" }, download);
		await cache.get({ ...deployed, lastUpdated: "2026-10-16T11:00:00.000Z", rawStatus: "UPDATE_COMPLETE" }, download);
		await cache.get({ ...deployed, rawStatus: "UPDATE_IN_PROGRESS" }, download);
		await cache.get({ ...deployed, rawStatus: "UPDATE_IN_PROGRESS" }, download);
		await cache.get(undefined, download);
		assert.equal(calls(), 6);
	});

	it("tries again after a failed download", async () => {
		const cache = new TemplateCache();
		const version = { ...deployed, rawStatus: "UPDATE_COMPLETE" };
		await assert.rejects(cache.get(version, async () => Promise.reject(new Error("throttled"))));
		assert.deepEqual(await cache.get(version, async () => ({ ok: true })), { ok: true });
	});
});

describe("logGroupsFor", () => {
	const res = (logicalId: string, type: string, physicalId: string): LiveResource => ({ logicalId, type, physicalId });

	it("finds Lambda, explicit and ECS log groups", () => {
		const resources = [
			res("Fn", "AWS::Lambda::Function", "my-fn"),
			res("FnCustom", "AWS::Lambda::Function", "other-fn"),
			res("Logs", "AWS::Logs::LogGroup", "/app/custom"),
			res("Task", "AWS::ECS::TaskDefinition", "arn:task"),
			res("TaskLogs", "AWS::Logs::LogGroup", "/ecs/app"),
		];
		const template = {
			Resources: {
				FnCustom: { Type: "AWS::Lambda::Function", Properties: { LoggingConfig: { LogGroup: { Ref: "Logs" } } } },
				Task: {
					Type: "AWS::ECS::TaskDefinition",
					Properties: {
						ContainerDefinitions: [{ LogConfiguration: { Options: { "awslogs-group": { Ref: "TaskLogs" } } } }],
					},
				},
			},
		};
		const names = logGroupsFor(resources, template)
			.map((g) => `${g.name}<-${g.sources.sort().join("+")}`)
			.sort();
		assert.deepEqual(names, ["/app/custom<-FnCustom+Logs", "/aws/lambda/my-fn<-Fn", "/ecs/app<-Task+TaskLogs"].sort());
	});
});

describe("consoleUrl", () => {
	it("links common resource types to their console page", () => {
		assert.match(
			consoleUrl("eu-west-1", { logicalId: "F", type: "AWS::Lambda::Function", physicalId: "fn" })!,
			/lambda\/home\?region=eu-west-1#\/functions\/fn$/,
		);
		assert.match(
			consoleUrl("eu-west-1", { logicalId: "T", type: "AWS::DynamoDB::Table", physicalId: "t" })!,
			/dynamodbv2.*name=t$/,
		);
		assert.match(
			consoleUrl("eu-west-1", {
				logicalId: "S",
				type: "AWS::ECS::Service",
				physicalId: "arn:aws:ecs:eu-west-1:1:service/cluster-a/svc-b",
			})!,
			/clusters\/cluster-a\/services\/svc-b/,
		);
		assert.match(
			consoleUrl("eu-west-1", { logicalId: "X", type: "AWS::Foo::Bar" }, "arn:stack")!,
			/cloudformation.*stackId=arn%3Astack/,
		);
	});
});

// Opt-in: CDKLENS_AWS_PROFILE=dev CDKLENS_AWS_ASSEMBLY=<synthesized dir> npm test
const profile = process.env.CDKLENS_AWS_PROFILE;
const assemblyDir = process.env.CDKLENS_AWS_ASSEMBLY;
describe("live AWS (read-only, opt-in)", { skip: !profile || !assemblyDir }, () => {
	it("reads deploy status, resources and pending changes", async () => {
		const { loadAssembly } = await import("../core/assembly");
		const model = loadAssembly(path.resolve(assemblyDir!));
		const aws = new AwsLive({ profile });
		try {
			const id = await aws.identity();
			assert.match(id.account, /^\d{12}$/);
			const summaries = await aws.summaries(model);
			assert.equal(summaries.length, model.stacks.size);
			const deployed = summaries.find((s) => s.status === "deployed");
			assert.ok(deployed, "expected at least one deployed stack");
			const detail = await aws.detail(model, model.stacks.get(deployed.stackPath)!);
			assert.ok(detail.resources.length > 0);
			assert.ok(
				detail.resources.some((r) => r.constructPath),
				"live resources map back to constructs",
			);
			assert.ok(detail.pending, "deployed template was compared");
		} finally {
			aws.dispose();
		}
	});
});
