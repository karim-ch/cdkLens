// Works out an app's environments from the app itself, with no setup: how it
// picks its stage (stage-selector.ts), and which stage names it knows. Every
// name is a guess from the code, never read from AWS.

import * as fs from "node:fs";
import * as path from "node:path";
import { readImportedSources } from "./app-imports";
import type { Environment } from "./environments";
import { type AwsProfile, awsProfiles } from "./profiles";
import {
	type AppSource,
	describeSelector,
	detectStageSelector,
	readAppSources,
	type StageSelector,
	selectorFromError,
} from "./stage-selector";

export interface InferredEnvironments {
	selector: StageSelector;
	/** Stage names in the order the app lists them. */
	names: string[];
	/** Where the names were found. */
	from: "source" | "cdk.json" | "error" | "profiles";
}

const STAGE_WORDS = new Set([
	"dev",
	"develop",
	"development",
	"sandbox",
	"test",
	"qa",
	"int",
	"integration",
	"staging",
	"stage",
	"stg",
	"uat",
	"ppd",
	"preprod",
	"pre-prod",
	"preprd",
	"demo",
	"prod",
	"prd",
	"production",
	"live",
]);
const DEV_LIKE = new Set(["dev", "develop", "development", "sandbox", "test", "qa", "int", "integration"]);
const PROD_LIKE = new Set(["prod", "prd", "production", "live"]);
/** A declared name that suggests the list is the app's stages. */
const STAGE_NAMED = /env|stage|deploy|tier/i;

export const isStageName = (name: string) => STAGE_WORDS.has(name.toLowerCase());
export const isProdLike = (name: string) => PROD_LIKE.has(name.toLowerCase());

/** The name to show first without asking: the first dev-like one, else the first that isn't prod-like. Never a prod-like name. */
export function safeDefault(names: string[]): string | undefined {
	return names.find((n) => DEV_LIKE.has(n.toLowerCase())) ?? names.find((n) => !isProdLike(n));
}

const STRING = `(?:"[^"\\n]*"|'[^'\\n]*')`;
const LIST = new RegExp(`[\\[({]\\s*(${STRING}(?:\\s*,\\s*${STRING})*)\\s*,?\\s*[\\])}]`, "g");
const UNION = new RegExp(`(?:${STRING}\\s*\\|\\s*)+${STRING}`, "g");
const COMPARISON = /(?:[!=]==?|\bcase)\s*["']([^"'\n]+)["']|["']([^"'\n]+)["']\s*[!=]==?/g;

interface StageList {
	values: string[];
	/** The name it was declared with, e.g. DEPLOYMENT_ENVIRONMENTS. */
	declaredAs?: string;
	index: number;
}

const quoted = (text: string) => [...text.matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)].map((m) => m[1] ?? m[2]);

function declaredBefore(text: string, index: number): string | undefined {
	return text
		.slice(Math.max(0, index - 120), index)
		.match(/([A-Za-z_]\w*)\s*(?::[^=;]+)?=\s*(?:[\w.<>]+\()?\s*\|?\s*$/)?.[1];
}

/** String-literal arrays, tuples, sets, `as const` arrays, Python lists and TS union types in one source. */
export function stringListsIn(text: string): StageList[] {
	const lists: StageList[] = [];
	for (const match of text.matchAll(LIST)) {
		lists.push({ values: quoted(match[1]), declaredAs: declaredBefore(text, match.index), index: match.index });
	}
	for (const match of text.matchAll(UNION)) {
		const declaredAs = text
			.slice(Math.max(0, match.index - 80), match.index)
			.match(/\btype\s+(\w+)\s*=\s*\|?\s*$/)?.[1];
		lists.push({ values: quoted(match[0]), declaredAs, index: match.index });
	}
	return lists.sort((a, b) => a.index - b.index);
}

/** Stage names the code compares against (`env === "dev"`, `case "prod":`), in order. */
export function comparedNamesIn(text: string): string[] {
	const names: string[] = [];
	for (const match of text.matchAll(COMPARISON)) names.push(match[1] ?? match[2]);
	return names.filter(isStageName);
}

const unique = (names: string[]) => [...new Set(names)];
const stageLike = (names: string[]) => names.filter(isStageName).length;

/** One source and whether it is where the app reads its selector. */
export interface StageSource extends AppSource {
	nearSelector?: boolean;
}

/**
 * The stage names in the sources: the best string list with at least two
 * stage words (most of its values must be stage words), else the stage words
 * the code compares against. Lists declared with an env or stage-like name, or
 * in the file that reads the selector, win.
 */
export function stageNamesFromSources(sources: StageSource[]): string[] | undefined {
	const candidates: { names: string[]; score: number }[] = [];
	const compared: string[] = [];
	let comparedNear = false;
	for (const source of sources) {
		for (const list of stringListsIn(source.text)) {
			const names = unique(list.values);
			if (stageLike(names) < 2 || stageLike(names) * 2 < names.length) continue;
			const score = (list.declaredAs && STAGE_NAMED.test(list.declaredAs) ? 2 : 0) + (source.nearSelector ? 1 : 0);
			candidates.push({ names, score });
		}
		const names = comparedNamesIn(source.text);
		compared.push(...names);
		if (names.length > 0 && source.nearSelector) comparedNear = true;
	}
	const comparisons = unique(compared);
	if (comparisons.length >= 2) candidates.push({ names: comparisons, score: comparedNear ? 1 : 0 });
	// A tie goes to the earlier candidate, and lists come before comparisons.
	const best = candidates.reduce<(typeof candidates)[number] | undefined>(
		(top, one) => (!top || one.score > top.score ? one : top),
		undefined,
	);
	return best?.names;
}

/** Stage-like keys of cdk.json's context: `context.environments.dev` or `context.dev`. */
export function stageNamesFromCdkJson(cdkJson: unknown): string[] | undefined {
	const context = (cdkJson as { context?: unknown } | undefined)?.context;
	if (!context || typeof context !== "object") return undefined;
	const nested = Object.values(context).filter((v) => v && typeof v === "object" && !Array.isArray(v));
	const groups = [...nested, context].map((group) => Object.keys(group as object));
	return groups.map((keys) => keys.filter(isStageName)).find((names) => names.length >= 2);
}

const ERROR_LIST = new RegExp(
	"(?:possibles?\\s+values?|valid\\s+(?:values?|environments?|stages?)|allowed\\s+(?:values?|environments?|stages?)|one\\s+of|choices?)" +
		"[^:\\n]{0,40}?(?:\\bare\\b|\\bis\\b|:)\\s*[\\[(]?\\s*((?:[\"'`]?[\\w-]+[\"'`]?\\s*(?:,|\\||/)\\s*)+[\"'`]?[\\w-]+[\"'`]?)",
	"gi",
);

/** Names a failed synth lists, e.g. "Possible values are dev, ppd, prod". */
export function stageNamesFromError(text: string): string[] | undefined {
	for (const match of text.matchAll(ERROR_LIST)) {
		const names = unique(match[1].split(/\s*[,|/]\s*/).map((n) => n.replace(/^["'`]|["'`]$/g, "")));
		if (stageLike(names) >= 2) return names;
	}
	return undefined;
}

/** AWS profile names that are stage words, in the order the config lists them. */
export function stageNamesFromProfiles(profiles: AwsProfile[]): string[] | undefined {
	const names = unique(profiles.map((p) => p.name).filter(isStageName));
	return names.length >= 2 ? names : undefined;
}

export interface InferOptions {
	/** Output of a failed synth, which may list the possible values. */
	errorText?: string;
	/** Default: the AWS profiles on this machine. */
	profiles?: AwsProfile[];
}

/** The stage names an app knows, with where they were found, best source first. */
export function stageNamesFor(
	appDir: string,
	selector: StageSelector | undefined,
	options: InferOptions = {},
	appSources: AppSource[] = [...readAppSources(appDir), ...readImportedSources(appDir)],
): Pick<InferredEnvironments, "names" | "from"> | undefined {
	const sources: StageSource[] = appSources.map((s) => ({
		...s,
		nearSelector: Boolean(selector) && sameSelector(detectStageSelector([s.text]), selector),
	}));
	const found = (names: string[] | undefined, from: InferredEnvironments["from"]) => names && { names, from };
	return (
		found(stageNamesFromSources(sources), "source") ??
		found(stageNamesFromCdkJson(readJson(path.join(appDir, "cdk.json"))), "cdk.json") ??
		found(options.errorText ? stageNamesFromError(options.errorText) : undefined, "error") ??
		found(stageNamesFromProfiles(options.profiles ?? awsProfiles()), "profiles")
	);
}

/** How the app picks its stage and which stages it has, or undefined when either is unknown. */
export function inferEnvironments(appDir: string, options: InferOptions = {}): InferredEnvironments | undefined {
	const own = readAppSources(appDir);
	// The app's own code first, so the packages it imports never change what it already says.
	const found = inferFrom(appDir, own, options);
	if (found) return found;
	const imported = readImportedSources(appDir);
	const wider = imported.length > 0 ? inferFrom(appDir, [...own, ...imported], options) : undefined;
	return wider ?? inferFromError(options.errorText);
}

function inferFrom(appDir: string, sources: AppSource[], options: InferOptions): InferredEnvironments | undefined {
	const selector = detectStageSelector(sources.map((s) => s.text));
	if (!selector) return undefined;
	const names = stageNamesFor(appDir, selector, options, sources);
	return names && { selector, ...names };
}

/** The code shows no selector, but a failed synth may name both it and the stages. */
function inferFromError(text: string | undefined): InferredEnvironments | undefined {
	const names = text ? stageNamesFromError(text) : undefined;
	const selector = names && selectorFromError(text as string);
	return names && selector && { selector, names, from: "error" };
}

function sameSelector(a: StageSelector | undefined, b: StageSelector | undefined): boolean {
	return Boolean(a && b && describeSelector(a) === describeSelector(b));
}

function readJson(file: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * One environment per name. Each only sets the selector. The profile with
 * exactly the environment's name, when there is one, reads AWS for stacks that
 * don't pin an account; it is not passed to synth.
 */
export function inferredEnvironments(
	selector: StageSelector,
	names: string[],
	fallback: Omit<Environment, "name">,
	profiles: AwsProfile[],
): Environment[] {
	return unique(names).map((name) => {
		const profile = profiles.find((p) => p.name === name)?.name;
		const picks =
			selector.kind === "context"
				? { env: fallback.env, args: [...fallback.args, "-c", `${selector.key}=${name}`] }
				: { env: { ...fallback.env, [selector.name]: name }, args: fallback.args };
		return {
			name,
			...picks,
			profile: fallback.profile ?? profile,
			region: fallback.region,
			liveOnlyProfile: fallback.profile ? undefined : profile ? true : undefined,
		};
	});
}
