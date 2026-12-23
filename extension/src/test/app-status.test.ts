import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { judgeHealth, mapWithLimit, metricQueriesFor } from "../core/app-status";
import type { LiveStackSummary } from "../core/aws";
import { findConfig, loadConfig } from "../core/environments";
import { removeFolder } from "./remove-folder";

const summary = (status: LiveStackSummary["status"], rawStatus = "UPDATE_COMPLETE"): LiveStackSummary => ({
	stackPath: "/S",
	stackName: "S",
	region: "eu-west-1",
	status,
	rawStatus,
});
const service = (running: number, desired: number, extra = {}) => ({
	arn: "arn",
	name: "api",
	running,
	desired,
	pending: 0,
	...extra,
});

describe("judgeHealth", () => {
	it("is healthy when nothing is wrong", () => {
		assert.deepEqual(judgeHealth(summary("deployed"), [], [service(2, 2)]), { health: "Healthy", reasons: [] });
	});

	it("is degraded by a failed deploy, a firing alarm, or missing tasks", () => {
		assert.equal(judgeHealth(summary("failed", "UPDATE_ROLLBACK_COMPLETE"), [], []).health, "Degraded");
		assert.equal(judgeHealth(summary("deployed"), [{ name: "a", state: "ALARM" }], []).health, "Degraded");
		assert.equal(judgeHealth(summary("deployed"), [], [service(1, 2)]).health, "Degraded");
	});

	it("is progressing while a deploy or a rollout is in flight", () => {
		assert.equal(judgeHealth(summary("in-progress", "UPDATE_IN_PROGRESS"), [], []).health, "Progressing");
		assert.equal(
			judgeHealth(summary("deployed"), [], [service(1, 2, { rollout: "IN_PROGRESS" })]).health,
			"Progressing",
		);
	});

	it("lets degraded win over progressing, and keeps both reasons", () => {
		const result = judgeHealth(summary("in-progress"), [{ name: "a", state: "ALARM" }], []);
		assert.equal(result.health, "Degraded");
		assert.equal(result.reasons.length, 2);
	});

	it("ignores alarms with no data", () => {
		assert.equal(judgeHealth(summary("deployed"), [{ name: "a", state: "INSUFFICIENT_DATA" }], []).health, "Healthy");
	});
});

describe("metricQueriesFor", () => {
	it("picks dimensions from physical ids", () => {
		const queries = metricQueriesFor([
			{ logicalId: "Fn", type: "AWS::Lambda::Function", physicalId: "my-fn", constructPath: "/S/Fn/Resource" },
			{ logicalId: "Svc", type: "AWS::ECS::Service", physicalId: "arn:aws:ecs:eu-west-1:1:service/my-cluster/my-svc" },
			{ logicalId: "Q", type: "AWS::SQS::Queue", physicalId: "https://sqs.eu-west-1.amazonaws.com/1/my-queue" },
			{ logicalId: "Bucket", type: "AWS::S3::Bucket", physicalId: "b" },
		]);
		assert.deepEqual(
			queries.map((q) => `${q.metric} ${Object.values(q.dimensions).join("/")}`),
			[
				"Invocations my-fn",
				"Errors my-fn",
				"Duration my-fn",
				"CPUUtilization my-cluster/my-svc",
				"MemoryUtilization my-cluster/my-svc",
				"ApproximateNumberOfMessagesVisible my-queue",
				"ApproximateAgeOfOldestMessage my-queue",
			],
		);
		assert.equal(queries[0].resource, "/S/Fn/Resource");
	});
});

describe("mapWithLimit", () => {
	it("keeps order and never exceeds the limit", async () => {
		let running = 0;
		let peak = 0;
		const results = await mapWithLimit([5, 1, 4, 2, 3], 2, async (n) => {
			peak = Math.max(peak, ++running);
			await new Promise((resolve) => setTimeout(resolve, n * 3));
			running--;
			return n * 10;
		});
		assert.deepEqual(results, [50, 10, 40, 20, 30]);
		assert.equal(peak, 2);
	});
});

describe("environments", () => {
	it("reads named environments and falls back to one default", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-env-"));
		fs.mkdirSync(path.join(dir, ".git"));
		fs.mkdirSync(path.join(dir, "infra"));
		assert.equal(findConfig(path.join(dir, "infra")), undefined);
		assert.deepEqual(loadConfig(undefined, { env: {}, args: [] }).environments, [
			{ name: "default", env: {}, args: [] },
		]);

		const file = path.join(dir, "cdklens.config.json");
		fs.writeFileSync(file, JSON.stringify({ environments: { dev: { env: { STAGE: "dev" }, profile: "dev" } } }));
		assert.equal(findConfig(path.join(dir, "infra")), file);
		const [dev] = loadConfig(file, { env: { CI: "1" }, args: ["-c", "x=1"] }).environments;
		assert.deepEqual(dev, {
			name: "dev",
			env: { CI: "1", STAGE: "dev" },
			args: ["-c", "x=1"],
			profile: "dev",
			region: undefined,
		});
		removeFolder(dir);
	});
});
