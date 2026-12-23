// Runs `cdk synth` for the app, with creation stack traces on, into a folder
// cdkLens owns. Never deploys, and never writes to the app's own cdk.out.
//
// There are two ways to do it:
// - "direct" runs the `app` command from cdk.json ourselves, passing the same
//   context the CDK CLI would, plus a setting that skips asset bundling. We
//   only ever read templates, so bundling Lambda code is wasted time, and the
//   CLI's own startup cost goes away too. Usually about twice as fast.
// - "cli" goes through `cdk synth`. Slower, but the CLI can resolve context
//   lookups (`Vpc.fromLookup` and friends) against your AWS account.
//
// Direct mode can also run in a process that stays up between synths
// (warm-synth.ts), which skips loading aws-cdk-lib every time.

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssemblyModel } from "./model";
import { awsCdkLibVersion, isPythonApp, MIN_AWS_CDK_LIB, MIN_JSII, virtualEnvBins } from "./python";
import { type WarmSynth, warmEntryOf } from "./warm-synth";

export type SynthMode = "direct" | "cli";

export interface SynthOptions {
	/** The folder with cdk.json. */
	appDir: string;
	/** Where the cloud assembly goes. Emptied first. */
	outdir: string;
	mode?: SynthMode;
	/** The CLI command. Setting anything other than the default forces "cli" mode. */
	command?: string;
	extraArgs?: string[];
	env?: Record<string, string>;
	onOutput?: (chunk: string) => void;
	/** Direct mode only: run the app in this already-warm process when it qualifies. */
	warm?: WarmSynth;
}

export interface SynthResult {
	ok: boolean;
	durationMs: number;
	output: string;
	mode: SynthMode;
	/** Direct mode only: the app needs lookups only the CLI can resolve. */
	needsCli?: boolean;
	/** Ran in the warm process, with dependencies already loaded. */
	warm?: boolean;
	/** The app is written in a CDK language cdkLens doesn't support. Nothing was run. */
	unsupported?: boolean;
}

const DEFAULT_COMMAND = "npx cdk synth";

// Source maps make traces point at .ts files. The default limit of 10 frames is
// too short to get out of deep library code (a VPC's subnets, for example).
const NODE_OPTIONS = "--enable-source-maps --stack-trace-limit=30";

interface Invocation {
	mode: SynthMode;
	commandLine: string;
	env: Record<string, string>;
}

export async function synth(opts: SynthOptions): Promise<SynthResult> {
	const started = Date.now();
	emptyDir(opts.outdir);

	const language = unsupportedLanguage(opts.appDir);
	if (language) {
		const output = `cdkLens works with TypeScript, JavaScript and Python CDK apps. This one is written in ${language}: its stack traces point into jsii, not at your code.\n`;
		opts.onOutput?.(output);
		return { ok: false, durationMs: 0, output, mode: opts.mode ?? "direct", unsupported: true };
	}

	const invocation = (opts.mode !== "cli" && directInvocation(opts)) || cliInvocation(opts);
	const target =
		invocation.mode === "direct" && opts.warm?.enabled ? warmEntryOf(invocation.commandLine, opts.appDir) : undefined;

	let warmFailed = false;
	if (target && opts.warm) {
		const warm = await opts.warm.run(target, { ...opts.env, ...invocation.env });
		opts.onOutput?.(warm.output);
		const result = judge(invocation, opts.outdir, warm.ok, warm.output, started);
		if (result.ok || result.needsCli) return { ...result, warm: true };
		// Could be the app, could be the warm process. A fresh one tells them apart.
		warmFailed = true;
		opts.onOutput?.("\n[cdkLens] warm synth failed; trying a fresh process\n");
		emptyDir(opts.outdir);
	}

	const { exitCode, output } = await run(invocation, opts);
	const result = judge(invocation, opts.outdir, exitCode === 0, output, started);
	if (warmFailed && result.ok) {
		opts.onOutput?.("[cdkLens] this app only synthesizes in a fresh process; warm synth is off for it\n");
		opts.warm?.disable();
	}
	return result;
}

function judge(
	invocation: Invocation,
	outdir: string,
	exitedOk: boolean,
	output: string,
	started: number,
): SynthResult {
	const result = { durationMs: Date.now() - started, output, mode: invocation.mode };
	if (!exitedOk || !fs.existsSync(path.join(outdir, "manifest.json"))) return { ...result, ok: false };
	// Run directly, an app that needs a lookup "succeeds" with placeholder values.
	if (invocation.mode === "direct" && hasMissingContext(outdir)) return { ...result, ok: false, needsCli: true };
	return { ...result, ok: true };
}

const OTHER_LANGUAGES: Record<string, string> = {
	mvn: "Java",
	gradle: "Java",
	java: "Java",
	dotnet: "C#",
	go: "Go",
};

/** The language of an app that isn't TypeScript, JavaScript or Python, read from the first word of its `app` command. */
export function unsupportedLanguage(appDir: string): string | undefined {
	const app = readJson<{ app?: string }>(path.join(appDir, "cdk.json"))?.app ?? "";
	const program = path.basename(app.trim().split(/\s+/)[0] ?? "").replace(/\.(exe|cmd|bat)$/i, "");
	return OTHER_LANGUAGES[program.toLowerCase()] ?? (/^gradlew$/i.test(program) ? "Java" : undefined);
}

/** A line of advice for a failed synth whose app needs AWS lookups and has no credentials. */
export function lookupHint(output: string): string | undefined {
	if (!/Need to perform AWS calls for account|no credentials have been configured/i.test(output)) return undefined;
	return "[cdkLens] This app looks up values in your AWS account (fromLookup and similar), and no AWS credentials were found. Set AWS_PROFILE (or use an environment with a profile), or commit cdk.context.json with the looked-up values.";
}

/** Why nothing traced, when the app's aws-cdk-lib is too old to record creation stacks. */
export function untracedHint(appDir: string): string {
	if (isPythonApp(appDir)) return untracedPythonHint(appDir);
	for (let dir = path.resolve(appDir); ; dir = path.dirname(dir)) {
		const version = readJson<{ version?: string }>(
			path.join(dir, "node_modules", "aws-cdk-lib", "package.json"),
		)?.version;
		if (version)
			return `No resource could be traced to your code. This app uses aws-cdk-lib ${version}, which may be too old to record where resources are created. Try a newer version.`;
		if (path.dirname(dir) === dir) break;
	}
	return "No resource could be traced to your code. The app's aws-cdk-lib may be too old to record where resources are created.";
}

function untracedPythonHint(appDir: string): string {
	const found = awsCdkLibVersion(appDir);
	const used = found ? `This app uses aws-cdk-lib ${found}, which is` : "The app's aws-cdk-lib may be";
	return `No resource could be traced to your code. ${used} too old to record where Python code creates resources. Upgrade to aws-cdk-lib ${MIN_AWS_CDK_LIB} or newer (with jsii ${MIN_JSII} or newer).`;
}

/** The hint for a synth where resources exist but none traced to code, else undefined. */
export function untracedMessage(appDir: string, model: AssemblyModel | undefined): string | undefined {
	const resources = [...(model?.resources.values() ?? [])];
	return resources.length > 0 && resources.every((r) => r.frames.length === 0) ? untracedHint(appDir) : undefined;
}

function emptyDir(dir: string): void {
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(dir, { recursive: true });
}

function cliInvocation(opts: SynthOptions): Invocation {
	const args = ["--quiet", "--no-staging", "--no-notices", "-o", opts.outdir, ...(opts.extraArgs ?? [])];
	return {
		mode: "cli",
		commandLine: [opts.command ?? DEFAULT_COMMAND, ...args.map(shellQuote)].join(" "),
		// The CLI turns stack traces off unless asked for debug output.
		env: { CDK_DEBUG: "true", ...(isPythonApp(opts.appDir) && { ...pathWithLocalBins(opts.appDir), ...pythonEnv() }) },
	};
}

/** The direct invocation, or undefined when this app has to go through the CLI. */
function directInvocation(opts: SynthOptions): Invocation | undefined {
	if (opts.command && opts.command !== DEFAULT_COMMAND) return undefined;
	const cdkJson = readJson<{ app?: string; context?: object }>(path.join(opts.appDir, "cdk.json"));
	if (!cdkJson?.app) return undefined;

	const contextArgs = parseContextArgs(opts.extraArgs ?? []);
	if (!contextArgs) return undefined;

	// Same precedence as the CDK CLI: user defaults, then cdk.json, then cached lookups, then -c flags.
	const context = {
		...readJson<{ context?: object }>(path.join(os.homedir(), ".cdk.json"))?.context,
		...cdkJson.context,
		...readJson<object>(path.join(opts.appDir, "cdk.context.json")),
		...contextArgs,
		"aws:cdk:enable-path-metadata": true,
		"aws:cdk:disable-asset-staging": true,
		// An empty list means "bundle assets for no stack".
		"aws:cdk:bundling-stacks": [],
	};

	// Older aws-cdk-lib records creation stacks only in debug mode, which the CDK CLI sets for us.
	const env: Record<string, string> = {
		CDK_OUTDIR: opts.outdir,
		CDK_DEBUG: "true",
		...pathWithLocalBins(opts.appDir),
		...(isPythonApp(opts.appDir) && pythonEnv()),
	};
	const json = JSON.stringify(context);
	if (json.length > 16_000) {
		// Windows caps the size of the environment block. CDK can read large contexts from a file instead.
		const file = `${opts.outdir}.context.json`;
		fs.writeFileSync(file, json);
		env.CONTEXT_OVERFLOW_LOCATION_ENV = file;
	} else {
		env.CDK_CONTEXT_JSON = json;
	}
	return { mode: "direct", commandLine: cdkJson.app, env };
}

/** Turns ["-c", "env=dev"] into { env: "dev" }. Undefined if there's any other kind of argument. */
function parseContextArgs(args: string[]): Record<string, string> | undefined {
	const context: Record<string, string> = {};
	for (let i = 0; i < args.length; i += 2) {
		if (args[i] !== "-c" && args[i] !== "--context") return undefined;
		const [key, ...value] = (args[i + 1] ?? "").split("=");
		context[key] = value.join("=");
	}
	return context;
}

function hasMissingContext(outdir: string): boolean {
	const manifest = readJson<{ missing?: unknown[] }>(path.join(outdir, "manifest.json"));
	return (manifest?.missing?.length ?? 0) > 0;
}

function run(invocation: Invocation, opts: SynthOptions): Promise<{ exitCode: number | null; output: string }> {
	return new Promise((resolve) => {
		const child = spawn(invocation.commandLine, {
			cwd: opts.appDir,
			shell: true,
			env: {
				...process.env,
				...opts.env,
				...invocation.env,
				NODE_OPTIONS: [process.env.NODE_OPTIONS, NODE_OPTIONS].filter(Boolean).join(" "),
			},
		});
		let output = "";
		const collect = (chunk: Buffer) => {
			output += chunk.toString();
			opts.onOutput?.(chunk.toString());
		};
		child.stdout?.on("data", collect);
		child.stderr?.on("data", collect);
		child.on("error", (err) => resolve({ exitCode: 1, output: `${output}\n${err.message}` }));
		child.on("close", (exitCode) => resolve({ exitCode, output }));
	});
}

/**
 * PATH with every node_modules/.bin from the app up to the filesystem root in
 * front, the way npx sets it up. cdk.json often says `tsx bin/app.ts` and
 * relies on that. A Python app gets its virtualenv in front of those.
 */
function pathWithLocalBins(appDir: string): Record<string, string> {
	const bins: string[] = [];
	for (let dir = path.resolve(appDir); ; dir = path.dirname(dir)) {
		const bin = path.join(dir, "node_modules", ".bin");
		if (fs.existsSync(bin)) bins.push(bin);
		if (path.dirname(dir) === dir) break;
	}
	if (isPythonApp(appDir)) bins.unshift(...virtualEnvBins(appDir));
	// Windows spells it "Path", and environment keys are case-sensitive in Node.
	const key = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
	return { [key]: [...bins, process.env[key] ?? ""].join(path.delimiter) };
}

/** Makes jsii write the app's Python frames into creation stacks. Both settings are read when the app starts. */
function pythonEnv(): Record<string, string> {
	// Output is captured through a pipe, which Windows would encode as cp1252.
	return { JSII_HOST_STACK_TRACES: "1", PYTHONIOENCODING: "utf-8" };
}

function shellQuote(arg: string): string {
	if (/^[\w@%+=:,./\\-]+$/.test(arg)) return arg;
	if (process.platform === "win32") return `"${arg.replace(/"/g, '""')}"`;
	return `'${arg.replace(/'/g, "'\\''")}'`;
}

function readJson<T>(file: string): T | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		return undefined;
	}
}

/** Every folder with a cdk.json, a few levels deep, skipping dependencies and build output. */
export function findCdkApps(root: string, maxDepth = 4): string[] {
	const skip = new Set(["node_modules", "cdk.out", "dist", "build", "out", "venv", "__pycache__", "site-packages"]);
	const found: string[] = [];
	const visit = (dir: string, depth: number) => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		if (entries.some((e) => e.isFile() && e.name === "cdk.json")) found.push(dir);
		if (depth === maxDepth) return;
		for (const entry of entries) {
			if (entry.isDirectory() && !skip.has(entry.name) && !entry.name.startsWith(".")) {
				visit(path.join(dir, entry.name), depth + 1);
			}
		}
	};
	visit(root, 0);
	return found;
}
