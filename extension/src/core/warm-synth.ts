// Keeps one process per app with aws-cdk-lib already loaded, and runs the app
// in it again for each synth (synth-worker.ts, or synth-worker.py for Python).
// Loading dependencies is a large part of a cold synth, so this cuts most of it.
// Apps started with tsx, ts-node or node qualify (the forms `cdk init` and
// projen write), and so do plain Python commands; everything else synthesizes cold.

import { type ChildProcess, fork } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isPythonCommand } from "./python";
import type { WorkerJob, WorkerReply } from "./synth-worker";
import { type PythonEntry, PythonWorker, pythonEntryOf } from "./warm-python";

// A fresh process now and then keeps state CDK holds globally (token maps) from piling up.
const MAX_RUNS = 25;
const MAX_HEAP_BYTES = 2 * 1024 ** 3;

type NodeEntry = Omit<WorkerJob, "id" | "env">;
export type WarmEntry = NodeEntry | PythonEntry;

const LOADER_MODULES = { tsx: "tsx/cjs/api", "ts-node": "ts-node", node: undefined };

/** The entry file and loader for an app command, or undefined when it can't run warm. */
export function warmEntryOf(appCommand: string, appDir: string): WarmEntry | undefined {
	if (isPythonCommand(appCommand)) return pythonEntryOf(appCommand, appDir);
	return nodeEntryOf(appCommand, appDir);
}

function nodeEntryOf(appCommand: string, appDir: string): NodeEntry | undefined {
	const steps = appCommand.split("&&").map((step) => step.trim());
	// `cdk init` writes "npx tsc && npx tsx bin/app.ts". With noEmit, tsc only type-checks.
	if (steps.length === 2 && /^(npx\s+)?tsc$/.test(steps[0]) && typeCheckOnly(appDir)) steps.shift();
	if (steps.length !== 1 || /["'|;<>`$]/.test(steps[0])) return undefined;

	const words = steps[0].split(/\s+/);
	if (words[0] === "npx") words.shift();
	const loader = words.shift() as NodeEntry["loader"];
	if (!Object.hasOwn(LOADER_MODULES, loader)) return undefined;
	const file = words.pop();
	if (!file) return undefined;
	const tsNode = loader === "ts-node" ? tsNodeOptions(words, appDir) : undefined;
	if (loader === "ts-node" ? !tsNode : words.length > 0) return undefined;

	const entry = path.resolve(appDir, file);
	if (!fs.existsSync(entry)) return undefined;
	// ES modules can't be dropped from the module cache, so the app would never reload.
	const pkg = readJson<{ type?: string }>(path.join(appDir, "package.json"));
	if (pkg?.type === "module" || /\.m[jt]s$/.test(entry)) return undefined;
	const loaderModule = LOADER_MODULES[loader];
	if (loaderModule && !resolvesFrom(appDir, loaderModule)) return undefined;
	return tsNode ? { entry, loader, tsNode } : { entry, loader };
}

/** The ts-node flags `cdk init` and projen use. Anything else runs cold. */
function tsNodeOptions(flags: string[], appDir: string): WorkerJob["tsNode"] | undefined {
	const options: NonNullable<WorkerJob["tsNode"]> = {};
	for (let i = 0; i < flags.length; i++) {
		const flag = flags[i];
		if (flag === "--prefer-ts-exts") options.preferTsExts = true;
		else if (flag === "-T" || flag === "--transpile-only") options.transpileOnly = true;
		else if ((flag === "-P" || flag === "--project") && flags[i + 1])
			options.project = path.resolve(appDir, flags[++i]);
		else return undefined;
	}
	return options;
}

function typeCheckOnly(appDir: string): boolean {
	const tsconfig = fs.existsSync(path.join(appDir, "tsconfig.json"))
		? fs.readFileSync(path.join(appDir, "tsconfig.json"), "utf8")
		: "";
	return /^\s*"noEmit"\s*:\s*true/m.test(tsconfig);
}

export class WarmSynth {
	private child?: ChildProcess;
	private runs = 0;
	private nextId = 0;
	private disabled = false;
	private stderr = "";
	private readonly python: PythonWorker;

	constructor(private readonly appDir: string) {
		this.python = new PythonWorker(appDir);
	}

	get enabled(): boolean {
		return !this.disabled;
	}

	/** Runs the app once in the warm process. */
	run(target: WarmEntry, env: Record<string, string>): Promise<{ ok: boolean; output: string }> {
		if (target.loader === "python") return this.python.run(target, env);
		const child = this.start();
		const job: WorkerJob = { id: ++this.nextId, ...target, env };
		return new Promise((resolve) => {
			const done = (result: { ok: boolean; output: string }, heapUsed = 0) => {
				child.off("message", onMessage);
				child.off("exit", onExit);
				this.runs++;
				if (!result.ok || this.runs >= MAX_RUNS || heapUsed > MAX_HEAP_BYTES) this.stop();
				resolve(result);
			};
			const onMessage = (reply: WorkerReply) => {
				if (reply.id === job.id) done(reply, reply.heapUsed);
			};
			const onExit = (code: number | null) =>
				done({ ok: false, output: `${this.stderr}\nSynth worker exited with code ${code}.\n` });
			child.on("message", onMessage);
			child.on("exit", onExit);
			child.send(job);
		});
	}

	/** Stops using the warm process for this app, after it gave a different answer than a cold synth. */
	disable(): void {
		this.disabled = true;
		this.stop();
	}

	stop(): void {
		this.python.stop();
		this.child?.kill();
		this.child = undefined;
		this.runs = 0;
	}

	private start(): ChildProcess {
		if (this.child) return this.child;
		const child = fork(path.join(__dirname, "synth-worker.js"), [], {
			cwd: this.appDir,
			// The user's node, as a cold synth would use, not the one running VS Code.
			execPath: "node",
			execArgv: ["--enable-source-maps", "--stack-trace-limit=30"],
			// The app's own output comes back with each reply. stderr only matters if the worker dies.
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		});
		this.stderr = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			this.stderr = (this.stderr + chunk.toString()).slice(-10_000);
		});
		child.on("exit", () => {
			if (this.child === child) this.stop();
		});
		this.child = child;
		return child;
	}
}

function resolvesFrom(dir: string, request: string): boolean {
	try {
		require.resolve(request, { paths: [dir] });
		return true;
	} catch {
		return false;
	}
}

function readJson<T>(file: string): T | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		return undefined;
	}
}
