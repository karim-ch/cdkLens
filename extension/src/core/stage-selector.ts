// Guesses how an app picks its stage (a context key or an environment
// variable). A guess to check, not a fact.

import * as fs from "node:fs";
import * as path from "node:path";
import { readImportedSources } from "./app-imports";
import type { EnvironmentSettings } from "./environments";
import type { AwsProfile } from "./profiles";

export type StageSelector = { kind: "context"; key: string } | { kind: "env"; name: string };

/** Context keys that usually hold a stage, most likely first. */
const CONTEXT_KEYS = [
	"stage",
	"env",
	"environment",
	"stageName",
	"deployEnv",
	"envName",
	"target",
	"deployStage",
	"targetEnv",
	"targetEnvironment",
];

const ENV_VAR = /(^|_)(STAGE|ENV|ENVIRONMENT)(_|$)/;
const SKIPPED_FOLDERS = new Set(["node_modules", "cdk.out", "dist", "venv", "__pycache__", "site-packages"]);
const MAX_FILES = 300;
const MAX_FILE_BYTES = 200_000;

/**
 * Reads a stage selector out of source text: a literal context key first, else
 * an env var. A context key wins when an app reads both (`tryGetContext(k) ?? process.env.X`):
 * it is passed as an argument, so nothing in the user's shell can override it.
 * A key held in a constant (`const key = "env"; tryGetContext(key)`) is followed.
 */
export function detectStageSelector(sources: string[]): StageSelector | undefined {
	const keys = new Set<string>();
	const vars = new Set<string>();
	const constants = sources.map(constantsIn);
	const resolve = (index: number, name: string) =>
		constants[index].get(name) ?? constants.find((c) => c.has(name))?.get(name);
	for (const [index, source] of sources.entries()) {
		for (const match of source.matchAll(/tryGetContext\(\s*["'`]([\w.-]+)["'`]\s*\)/g)) keys.add(match[1]);
		for (const match of source.matchAll(/process\.env(?:\.|\[\s*["'`])([A-Za-z_][A-Za-z0-9_]*)/g)) vars.add(match[1]);
		// Python: node.try_get_context("stage"), os.environ["STAGE"], os.environ.get("STAGE"), os.getenv("STAGE").
		for (const match of source.matchAll(/try_get_context\(\s*["']([\w.-]+)["']\s*\)/g)) keys.add(match[1]);
		for (const match of source.matchAll(/os\.(?:environ(?:\.get\(|\[)|getenv\()\s*["']([A-Za-z_]\w*)["']/g)) {
			vars.add(match[1]);
		}
		// The same calls with a constant instead of a literal.
		for (const match of source.matchAll(/(?:tryGetContext|try_get_context)\(\s*([A-Za-z_]\w*)\s*\)/g)) {
			const key = resolve(index, match[1]);
			if (key) keys.add(key);
		}
		for (const match of source.matchAll(
			/(?:process\.env\[|os\.environ(?:\.get\(|\[)|os\.getenv\()\s*([A-Za-z_]\w*)\s*[\])]/g,
		)) {
			const name = resolve(index, match[1]);
			if (name) vars.add(name);
		}
	}
	// Keep the key as the app spells it; match it without regard to case.
	const spelled = new Map([...keys].map((k) => [k.toLowerCase(), k]));
	const known = CONTEXT_KEYS.find((k) => spelled.has(k.toLowerCase()));
	if (known) return { kind: "context", key: spelled.get(known.toLowerCase()) as string };
	// NODE_ENV says production or development, not which stage of the app.
	const name = [...vars].find((v) => ENV_VAR.test(v) && v !== "NODE_ENV");
	return name ? { kind: "env", name } : undefined;
}

/** Name -> string for `x = "literal"` assignments (const, let, Python and class fields alike). */
function constantsIn(source: string): Map<string, string> {
	const constants = new Map<string, string>();
	for (const match of source.matchAll(/\b([A-Za-z_]\w*)\s*(?::\s*string\s*)?=\s*["'`]([\w.-]+)["'`]/g)) {
		if (!constants.has(match[1])) constants.set(match[1], match[2]);
	}
	return constants;
}

/** What the selector is, in words. */
export function describeSelector(selector: StageSelector): string {
	return selector.kind === "context" ? `context key ${selector.key}` : selector.name;
}

/**
 * The context key or environment variable a synth error asks for, e.g.
 * "the context variable 'env' or an environment variable 'STAGE'". Context first.
 */
export function selectorFromError(text: string): StageSelector | undefined {
	const key =
		text.match(/context\s+(?:variable|key|value|parameter)s?\s*:?\s*["'`]([\w.-]+)["'`]/i)?.[1] ??
		text.match(/context\s+(?:variable|key|value|parameter)s?\s*:\s*([\w.-]+)/i)?.[1] ??
		text.match(/(?:-c|--context)\s+([\w.-]+)=/)?.[1] ??
		text.match(/(?:tryGetContext|try_get_context)\(\s*["']([\w.-]+)["']/)?.[1];
	if (key) return { kind: "context", key };
	const name =
		text.match(/environment\s+variables?\s*:?\s*["'`]([A-Za-z_]\w*)["'`]/i)?.[1] ??
		text.match(/environment\s+variables?\s*:?\s*([A-Z][A-Z0-9_]+)\b/)?.[1] ??
		text.match(/process\.env\.([A-Za-z_]\w*)/)?.[1] ??
		text.match(/os\.environ\[\s*["'](\w+)["']/)?.[1];
	return name ? { kind: "env", name } : undefined;
}

/**
 * Detects the selector from the .ts, .js and .py files of an app, skipping dependencies and build output,
 * and only then from the workspace packages it imports.
 */
export function scanStageSelector(appDir: string): StageSelector | undefined {
	const detect = (sources: AppSource[]) => detectStageSelector(sources.map((s) => s.text));
	return detect(readAppSources(appDir)) ?? detect(readImportedSources(appDir));
}

export interface AppSource {
	file: string;
	text: string;
}

/** The .ts, .js and .py files of an app (tests and declarations left out), up to a sane limit. */
export function readAppSources(appDir: string): AppSource[] {
	const sources: AppSource[] = [];
	const visit = (dir: string) => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (sources.length >= MAX_FILES) return;
			const file = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!SKIPPED_FOLDERS.has(entry.name) && !entry.name.startsWith(".")) visit(file);
			} else if (/\.(ts|js|mjs|cjs|py)$/.test(entry.name) && !/\.(d|test|spec)\.ts$/.test(entry.name)) {
				if (fs.statSync(file).size <= MAX_FILE_BYTES) sources.push({ file, text: fs.readFileSync(file, "utf8") });
			}
		}
	};
	visit(appDir);
	return sources;
}

/** One environment per profile, named after it, each selecting its stage the guessed way. */
export function environmentsFor(profiles: AwsProfile[], selector: StageSelector | undefined): EnvironmentSettings {
	const settings: EnvironmentSettings = {};
	for (const { name, region } of profiles) {
		settings[name] = { profile: name, ...(region && { region }), ...selection(selector, name) };
	}
	return settings;
}

function selection(selector: StageSelector | undefined, stage: string) {
	if (selector?.kind === "context") return { args: ["-c", `${selector.key}=${stage}`] };
	if (selector?.kind === "env") return { env: { [selector.name]: stage } };
	return {};
}
