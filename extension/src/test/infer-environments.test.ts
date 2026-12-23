// Environments worked out from the app with no setup: the selector, the stage
// names, precedence, the safe default and the CLI's --env. Nothing calls AWS.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { loadConfig, synthEnv } from "../core/environments";
import {
	comparedNamesIn,
	inferEnvironments,
	inferredEnvironments,
	isProdLike,
	safeDefault,
	stageNamesFromCdkJson,
	stageNamesFromError,
	stageNamesFromProfiles,
	stageNamesFromSources,
	stringListsIn,
} from "../core/infer-environments";
import { accountProfilesFor } from "../core/profiles";
import { detectStageSelector, selectorFromError } from "../core/stage-selector";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-infer-"));
const write = (name: string, text: string) => {
	const file = path.join(dir, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
	return file;
};
const names = (...texts: string[]) => stageNamesFromSources(texts.map((text) => ({ file: "x", text })));

describe("detectStageSelector, keys in constants", () => {
	it("follows a constant that holds the context key", () => {
		const source = 'const environmentKey = "env";\nscope.node.tryGetContext(environmentKey);';
		assert.deepEqual(detectStageSelector([source]), { kind: "context", key: "env" });
	});

	it("follows a constant declared in another file, and in Python", () => {
		assert.deepEqual(detectStageSelector(['export const KEY: string = "stage";', "node.tryGetContext(KEY)"]), {
			kind: "context",
			key: "stage",
		});
		assert.deepEqual(detectStageSelector(['ENV_KEY = "deployEnv"\nnode.try_get_context(ENV_KEY)']), {
			kind: "context",
			key: "deployEnv",
		});
	});

	it("follows a constant that holds the variable name", () => {
		assert.deepEqual(detectStageSelector(['const V = "APP_STAGE"; process.env[V];']), {
			kind: "env",
			name: "APP_STAGE",
		});
	});

	it("takes the context key when the app reads `tryGetContext(k) ?? process.env.X`", () => {
		const source = "const e = node.tryGetContext(key) ?? process.env.CDK_DEPLOYMENT_ENVIRONMENT; const key = 'env';";
		assert.deepEqual(detectStageSelector([source]), { kind: "context", key: "env" });
	});

	it("does not follow a name it can't resolve", () => {
		assert.equal(detectStageSelector(["node.tryGetContext(someKey)"]), undefined);
	});
});

describe("selectorFromError", () => {
	it("reads the context key and the variable out of the message, context first", () => {
		const text =
			"must be defined through the context variable 'env' or with an environment variable 'CDK_DEPLOYMENT_ENVIRONMENT'.";
		assert.deepEqual(selectorFromError(text), { kind: "context", key: "env" });
		assert.deepEqual(selectorFromError("Set the environment variable 'CDK_DEPLOYMENT_ENVIRONMENT'"), {
			kind: "env",
			name: "CDK_DEPLOYMENT_ENVIRONMENT",
		});
		assert.deepEqual(selectorFromError("TypeError at process.env.DEPLOY_STAGE.toLowerCase"), {
			kind: "env",
			name: "DEPLOY_STAGE",
		});
		assert.deepEqual(selectorFromError("Missing context value: stage"), { kind: "context", key: "stage" });
		assert.equal(selectorFromError("Cannot read properties of undefined"), undefined);
	});
});

describe("stage names in source", () => {
	it("reads an `as const` array and keeps the order", () => {
		assert.deepEqual(names('export const ENVS = ["dev", "ppd", "prod"] as const;'), ["dev", "ppd", "prod"]);
	});

	it("reads a union type, across lines and with a leading bar", () => {
		assert.deepEqual(names('type Stage = "dev" | "staging" | "prod";'), ["dev", "staging", "prod"]);
		assert.deepEqual(names('type Stage =\n\t| "qa"\n\t| "uat"\n\t| "prod";'), ["qa", "uat", "prod"]);
	});

	it("reads tuples, Python lists and Python tuples", () => {
		assert.deepEqual(names("STAGES = ['dev', 'prod']"), ["dev", "prod"]);
		assert.deepEqual(names('STAGES = ("development", "production")'), ["development", "production"]);
		assert.deepEqual(names('const e: readonly ["test", "live"] = ["test", "live"];'), ["test", "live"]);
	});

	it("falls back to the stages the code compares against", () => {
		const source = 'if (env === "dev") a(); else if (env == "uat") b();\nswitch (x) { case "prod": c(); }';
		assert.deepEqual(names(source), ["dev", "uat", "prod"]);
		assert.deepEqual(comparedNamesIn('if env == "dev":\n  pass\nelif "prod" == env:\n  pass'), ["dev", "prod"]);
		assert.deepEqual(comparedNamesIn('type === "bucket"'), []);
	});

	it("prefers a list named like an environment, or next to the selector, over another one", () => {
		const other = 'const tools = ["dev", "test", "demo"];';
		const named = 'const STAGES = ["dev", "ppd", "prod"];';
		assert.deepEqual(names(other, named), ["dev", "ppd", "prod"]);
		const near = stageNamesFromSources([
			{ file: "a", text: 'const a = ["dev", "test"];' },
			{ file: "b", text: 'const b = ["dev", "prod"];', nearSelector: true },
		]);
		assert.deepEqual(near, ["dev", "prod"]);
	});

	it("prefers a list over the comparisons when they tie", () => {
		assert.deepEqual(names('const a = ["dev", "prod"]; x === "uat"; x === "qa";'), ["dev", "prod"]);
	});

	it("ignores lists that aren't stages", () => {
		assert.equal(names('const levels = ["debug", "info", "warn", "error"];'), undefined);
		assert.equal(names('const regions = ["eu-west-1", "us-east-1", "ap-south-1"];'), undefined);
		assert.equal(names('const dirs = ["test", "src", "lib", "docs"];'), undefined);
		assert.equal(names('const one = ["prod"]; const x = o["dev"]["prod"];'), undefined);
		assert.equal(names('if (kind === "queue") a(); if (kind === "topic") b();'), undefined);
	});

	it("finds string lists with their declared name", () => {
		const [list] = stringListsIn('export const DEPLOYMENT_ENVIRONMENTS = ["dev", "prod"] as const;');
		assert.equal(list.declaredAs, "DEPLOYMENT_ENVIRONMENTS");
		assert.deepEqual(list.values, ["dev", "prod"]);
	});
});

describe("stage names from elsewhere", () => {
	it("reads stage keys of cdk.json context, nested or at the top", () => {
		assert.deepEqual(stageNamesFromCdkJson({ context: { environments: { dev: {}, prod: {} } } }), ["dev", "prod"]);
		assert.deepEqual(stageNamesFromCdkJson({ context: { dev: { a: 1 }, staging: {}, "@aws-cdk/x": true } }), [
			"dev",
			"staging",
		]);
		assert.equal(stageNamesFromCdkJson({ context: { "@aws-cdk/x": true, vpcId: "v" } }), undefined);
		assert.equal(stageNamesFromCdkJson({ context: { dev: {} } }), undefined);
		assert.equal(stageNamesFromCdkJson({}), undefined);
	});

	it("reads the values a failed synth lists", () => {
		assert.deepEqual(stageNamesFromError("Error: No env. Possible values are dev, ppd, prod"), ["dev", "ppd", "prod"]);
		assert.deepEqual(stageNamesFromError("Possibles values are dev,ppd,prod"), ["dev", "ppd", "prod"]);
		assert.deepEqual(stageNamesFromError("stage must be one of: 'qa' | 'prod'"), ["qa", "prod"]);
		assert.equal(stageNamesFromError("Possible values are info, warn, error"), undefined);
		assert.equal(stageNamesFromError("nothing to see"), undefined);
	});

	it("takes AWS profiles that are stage words, last", () => {
		const profiles = [{ name: "default" }, { name: "dev" }, { name: "shared" }, { name: "Prod" }];
		assert.deepEqual(stageNamesFromProfiles(profiles), ["dev", "Prod"]);
		assert.equal(stageNamesFromProfiles([{ name: "dev" }, { name: "legacy" }]), undefined);
	});
});

describe("inferEnvironments", () => {
	const app = (name: string, files: Record<string, string>, cdkJson?: unknown) => {
		for (const [file, text] of Object.entries(files)) write(`${name}/${file}`, text);
		write(`${name}/cdk.json`, JSON.stringify(cdkJson ?? { app: "npx tsx bin/app.ts" }));
		return path.join(dir, name);
	};
	const config = `export const ENVS = ["dev", "ppd", "prod"] as const;
const environmentKey = "env";
export const pick = (scope) => scope.node.tryGetContext(environmentKey) ?? process.env.CDK_DEPLOYMENT_ENVIRONMENT;`;

	it("finds the selector and the names of a TypeScript app", () => {
		const found = inferEnvironments(app("ts-app", { "config/config.ts": config }), { profiles: [] });
		assert.deepEqual(found, {
			selector: { kind: "context", key: "env" },
			names: ["dev", "ppd", "prod"],
			from: "source",
		});
	});

	it("finds a Python app", () => {
		const found = inferEnvironments(
			app("py-app", { "app.py": 'STAGES = ["dev", "prod"]\nstage = app.node.try_get_context("stage")\n' }),
			{ profiles: [] },
		);
		assert.deepEqual(found?.selector, { kind: "context", key: "stage" });
		assert.deepEqual(found?.names, ["dev", "prod"]);
	});

	it("falls back to cdk.json, then the error text, then AWS profiles", () => {
		const selectorOnly = { "bin/app.ts": 'app.node.tryGetContext("stage");' };
		const fromJson = inferEnvironments(app("json-app", selectorOnly, { context: { dev: {}, prod: {} } }), {
			profiles: [],
		});
		assert.equal(fromJson?.from, "cdk.json");
		const bare = app("error-app", selectorOnly);
		assert.equal(inferEnvironments(bare, { profiles: [] }), undefined);
		const fromError = inferEnvironments(bare, { profiles: [], errorText: "Possible values are dev, prod" });
		assert.deepEqual([fromError?.from, fromError?.names], ["error", ["dev", "prod"]]);
		const fromProfiles = inferEnvironments(bare, { profiles: [{ name: "dev" }, { name: "stg" }] });
		assert.deepEqual([fromProfiles?.from, fromProfiles?.names], ["profiles", ["dev", "stg"]]);
	});

	it("has nothing to say without a selector, or without names", () => {
		assert.equal(
			inferEnvironments(app("no-selector", { "bin/app.ts": 'const a = ["dev", "prod"];' }), { profiles: [] }),
			undefined,
		);
		assert.equal(
			inferEnvironments(app("no-names", { "bin/app.ts": "node.tryGetContext('env')" }), { profiles: [] }),
			undefined,
		);
	});

	it("leaves out tests and dependencies", () => {
		const root = app("skip", {
			"bin/app.ts": 'node.tryGetContext("env");',
			"bin/app.test.ts": 'const a = ["dev", "prod"];',
			"node_modules/x/index.js": 'const a = ["dev", "prod"];',
		});
		assert.equal(inferEnvironments(root, { profiles: [] }), undefined);
	});
});

describe("inferredEnvironments", () => {
	const fallback = { env: { CI: "1" }, args: ["-c", "x=1"] };

	it("sets only the selector: a context argument or a variable", () => {
		const [dev] = inferredEnvironments({ kind: "context", key: "env" }, ["dev"], fallback, []);
		assert.deepEqual(dev, {
			name: "dev",
			env: { CI: "1" },
			args: ["-c", "x=1", "-c", "env=dev"],
			profile: undefined,
			region: undefined,
			liveOnlyProfile: undefined,
		});
		const [prod] = inferredEnvironments({ kind: "env", name: "STAGE" }, ["prod", "prod"], fallback, []);
		assert.deepEqual(prod.env, { CI: "1", STAGE: "prod" });
		assert.deepEqual(prod.args, ["-c", "x=1"]);
	});

	it("uses a profile with exactly the environment's name, for reading AWS only", () => {
		const profiles = [{ name: "dev", account: "111111111111" }, { name: "dev-admin" }];
		const [dev, ppd] = inferredEnvironments({ kind: "context", key: "env" }, ["dev", "ppd"], fallback, profiles);
		assert.equal(dev.profile, "dev");
		assert.equal(ppd.profile, undefined);
		assert.equal(synthEnv(dev).AWS_PROFILE, undefined);
	});

	it("keeps the configured profile for every environment, passed to synth as before", () => {
		const [dev] = inferredEnvironments({ kind: "env", name: "S" }, ["dev"], { ...fallback, profile: "mine" }, [
			{ name: "dev" },
		]);
		assert.equal(dev.profile, "mine");
		assert.equal(synthEnv(dev).AWS_PROFILE, "mine");
	});

	it("leaves stacks that pin an account on the per-account map", () => {
		const profiles = [
			{ name: "dev", account: "111111111111" },
			{ name: "dev-admin", account: "111111111111" },
			{ name: "prod", account: "222222222222" },
		];
		const [dev] = inferredEnvironments({ kind: "context", key: "env" }, ["dev"], fallback, profiles);
		// The dev profile does not claim its account: two profiles point there, so the map leaves it out.
		assert.deepEqual(accountProfilesFor(dev, {}, profiles), { "222222222222": "prod" });
		assert.equal(accountProfilesFor({ profile: "dev" }, {}, profiles)["111111111111"], "dev");
	});
});

describe("precedence", () => {
	const fallback = { env: {}, args: [] };
	const detected = inferredEnvironments({ kind: "context", key: "env" }, ["dev", "prod"], fallback, []);

	it("is file, then setting, then detected, then one default", () => {
		const file = write("prec/cdklens.config.json", JSON.stringify({ environments: { fromFile: {} } }));
		const settings = { fromSetting: {} };
		const sourceOf = (f: string | undefined, s = {}, d = detected) => loadConfig(f, fallback, s, d);
		assert.equal(sourceOf(file, settings).source, "file");
		assert.deepEqual(
			sourceOf(file, settings).environments.map((e) => e.name),
			["fromFile"],
		);
		assert.equal(sourceOf(undefined, settings).source, "settings");
		assert.deepEqual(
			sourceOf(undefined, settings).environments.map((e) => e.name),
			["fromSetting"],
		);
		assert.equal(sourceOf(undefined).source, "detected");
		assert.deepEqual(
			sourceOf(undefined).environments.map((e) => e.name),
			["dev", "prod"],
		);
		assert.equal(sourceOf(undefined, {}, []).source, "default");
		assert.deepEqual(
			sourceOf(undefined, {}, []).environments.map((e) => e.name),
			["default"],
		);
	});
});

describe("safeDefault", () => {
	it("starts on the first dev-like name", () => {
		assert.equal(safeDefault(["prod", "ppd", "dev"]), "dev");
		assert.equal(safeDefault(["prod", "sandbox", "qa"]), "sandbox");
	});

	it("never starts on a prod-like name", () => {
		assert.equal(safeDefault(["prod", "staging"]), "staging");
		assert.equal(safeDefault(["production", "prd", "live"]), undefined);
		for (const name of ["prod", "PRD", "Production", "live"]) assert.ok(isProdLike(name));
		assert.ok(!isProdLike("ppd") && !isProdLike("preprod"));
	});
});

describe("cdklens --env", () => {
	const app = path.join(dir, "cli-app");
	write("cli-app/cdk.json", JSON.stringify({ app: "node bin/app.js" }));
	write(
		"cli-app/bin/app.ts",
		'const STAGES = ["dev", "ppd", "prod"] as const;\nconst stage = new App().node.tryGetContext("stage");\n',
	);
	const run = (...args: string[]) =>
		spawnSync(process.execPath, [path.join(__dirname, "..", "cli.js"), ...args, "--app", app], {
			encoding: "utf8",
			env: {
				...process.env,
				AWS_CONFIG_FILE: path.join(dir, "no-config"),
				AWS_SHARED_CREDENTIALS_FILE: path.join(dir, "no-creds"),
			},
		});

	it("lists the valid names for an unknown one", () => {
		for (const command of ["summary", "trace", "reach", "impact"]) {
			const result = run(command, "--env", "qa");
			assert.equal(result.status, 1, command);
			assert.match(result.stderr, /No environment named "qa"\. Valid: dev, ppd, prod/, command);
		}
	});

	it("keeps --env KEY=VALUE as an environment variable for synth", () => {
		// Synth fails (no app), but the name check is skipped: the error is about synth, not an environment.
		const result = run("summary", "--env", "STAGE=dev");
		assert.doesNotMatch(result.stderr, /No environment named/);
	});
});
