// The Python side of warm synth: one interpreter per app with aws-cdk-lib and
// jsii already loaded, running the app again for each synth (synth-worker.py).
// Jobs and replies are JSON lines on stdin and stdout.

import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isPythonCommand, programOf } from "./python";

// A fresh process now and then keeps state CDK and jsii hold globally from piling up.
const MAX_RUNS = 25;
// Long enough for any real app; an app that never finishes would hang a cold synth too.
const RUN_TIMEOUT_MS = 5 * 60 * 1000;
const RUNNERS = new Set(["uv", "poetry", "pipenv", "pdm", "rye", "hatch"]);
/** Flags that don't change what the app does. */
const HARMLESS_FLAGS = new Set(["-u", "-B"]);

export interface PythonEntry {
	loader: "python";
	/** Absolute path of the app's entry file. */
	entry: string;
	/** The interpreter and anything that goes before the script, e.g. ["uv", "run", "python"]. */
	launcher: string[];
}

interface PythonReply {
	id: number;
	ok: boolean;
	output: string;
}

/** The entry file and interpreter for an app command, or undefined when it can't run warm. */
export function pythonEntryOf(appCommand: string, appDir: string): PythonEntry | undefined {
	if (!isPythonCommand(appCommand) || /&&|["'|;<>`$]/.test(appCommand)) return undefined;
	const words = appCommand.trim().split(/\s+/);
	const file = words.pop();
	if (!file?.endsWith(".py")) return undefined;

	const launcher = launcherOf(words, appDir);
	const entry = path.resolve(appDir, file);
	return launcher && fs.existsSync(entry) ? { loader: "python", entry, launcher } : undefined;
}

/** `python`, `.venv/bin/python -u`, `py -3.12`, `uv run`, `poetry run python`… up to the script. */
function launcherOf(words: string[], appDir: string): string[] | undefined {
	const [program, ...rest] = words;
	if (RUNNERS.has(programOf(program))) {
		const [run, python, ...extra] = rest;
		if (run !== "run" || extra.length > 0 || (python !== undefined && programOf(python) !== "python")) return undefined;
		return [program, "run", "python"];
	}
	// Anything else would change how the app starts.
	if (rest.some((word) => !HARMLESS_FLAGS.has(word) && !/^-\d(\.\d+)?$/.test(word))) return undefined;
	const flags = rest.filter((word) => !HARMLESS_FLAGS.has(word));
	// An interpreter given by path is relative to the app, not to wherever cdkLens runs.
	return [/[\\/]/.test(program) ? path.resolve(appDir, program) : program, ...flags];
}

export class PythonWorker {
	private child?: ChildProcess;
	private runs = 0;
	private nextId = 0;
	private stderr = "";

	constructor(private readonly appDir: string) {}

	/** Runs the app once in the warm process. */
	run(target: PythonEntry, env: Record<string, string>): Promise<{ ok: boolean; output: string }> {
		const child = this.start(target, env);
		const id = ++this.nextId;
		return new Promise((resolve) => {
			let buffer = "";
			const done = (result: { ok: boolean; output: string }) => {
				clearTimeout(timer);
				child.stdout?.off("data", onData);
				child.off("exit", onExit);
				child.off("error", onError);
				this.runs++;
				if (!result.ok || this.runs >= MAX_RUNS) this.stop();
				resolve(result);
			};
			const onData = (chunk: Buffer) => {
				buffer += chunk.toString();
				const reply = lastReply(buffer, id);
				if (reply) done(reply);
			};
			const onExit = (code: number | null) =>
				done({ ok: false, output: `${this.stderr}\nSynth worker exited with code ${code}.\n` });
			const onError = (err: Error) => done({ ok: false, output: `${err.message}\n` });
			const timer = setTimeout(
				() => done({ ok: false, output: "The app still had not finished after 5 minutes.\n" }),
				RUN_TIMEOUT_MS,
			);
			child.stdout?.on("data", onData);
			child.on("exit", onExit);
			child.on("error", onError);
			child.stdin?.write(`${JSON.stringify({ id, entry: target.entry, env })}\n`);
		});
	}

	stop(): void {
		// A launcher like `uv run` may leave the interpreter behind; it exits when its stdin closes.
		this.child?.stdin?.end();
		this.child?.kill();
		this.child = undefined;
		this.runs = 0;
	}

	private start(target: PythonEntry, env: Record<string, string>): ChildProcess {
		if (this.child) return this.child;
		const [program, ...args] = target.launcher;
		const child = spawn(program, [...args, "-u", path.join(__dirname, "synth-worker.py")], {
			cwd: this.appDir,
			// The jsii host reads its settings when it starts, so they have to be there from the first run.
			env: { ...process.env, ...env },
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		this.stderr = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			this.stderr = (this.stderr + chunk.toString()).slice(-10_000);
		});
		// A dead worker is reported by the run waiting on it; a write to its pipe must not throw.
		child.on("error", () => {});
		child.stdin?.on("error", () => {});
		child.on("exit", () => {
			if (this.child === child) this.stop();
		});
		this.child = child;
		return child;
	}
}

/** The reply to job `id`, once its whole line has arrived. */
function lastReply(buffer: string, id: number): PythonReply | undefined {
	for (const line of buffer.split("\n").slice(0, -1)) {
		try {
			const reply = JSON.parse(line) as PythonReply;
			if (reply.id === id) return reply;
		} catch {}
	}
	return undefined;
}
