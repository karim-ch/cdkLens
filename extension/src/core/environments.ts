// Named environments for one CDK app: how to synthesize it for dev, staging or
// prod, and which AWS profile can see what is deployed there. Read from a
// cdklens.config.json next to cdk.json (or in any folder above it), or from the
// cdkLens.environments setting when there is no file:
//
//   {
//     "environments": {
//       "dev":  { "env": { "DEPLOY_ENV": "dev" },  "profile": "dev" },
//       "prod": { "args": ["-c", "env=prod"],     "profile": "prod", "region": "eu-west-1" }
//     },
//     "accounts": { "123456789012": "prod" }
//   }

import * as fs from "node:fs";
import * as path from "node:path";

export interface Environment {
	name: string;
	/** Environment variables for synth. */
	env: Record<string, string>;
	/** Extra synth arguments, e.g. ["-c", "env=prod"]. */
	args: string[];
	/** AWS profile for the read-only live view. */
	profile?: string;
	/** Region for stacks that don't pin one. */
	region?: string;
	/** The profile only reads AWS (for stacks with no account of their own); synth doesn't get it. */
	liveOnlyProfile?: boolean;
}

export const CONFIG_FILE = "cdklens.config.json";

/** The shape of "environments", in the config file and in the cdkLens.environments setting. */
export type EnvironmentSettings = Record<string, Partial<Omit<Environment, "name">>>;

interface ConfigFile {
	environments?: EnvironmentSettings;
	/** Account id -> AWS profile to read that account's stacks with. */
	accounts?: Record<string, unknown>;
}

/** Where the list came from. "detected" means worked out from the app itself, with no setup. */
export type EnvironmentSource = "file" | "settings" | "detected" | "default";

export interface EnvironmentConfig {
	environments: Environment[];
	accounts: Record<string, string>;
	source: EnvironmentSource;
}

/** The config file that applies to this app: next to cdk.json, or the nearest one above it. */
export function findConfig(appDir: string): string | undefined {
	for (let dir = path.resolve(appDir); ; dir = path.dirname(dir)) {
		const candidate = path.join(dir, CONFIG_FILE);
		if (fs.existsSync(candidate)) return candidate;
		if (path.dirname(dir) === dir || fs.existsSync(path.join(dir, ".git"))) return undefined;
	}
}

/**
 * The environments and account mappings. The config file wins, then the
 * settings, then the environments detected from the app, then a single
 * environment built from whatever was passed in.
 */
export function loadConfig(
	configFile: string | undefined,
	fallback: Omit<Environment, "name">,
	fromSettings: EnvironmentSettings = {},
	detected: Environment[] = [],
): EnvironmentConfig {
	if (!configFile) {
		if (Object.keys(fromSettings).length > 0)
			return { environments: build(fromSettings, fallback), accounts: {}, source: "settings" };
		if (detected.length > 0) return { environments: detected, accounts: {}, source: "detected" };
		return { environments: [{ name: "default", ...fallback }], accounts: {}, source: "default" };
	}
	const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as ConfigFile;
	if (Object.keys(config.environments ?? {}).length === 0) throw new Error(`${configFile} has no "environments".`);
	return {
		environments: build(config.environments ?? {}, fallback),
		accounts: stringValues(config.accounts),
		source: "file",
	};
}

function build(settings: EnvironmentSettings, fallback: Omit<Environment, "name">): Environment[] {
	return Object.entries(settings).map(([name, one]) => ({
		name,
		env: { ...fallback.env, ...one.env },
		args: one.args ?? fallback.args,
		profile: one.profile ?? fallback.profile,
		region: one.region ?? fallback.region,
	}));
}

function stringValues(map: Record<string, unknown> = {}): Record<string, string> {
	const entries = Object.entries(map).filter((entry): entry is [string, string] => typeof entry[1] === "string");
	return Object.fromEntries(entries);
}

/**
 * The variables synth runs with: the environment's own, plus its profile and
 * region the way `cdk synth --profile` would set them. Values set explicitly
 * in `env` are never overridden.
 */
export function synthEnv(environment: Environment): Record<string, string> {
	const aws: Record<string, string> = {};
	if (environment.profile && !environment.liveOnlyProfile) aws.AWS_PROFILE = environment.profile;
	if (environment.region) {
		aws.AWS_REGION = environment.region;
		aws.CDK_DEFAULT_REGION = environment.region;
	}
	return { ...aws, ...environment.env };
}

const WANTED = /\b(env(ironment)?|stage|context|target)\b/i;
const MISSING = /\b(missing|not (set|defined|found|provided|specified)|undefined|required|unknown|invalid|no)\b/i;

/** True when a synth error reads like the app wants an environment, stage or context value. */
export function looksLikeMissingEnvironment(message: string): boolean {
	return WANTED.test(message) && MISSING.test(message);
}
