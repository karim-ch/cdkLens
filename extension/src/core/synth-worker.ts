// Runs a CDK app again and again in one Node process, so aws-cdk-lib and the
// other dependencies load once instead of on every synth. Started by
// WarmSynth (warm-synth.ts) and driven over IPC. Only Node built-ins here: this
// file ships on its own next to the bundle.

import { createRequire } from "node:module";
import * as path from "node:path";

export interface WorkerJob {
	id: number;
	/** Absolute path of the app's entry file. */
	entry: string;
	loader: "tsx" | "ts-node" | "node";
	/** The flags from the app command, when the loader is ts-node. */
	tsNode?: { project?: string; preferTsExts?: boolean; transpileOnly?: boolean };
	env: Record<string, string>;
}

export interface WorkerReply {
	id: number;
	ok: boolean;
	output: string;
	heapUsed: number;
}

// Long enough for any real app; an app that never goes idle would hang a cold synth too.
const SETTLE_TIMEOUT_MS = 5 * 60 * 1000;

const baselineEnv = { ...process.env };
const appRequire = createRequire(path.join(process.cwd(), "package.json"));
let loaderRegistered = false;
let rejections: unknown[] = [];

process.on("unhandledRejection", (reason) => rejections.push(reason));
process.on("disconnect", () => process.exit(0));
process.on("message", (job: WorkerJob) => {
	run(job).then((result) => {
		const reply: WorkerReply = { id: job.id, ...result, heapUsed: process.memoryUsage().heapUsed };
		process.send?.(reply);
	});
});

async function run(job: WorkerJob): Promise<{ ok: boolean; output: string }> {
	const output: string[] = [];
	const restoreOutput = captureOutput(output);
	const synths: (() => void)[] = [];
	const restoreOnce = captureAutoSynth(synths);
	rejections = [];
	try {
		resetEnv(job.env);
		if (!loaderRegistered) {
			if (job.loader === "tsx") appRequire("tsx/cjs/api").register();
			if (job.loader === "ts-node") appRequire("ts-node").register(job.tsNode);
			loaderRegistered = true;
		}
		forgetAppModules();
		const busyBefore = activeResources();
		appRequire(job.entry);
		await settle(busyBefore);
		if (rejections.length > 0) throw rejections[0];
		// What a fresh process would do on exit: every App writes its assembly.
		for (const synth of synths) synth();
		return { ok: true, output: output.join("") };
	} catch (err) {
		const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
		return { ok: false, output: `${output.join("")}\n${message}\n` };
	} finally {
		restoreOnce();
		restoreOutput();
	}
}

/** Drops the app's own modules so the next require reads them fresh. Dependencies stay loaded. */
function forgetAppModules(): void {
	for (const file of Object.keys(appRequire.cache)) {
		if (!/[\\/]node_modules[\\/]/.test(file)) delete appRequire.cache[file];
	}
}

function resetEnv(env: Record<string, string>): void {
	for (const key of Object.keys(process.env)) if (!(key in baselineEnv)) delete process.env[key];
	Object.assign(process.env, baselineEnv, env);
}

/** A new App registers `synth` on beforeExit. Collect those instead, since this process doesn't exit. */
function captureAutoSynth(synths: (() => void)[]): () => void {
	const once = process.once;
	process.once = function (this: NodeJS.Process, event: string | symbol, listener: (...args: unknown[]) => void) {
		if (event === "beforeExit") {
			synths.push(() => listener());
			return this;
		}
		return once.call(this, event, listener);
	} as typeof process.once;
	return () => {
		process.once = once;
	};
}

function captureOutput(output: string[]): () => void {
	const { stdout, stderr } = process;
	const writes = [stdout.write, stderr.write];
	const capture = (chunk: unknown, ...rest: unknown[]) => {
		output.push(String(chunk));
		const callback = rest.find((arg) => typeof arg === "function") as (() => void) | undefined;
		callback?.();
		return true;
	};
	stdout.write = capture as typeof stdout.write;
	stderr.write = capture as typeof stderr.write;
	return () => {
		[stdout.write, stderr.write] = writes as [typeof stdout.write, typeof stderr.write];
	};
}

/** Counts of what keeps the event loop busy: timers, sockets, file reads. */
function activeResources(): Map<string, number> {
	const counts = new Map<string, number>();
	for (const type of process.getActiveResourcesInfo()) counts.set(type, (counts.get(type) ?? 0) + 1);
	return counts;
}

/** Waits until the app has nothing left in flight, the point where a fresh process would exit. */
async function settle(before: Map<string, number>): Promise<void> {
	const deadline = Date.now() + SETTLE_TIMEOUT_MS;
	for (;;) {
		await new Promise((resolve) => setImmediate(resolve));
		const now = activeResources();
		if ([...now].every(([type, count]) => count <= (before.get(type) ?? 0))) return;
		if (Date.now() > deadline) throw new Error("The app still had work pending after 5 minutes.");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}
