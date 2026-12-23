// The sweep over every stack, against a fake AWS: what stays visible, what is
// dropped, and when it stops asking.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AppCheck, mainIdentity } from "../core/app-check";
import type { AwsLive, LiveStackSummary } from "../core/aws";
import type { AssemblyModel, StackInfo } from "../core/model";

const stackOf = (path: string, account?: string) =>
	({
		path,
		stackName: path.slice(1),
		displayName: path.slice(1),
		account,
		nested: [],
		dependencies: [],
	}) as unknown as StackInfo;
const modelOf = (...stacks: StackInfo[]) =>
	({ resources: new Map(), stacks: new Map(stacks.map((s) => [s.path, s])) }) as unknown as AssemblyModel;
const summaryOf = (path: string, rest: Partial<LiveStackSummary> = {}): LiveStackSummary => ({
	stackPath: path,
	stackName: path.slice(1),
	region: "eu-west-1",
	status: "deployed",
	rawStatus: "UPDATE_COMPLETE",
	...rest,
});

/** Stacks without resources; `templates` answers for the deployed template, the call a test can hold back. */
function fakeAws(templates: (stack: StackInfo) => Promise<unknown> = async () => undefined) {
	const asked: string[] = [];
	const aws = {
		deployedTemplate: (stack: StackInfo) => {
			asked.push(stack.path);
			return templates(stack);
		},
		resourcesOf: async () => [],
	} as unknown as AwsLive;
	return { aws, asked };
}

const summariesFor = async (model: AssemblyModel, status: LiveStackSummary["status"] = "deployed") =>
	[...model.stacks.keys()].map((path) => summaryOf(path, { status }));

describe("AppCheck", () => {
	it("reports progress and a status per stack", async () => {
		const model = modelOf(stackOf("/A"), stackOf("/B"));
		const seen: string[] = [];
		const check = new AppCheck(() =>
			seen.push(check.progress ? `${check.progress.done}/${check.progress.total}` : "end"),
		);
		await check.run(fakeAws().aws, model, summariesFor(model));
		assert.deepEqual(seen, ["0/2", "1/2", "2/2", "end"]);
		assert.deepEqual([...check.statuses.keys()].sort(), ["/A", "/B"]);
		assert.equal(check.checked, model);
	});

	it("keeps old answers while checking again", async () => {
		const model = modelOf(stackOf("/A"));
		const check = new AppCheck(() => {});
		await check.run(fakeAws().aws, model, summariesFor(model));
		const again = check.run(fakeAws().aws, model, summariesFor(model, "failed"));
		assert.equal(check.statuses.get("/A")?.health, "Healthy");
		await again;
		assert.equal(check.statuses.get("/A")?.health, "Degraded");
	});

	it("forgets stacks that left the app, and is due again after a new synth", async () => {
		const model = modelOf(stackOf("/A"), stackOf("/B"));
		const check = new AppCheck(() => {});
		await check.run(fakeAws().aws, model, summariesFor(model));
		check.modelChanged(modelOf(stackOf("/A")));
		assert.deepEqual([...check.statuses.keys()], ["/A"]);
		assert.equal(check.checked, undefined);
	});

	it("drops answers that arrive after the environment changed, and asks for no more stacks", async () => {
		const model = modelOf(...Array.from({ length: 10 }, (_, i) => stackOf(`/S${i}`)));
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { aws, asked } = fakeAws(() => held);
		const check = new AppCheck(() => {});
		const run = check.run(aws, model, summariesFor(model));
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(asked.length, 4);
		check.forget();
		release();
		await run;
		assert.equal(check.statuses.size, 0);
		assert.equal(check.progress, undefined);
		assert.equal(asked.length, 4);
	});

	it("fails once, with the reason, when no stack could be listed, and keeps the old answers", async () => {
		const model = modelOf(stackOf("/A"));
		const check = new AppCheck(() => {});
		await check.run(fakeAws().aws, model, summariesFor(model));
		const unreadable = Promise.resolve([summaryOf("/A", { status: "unreadable", error: "Token is expired" })]);
		await assert.rejects(check.run(fakeAws().aws, model, unreadable), /Token is expired/);
		assert.equal(check.statuses.get("/A")?.health, "Healthy");
		assert.equal(check.progress, undefined);
	});
});

describe("mainIdentity", () => {
	const noCredentials = {
		identity: async () => {
			throw new Error("Could not load credentials from any providers");
		},
	} as unknown as AwsLive;

	it("may be missing only when every stack's account has a profile of its own", async () => {
		const mapped = modelOf(stackOf("/A", "111"), stackOf("/B", "222"));
		assert.equal(await mainIdentity(noCredentials, mapped, { 111: "one", 222: "two" }), undefined);
		await assert.rejects(mainIdentity(noCredentials, mapped, { 111: "one" }), /credentials/);
		await assert.rejects(mainIdentity(noCredentials, modelOf(stackOf("/C")), { 111: "one" }), /credentials/);
		await assert.rejects(mainIdentity(noCredentials, undefined, { 111: "one" }), /credentials/);
	});
});
