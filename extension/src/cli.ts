#!/usr/bin/env node
// cdklens on the command line: the same engine as the VS Code extension, for
// terminals, CI and AI agents. Every command synthesizes the app first.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findNode } from "./core/assembly";
import type { AssemblyDiff } from "./core/diff";
import { type Environment, type EnvironmentConfig, findConfig, loadConfig, synthEnv } from "./core/environments";
import { frameKey } from "./core/frames";
import { inferEnvironments, inferredEnvironments, safeDefault } from "./core/infer-environments";
import { isPutBack, notPutBackMessage, type Recovery } from "./core/pending-edit";
import { awsProfiles } from "./core/profiles";
import { Session } from "./core/session";
import { toSource } from "./core/source";
import { describeSelector } from "./core/stage-selector";
import { findCdkApps, untracedMessage } from "./core/synth";
import { constructPathArg, reachOf, traceConstruct } from "./core/trace";

const HELP = `cdklens: see what every line of your CDK app deploys

Usage
  cdklens summary                          Stacks, resources and how much traces to source
  cdklens trace <construct-path>           The chain of lines that created a construct
  cdklens reach <file>:<line>              What a line of code creates, and in which stacks
  cdklens impact <file>:<line> <key>=<v>   Preview an edit: resynth, diff every stack, restore the file

Options
  --app <dir>          Folder with cdk.json (default: the nearest one)
  --env <name>         Environment to look at (dev, ppd, prod…). Default: detected from the app, starting on a dev-like one
  --env KEY=VALUE      Environment variable for synth (repeatable)
  --arg <arg>          Extra argument for synth, such as -c env=dev (repeatable)
  --profile <name>     AWS profile for synth
  --region <region>    Region for synth
  --config <file>      Environments file (default: the nearest cdklens.config.json)
  --json               Machine-readable output
  --fail-on-replace    impact: exit with code 2 if any resource would be replaced

cdklens doesn't deploy. impact puts the file back, and never over changes you saved meanwhile.`;

interface Options {
	command?: string;
	positional: string[];
	app?: string;
	env: Record<string, string>;
	/** --env <name>: which environment to look at. */
	envName?: string;
	/** The environment synth ran with, when the app has several. */
	picked?: string;
	synthArgs: string[];
	json: boolean;
	failOnReplace: boolean;
	profile?: string;
	region?: string;
	config?: string;
}

function parseOptions(argv: string[]): Options {
	const options: Options = { positional: [], env: {}, synthArgs: [], json: false, failOnReplace: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--app") options.app = argv[++i];
		else if (arg === "--env") {
			const given = argv[++i] ?? "";
			// KEY=VALUE is a variable for synth; a bare name is an environment.
			if (given.includes("=")) {
				const [key, ...value] = given.split("=");
				options.env[key] = value.join("=");
			} else options.envName = given;
		} else if (arg === "--arg") options.synthArgs.push(argv[++i]);
		else if (arg === "--json") options.json = true;
		else if (arg === "--fail-on-replace") options.failOnReplace = true;
		else if (arg === "--profile") options.profile = argv[++i];
		else if (arg === "--region") options.region = argv[++i];
		else if (arg === "--config") options.config = argv[++i];
		else if (arg === "-h" || arg === "--help") options.command = "help";
		else if (!options.command) options.command = arg;
		else options.positional.push(arg);
	}
	return options;
}

// ---- Output ----

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const color = (code: number) => (text: string | number) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : String(text));
const bold = color(1);
const dim = color(2);
const red = color(31);
const green = color(32);
const cyan = color(36);

function relative(file: string): string {
	return path.relative(process.cwd(), file) || file;
}

function printJson(value: unknown) {
	console.log(JSON.stringify(value, null, 2));
}

function printDiff(diff: AssemblyDiff) {
	const { stacks, resources, replacements } = diff.totals;
	const replaced = replacements > 0 ? red(bold(`${replacements} replaced`)) : green("0 replaced");
	console.log(`${bold(stacks)} stacks, ${bold(resources)} resources change, ${replaced}\n`);
	for (const stack of diff.stacks) {
		console.log(`  ${bold(stack.displayName)}${stack.status === "changed" ? "" : ` (${stack.status})`}`);
		for (const change of stack.resources) {
			const tag = change.replacement
				? red("REPLACE")
				: { CREATE: green("CREATE "), DELETE: red("DELETE "), UPDATE: cyan("UPDATE ") }[change.action];
			const properties = change.properties.length ? dim(` ${change.properties.join(", ")}`) : "";
			const nested = change.nestedStack ? dim(` in ${change.nestedStack.slice(1)}`) : "";
			console.log(`    ${tag} ${change.logicalId} ${dim(change.resourceType)}${properties}${nested}`);
		}
	}
}

// ---- Commands ----

function summary(session: Session, options: Options) {
	const resources = [...session.model!.resources.values()];
	const traced = resources.filter((r) => r.frames.length > 0).length;
	const byService = new Map<string, number>();
	for (const resource of resources) {
		const service = resource.type.split("::")[1] ?? "?";
		byService.set(service, (byService.get(service) ?? 0) + 1);
	}
	const services = [...byService].sort((a, b) => b[1] - a[1]);
	const result = {
		...(options.picked && { environment: options.picked }),
		stacks: session.model!.stacks.size,
		resources: resources.length,
		traced,
		coverage: resources.length ? traced / resources.length : 1,
		services: Object.fromEntries(services),
	};
	if (options.json) return printJson(result);

	const count = (n: number, noun: string) => `${bold(n)} ${n === 1 ? noun : `${noun}s`}`;
	const stacks = count(result.stacks, "stack");
	if (result.resources === 0) return console.log(`${stacks} · no resources yet\n`);
	const coverage = `${Math.round(result.coverage * 100)}%`;
	console.log(`${stacks} · ${count(result.resources, "resource")} · ${bold(coverage)} traced to source\n`);
	for (const [service, count] of services.slice(0, 15)) console.log(`  ${String(count).padStart(5)}  ${service}`);
}

function trace(session: Session, options: Options) {
	const nodePath = constructPathArg(options.positional[0] ?? "");
	if (!findNode(session.model!.root, nodePath)) throw new Error(`No construct at ${nodePath}`);
	const chain = traceConstruct(session.model!, nodePath);
	if (options.json) return printJson({ path: nodePath, chain });

	console.log(bold(nodePath));
	chain.forEach((frame, i) => {
		const { snippet } = session.source.inspectCallSite(frame, false);
		const label = i === 0 ? cyan("defined ") : dim("called  ");
		console.log(`  ${label} ${relative(frame.file)}:${frame.line}  ${dim(snippet)}`);
	});
}

function reach(session: Session, options: Options) {
	const { file, line } = parseFileLine(options.positional[0]);
	const { resources, stacks } = reachOrFail(session, file, line);
	if (options.json) {
		const list = resources.map((r) => ({ path: r.path, type: r.type, logicalId: r.logicalId }));
		return printJson({ file, line, stacks, resources: list });
	}

	const where = `${relative(file)}:${line}`;
	console.log(`${bold(where)} creates ${bold(resources.length)} resources in ${bold(stacks.length)} stacks\n`);
	for (const stack of stacks) {
		console.log(`  ${bold(stack.slice(1))}`);
		for (const resource of resources.filter((r) => r.stackPath === stack)) {
			console.log(`    ${resource.type} ${dim(resource.path.slice(stack.length))}`);
		}
	}
}

async function impact(session: Session, options: Options) {
	const { file, line } = parseFileLine(options.positional[0]);
	const [key, ...valueParts] = (options.positional[1] ?? "").split("=");
	if (!key || valueParts.length === 0) throw new Error("impact needs <key>=<value>, e.g. memorySize=1024");
	const value = valueParts.join("=");

	const { resources } = reachOrFail(session, file, line);
	const frame = resources.flatMap((r) => r.frames).find((f) => frameKey(f.file, f.line) === frameKey(file, line))!;

	// A plain literal doesn't need the type checker, which is slow to load. Only
	// use it when the value has to be followed to where it's defined.
	let site = session.source.inspectCallSite(frame, false);
	let prop = site.props.find((p) => p.keyPath.join(".") === key);
	if (!prop?.editable) {
		site = session.source.inspectCallSite(frame);
		prop = site.props.find((p) => p.keyPath.join(".") === key);
	}
	if (!prop) {
		const available = site.props.map((p) => p.keyPath.join(".")).join(", ");
		throw new Error(`No property "${key}" at ${relative(file)}:${line}. Found: ${available}`);
	}
	if (!prop.editable || !prop.anchor || prop.anchorText === undefined) {
		throw new Error(`"${key}" is not a literal here (${prop.reason ?? "computed"}).`);
	}

	if (prop.type === "enum" && prop.options && !prop.options.includes(value)) {
		throw new Error(`"${value}" is not one of: ${prop.options.join(", ")}`);
	}
	const newSource = toSource(value, prop.type, prop.anchorText);
	const outcome = await session.edit(prop.anchor, prop.anchorText, newSource, true);
	if (!outcome.ok || !outcome.diff) {
		const tail = outcome.synth.output.split(/\r?\n/).slice(-30).join("\n");
		const file = outcome.notRestored ? notPutBackMessage(outcome.file) : "file restored";
		throw new Error(`synth failed with the change (${file}):\n${tail}`);
	}

	if (options.json) {
		const notRestored = outcome.notRestored ? outcome.file : undefined;
		printJson({ key, from: prop.anchorText, to: value, definedAt: prop.definedAt, notRestored, ...outcome.diff });
	} else {
		const definedAt = prop.definedAt && dim(` (defined at ${relative(prop.definedAt.file)}:${prop.definedAt.line})`);
		console.log(`${bold(key)}: ${red(prop.anchorText)} → ${green(newSource)}${definedAt ?? ""}\n`);
		printDiff(outcome.diff);
		if (outcome.note)
			console.log(`
${red(outcome.note)}`);
		if (outcome.reverted) console.log(dim("\npreview only, file restored"));
	}
	if (outcome.notRestored) {
		console.error(red(notPutBackMessage(outcome.file)));
		process.exitCode = 1;
	}
	if (options.failOnReplace && outcome.diff.totals.replacements > 0) process.exitCode = 2;
}

const COMMANDS: Record<string, (session: Session, options: Options) => void | Promise<void>> = {
	summary,
	trace,
	reach,
	impact,
};

// ---- Plumbing ----

function parseFileLine(spec: string | undefined): { file: string; line: number } {
	const match = spec?.match(/^(.*):(\d+)$/);
	if (!match) throw new Error(`Expected <file>:<line>, got "${spec ?? ""}"`);
	return { file: path.resolve(match[1]), line: Number(match[2]) };
}

function reachOrFail(session: Session, file: string, line: number) {
	const result = reachOf(session.model!, file, line);
	if (result.resources.length === 0) {
		throw new Error(`Nothing in the synthesized app is created through ${relative(file)}:${line}`);
	}
	return result;
}

/** The app in this folder or the nearest parent, else the first one found below. */
function findApp(start: string): string | undefined {
	for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
		if (fs.existsSync(path.join(dir, "cdk.json"))) return dir;
		if (path.dirname(dir) === dir) break;
	}
	const apps = findCdkApps(path.resolve(start), 3);
	if (apps.length > 1) {
		const names = apps.map((dir) => relative(dir)).join(", ");
		process.stderr.write(
			dim(`Found ${apps.length} CDK apps below here (${names}). Using ${relative(apps[0])}; pass --app <dir> to pick another.
`),
		);
	}
	return apps[0];
}

interface ResolvedEnvironments {
	config: EnvironmentConfig;
	/** Where the list came from, in words. */
	note?: string;
}

/** Config file, else environments detected from the app, else one default. `errorText` is a failed synth's output. */
function resolveEnvironments(appDir: string, options: Options, errorText?: string): ResolvedEnvironments {
	const configFile = options.config ? path.resolve(options.config) : findConfig(appDir);
	const fallback = { env: options.env, args: options.synthArgs, profile: options.profile, region: options.region };
	const profiles = awsProfiles();
	const inferred = configFile ? undefined : inferEnvironments(appDir, { errorText, profiles });
	const detected = inferred ? inferredEnvironments(inferred.selector, inferred.names, fallback, profiles) : [];
	const config = loadConfig(configFile, fallback, {}, detected);
	if (configFile) return { config, note: `From ${relative(configFile)}` };
	if (inferred && config.source === "detected")
		return { config, note: `Detected from ${describeSelector(inferred.selector)}` };
	return { config };
}

/** The environment asked for with --env. Without one: the only one, or a safe start (never prod-like) for a detected list. */
function pickEnvironment({ config }: ResolvedEnvironments, name?: string): Environment {
	const names = config.environments.map((e) => e.name);
	if (name) {
		const found = config.environments.find((e) => e.name === name);
		if (found) return found;
		if (config.source === "default") {
			throw new Error(
				`cdkLens found no environments for this app. Pass --arg "-c env=${name}" or --env VAR=${name} yourself.`,
			);
		}
		throw new Error(`No environment named "${name}". Valid: ${names.join(", ")}`);
	}
	if (names.length === 1 || config.source !== "detected") return config.environments[0];
	const safe = safeDefault(names);
	if (!safe) throw new Error(`Environments: ${names.join(", ")}. Pass ${envOptions(names)} to pick one.`);
	return config.environments.find((e) => e.name === safe) as Environment;
}

const envOptions = (names: string[]) => names.map((name) => `--env ${name}`).join(" or ");

/** The environments a failed synth asks for, when the code alone showed none. */
function environmentsFromError(appDir: string, options: Options, output: string): ResolvedEnvironments | undefined {
	const guessed = resolveEnvironments(appDir, options, output);
	return guessed.config.source === "detected" ? guessed : undefined;
}

function openSession(appDir: string, environment: Environment): Session {
	return new Session({
		appDir,
		workDir: fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-cli-")),
		env: synthEnv(environment),
		extraArgs: environment.args,
	});
}

async function synthesize(options: Options): Promise<Session> {
	const appDir = options.app ? path.resolve(options.app) : findApp(process.cwd());
	if (!appDir) throw new Error("No cdk.json found. Pass --app <dir>.");
	const log = (text: string) => !options.json && process.stderr.write(dim(text));

	let resolved = resolveEnvironments(appDir, options);
	// With no environment known, --env can only be checked once a failed synth has named them.
	const unknown = resolved.config.source === "default";
	let environment = unknown ? resolved.config.environments[0] : pickEnvironment(resolved, options.envName);
	let session: Session;
	let result: Awaited<ReturnType<Session["refresh"]>>;
	for (let attempt = 0; ; attempt++) {
		const count = resolved.config.environments.length;
		options.picked = count > 1 ? environment.name : undefined;
		if (count > 1) {
			const others = resolved.config.environments.filter((e) => e !== environment).map((e) => e.name);
			const how = options.envName ? "" : `; pass ${envOptions(others)} for another`;
			log(`environment: ${environment.name}${resolved.note ? ` (${resolved.note.toLowerCase()})` : ""}${how}\n`);
		}
		session = openSession(appDir, environment);
		reportRecovery(session.recover());
		log(`synthesizing ${relative(appDir)} …\n`);
		result = await session.refresh();
		if (result.ok) break;
		session.dispose();
		if (result.unsupported) throw new Error(result.output.trim());
		// No environment known yet: the error may list the possible values.
		if (attempt === 0 && resolved.config.source === "default") {
			const guessed = environmentsFromError(appDir, options, result.output);
			if (guessed) {
				resolved = guessed;
				environment = pickEnvironment(resolved, options.envName);
				log("the app asks for an environment\n");
				continue;
			}
		}
		throw new Error(`cdk synth failed:\n${result.output.split(/\r?\n/).slice(-30).join("\n")}`);
	}
	// The app synthesized without any, so the name asked for means nothing to it.
	if (options.envName && resolved.config.source === "default") pickEnvironment(resolved, options.envName);
	const how = result.mode === "cli" ? "CDK CLI" : result.warm ? "direct, warm" : "direct";
	const untraced = untracedMessage(appDir, session.model);
	if (untraced)
		process.stderr.write(`${red(untraced)}
`);
	log(`synthesized in ${(result.durationMs / 1000).toFixed(1)}s (${how})\n\n`);
	return session;
}

/** Ctrl+C or a kill in the middle of a preview: put the file back, then leave with the usual code. */
function takeBackOnSignal(session: Session) {
	for (const [signal, number] of Object.entries({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 })) {
		process.on(signal, () => {
			const outcome = session.dispose();
			if (outcome && !isPutBack(outcome)) console.error(red("cdkLens could not put your source file back: check it."));
			process.exit(128 + number);
		});
	}
}

function reportRecovery(recovered: Recovery[]) {
	for (const { file, restored } of recovered) {
		console.error(
			restored ? `cdkLens was interrupted during an edit and has now put ${file} back.` : notPutBackMessage(file),
		);
	}
}

async function main() {
	const options = parseOptions(process.argv.slice(2));
	if (!options.command || options.command === "help") return console.log(HELP);
	if (options.command === "ui") {
		throw new Error("The dashboard now lives in the cdkLens VS Code extension: run “cdkLens: Open Dashboard” there.");
	}
	const run = COMMANDS[options.command];
	if (!run) throw new Error(`Unknown command "${options.command}". Run cdklens --help.`);

	const session = await synthesize(options);
	takeBackOnSignal(session);
	try {
		await run(session, options);
	} finally {
		session.dispose();
	}
}

main().catch((err) => {
	console.error(red(err instanceof Error ? err.message : String(err)));
	process.exitCode = 1;
});
