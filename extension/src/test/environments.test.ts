// AWS profiles, the account -> profile map, environment config, and the stage
// selector guess. Nothing here calls AWS; the AWS client is stubbed.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { AwsLive, explainAwsError } from "../core/aws";
import { loadConfig, looksLikeMissingEnvironment, synthEnv } from "../core/environments";
import type { AssemblyModel, StackInfo } from "../core/model";
import { accountProfilesFor, awsProfiles } from "../core/profiles";
import { detectStageSelector, environmentsFor, scanStageSelector } from "../core/stage-selector";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-profiles-"));
const write = (name: string, text: string) => {
	const file = path.join(dir, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
	return file;
};

const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

const config = write(
	"config",
	[
		"[default]",
		"region = eu-west-1",
		"[profile dev]",
		"sso_session = corp",
		"sso_account_id = 111111111111",
		"sso_role_name = Admin",
		"region = eu-west-1",
		"[profile prod]",
		"# a comment",
		"sso_account_id = 222222222222",
		"[profile deployer]",
		"role_arn = arn:aws:iam::333333333333:role/Deploy",
		"source_profile = dev",
		"[profile keys]",
		`aws_secret_access_key = ${SECRET}`,
		"aws_session_token = tokentokentoken",
		"[sso-session corp]",
		"sso_start_url = https://example.awsapps.com/start",
		"sso_region = eu-west-1",
		"[services local]",
		"s3 =",
		"  endpoint_url = http://localhost:4566",
		"",
	].join("\r\n"),
);
const credentials = write(
	"credentials",
	[
		"[legacy]",
		"aws_access_key_id = AKIAEXAMPLE",
		`aws_secret_access_key = ${SECRET}`,
		"[dev]",
		"aws_access_key_id = AKIAOTHER",
		"",
	].join("\n"),
);

describe("awsProfiles", () => {
	const profiles = awsProfiles(config, credentials);

	it("reads profiles from the config and credentials files, and skips sso-session and services", () => {
		assert.deepEqual(
			profiles.map((p) => p.name),
			["default", "dev", "prod", "deployer", "keys", "legacy"],
		);
	});

	it("finds the account from sso_account_id or role_arn, and the region", () => {
		const byName = new Map(profiles.map((p) => [p.name, p]));
		assert.equal(byName.get("dev")?.account, "111111111111");
		assert.equal(byName.get("dev")?.region, "eu-west-1");
		assert.equal(byName.get("prod")?.account, "222222222222");
		assert.equal(byName.get("deployer")?.account, "333333333333");
		assert.equal(byName.get("default")?.account, undefined);
		assert.equal(byName.get("legacy")?.account, undefined);
	});

	it("never returns secret values", () => {
		const text = JSON.stringify(profiles);
		for (const secret of [SECRET, "AKIAEXAMPLE", "AKIAOTHER", "tokentokentoken"]) assert.ok(!text.includes(secret));
		for (const profile of profiles) assert.deepEqual(Object.keys(profile).sort(), ["account", "name", "region"]);
	});

	it("is empty when the files don't exist", () => {
		assert.deepEqual(awsProfiles(path.join(dir, "nope"), path.join(dir, "nada")), []);
	});

	it("follows AWS_CONFIG_FILE and AWS_SHARED_CREDENTIALS_FILE", () => {
		const saved = [process.env.AWS_CONFIG_FILE, process.env.AWS_SHARED_CREDENTIALS_FILE];
		process.env.AWS_CONFIG_FILE = config;
		process.env.AWS_SHARED_CREDENTIALS_FILE = credentials;
		try {
			assert.equal(awsProfiles().length, 6);
		} finally {
			for (const [i, key] of ["AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE"].entries()) {
				if (saved[i] === undefined) delete process.env[key];
				else process.env[key] = saved[i];
			}
		}
	});
});

describe("accountProfilesFor", () => {
	const profiles = [
		{ name: "dev", account: "111111111111" },
		{ name: "dev-admin", account: "111111111111" },
		{ name: "prod", account: "222222222222" },
		{ name: "none" },
	];

	it("maps accounts that exactly one profile points to", () => {
		assert.deepEqual(accountProfilesFor({}, {}, profiles), { "222222222222": "prod" });
	});

	it("lets the config's accounts win over the automatic map", () => {
		const map = accountProfilesFor({}, { "222222222222": "other", "999999999999": "x" }, profiles);
		assert.deepEqual(map, { "222222222222": "other", "999999999999": "x" });
	});

	it("lets the environment's own profile win for its own account", () => {
		const map = accountProfilesFor({ profile: "dev-admin" }, { "111111111111": "dev" }, profiles);
		assert.equal(map["111111111111"], "dev-admin");
		assert.equal(map["222222222222"], "prod");
	});
});

describe("per-account credentials", () => {
	const stack = (path: string, account: string): StackInfo => ({
		path,
		artifactId: path,
		displayName: path,
		templateFile: "",
		stackName: path.slice(1),
		account,
		region: "eu-west-1",
		nested: [],
		dependencies: [],
	});
	const model = {
		stacks: new Map([
			["/Prod", stack("/Prod", "222222222222")],
			["/Mapped", stack("/Mapped", "111111111111")],
			["/Stranger", stack("/Stranger", "444444444444")],
		]),
	} as unknown as AssemblyModel;

	it("reads each stack with the profile of its account and explains the ones it can't", async () => {
		const asked: string[] = [];
		const aws = new AwsLive({ profile: "dev", accountProfiles: { "222222222222": "prod", "111111111111": "wrong" } });
		Object.assign(aws, {
			identity: async (profile?: string) => ({
				account: profile === "prod" ? "222222222222" : "555555555555",
				arn: "",
			}),
			listDeployedStacks: async (_region: string, account?: string) => {
				asked.push(String(aws.profileFor(account)));
				return new Map([["Prod", { StackName: "Prod", StackStatus: "CREATE_COMPLETE" }]]);
			},
		});
		const byPath = new Map((await aws.summaries(model)).map((s) => [s.stackPath, s]));
		aws.dispose();

		assert.equal(byPath.get("/Prod")?.status, "deployed");
		assert.ok(asked.includes("prod"));
		assert.equal(
			byPath.get("/Mapped")?.error,
			"targets account 111111111111; profile wrong is for account 555555555555",
		);
		assert.equal(
			byPath.get("/Stranger")?.error,
			'targets account 444444444444; no AWS profile for it. Add one to ~/.aws/config, or map it under "accounts" in cdklens.config.json.',
		);
	});

	it("falls back to the main profile for accounts it has no mapping for", () => {
		const aws = new AwsLive({ profile: "dev", accountProfiles: { "222222222222": "prod" } });
		assert.equal(aws.profileFor("222222222222"), "prod");
		assert.equal(aws.profileFor("111111111111"), "dev");
		assert.equal(aws.profileFor(undefined), "dev");
		aws.dispose();
	});

	it("names the profile to sign in to when a session has expired", () => {
		const err = Object.assign(new Error("Token is expired."), { cdklensProfile: "prod" });
		assert.equal(explainAwsError(err), "Token is expired. Run: aws sso login --profile prod");
		assert.equal(
			explainAwsError(new Error("The SSO session has expired")),
			"The SSO session has expired. Run: aws sso login",
		);
	});
});

describe("loadConfig", () => {
	const fallback = { env: { CI: "1" }, args: ["-c", "x=1"], profile: "base" };

	it("reads environments and accounts from the file, ignoring non-string accounts", () => {
		const file = write(
			"app-1/cdklens.config.json",
			JSON.stringify({
				environments: { dev: { profile: "dev" }, prod: { args: ["-c", "stage=prod"], region: "eu-west-1" } },
				accounts: { "222222222222": "prod", "333333333333": 7 },
			}),
		);
		const { environments, accounts } = loadConfig(file, fallback);
		assert.deepEqual(accounts, { "222222222222": "prod" });
		assert.deepEqual(environments[0], {
			name: "dev",
			env: { CI: "1" },
			args: ["-c", "x=1"],
			profile: "dev",
			region: undefined,
		});
		assert.deepEqual(environments[1].args, ["-c", "stage=prod"]);
		assert.equal(environments[1].profile, "base");
	});

	it("takes environments from the setting when there is no file, and the file wins when there is one", () => {
		const settings = { staging: { profile: "stg" } };
		assert.deepEqual(
			loadConfig(undefined, fallback, settings).environments.map((e) => e.name),
			["staging"],
		);
		const file = write("app-2/cdklens.config.json", JSON.stringify({ environments: { dev: {} } }));
		assert.deepEqual(
			loadConfig(file, fallback, settings).environments.map((e) => e.name),
			["dev"],
		);
	});

	it("keeps the single default environment without a file or a setting", () => {
		assert.deepEqual(loadConfig(undefined, { env: {}, args: [] }), {
			environments: [{ name: "default", env: {}, args: [] }],
			accounts: {},
			source: "default",
		});
	});

	it("rejects a file without environments", () => {
		assert.throws(() => loadConfig(write("app-3/cdklens.config.json", "{}"), fallback), /no "environments"/);
	});
});

describe("synthEnv", () => {
	it("passes the profile and region the way cdk synth --profile would", () => {
		assert.deepEqual(synthEnv({ name: "p", env: { A: "1" }, args: [], profile: "prod", region: "eu-west-1" }), {
			AWS_PROFILE: "prod",
			AWS_REGION: "eu-west-1",
			CDK_DEFAULT_REGION: "eu-west-1",
			A: "1",
		});
		assert.deepEqual(synthEnv({ name: "d", env: {}, args: [] }), {});
	});

	it("never overrides what the user set explicitly", () => {
		const env = synthEnv({
			name: "p",
			env: { AWS_PROFILE: "mine", AWS_REGION: "us-east-2" },
			args: [],
			profile: "prod",
			region: "eu-west-1",
		});
		assert.equal(env.AWS_PROFILE, "mine");
		assert.equal(env.AWS_REGION, "us-east-2");
		assert.equal(env.CDK_DEFAULT_REGION, "eu-west-1");
	});
});

describe("looksLikeMissingEnvironment", () => {
	it("recognizes errors that ask for an environment, stage or context value", () => {
		assert.ok(looksLikeMissingEnvironment("No deployment environment found"));
		assert.ok(looksLikeMissingEnvironment("Missing context value: stage"));
		assert.ok(looksLikeMissingEnvironment("STAGE is not set"));
		assert.ok(!looksLikeMissingEnvironment("Cannot read properties of undefined (reading 'foo')"));
	});
});

describe("detectStageSelector", () => {
	it("finds a context key, keeping the app's spelling", () => {
		const source = 'const stage = app.node.tryGetContext("stageName") ?? "dev";';
		assert.deepEqual(detectStageSelector([source]), { kind: "context", key: "stageName" });
	});

	it("prefers a context key over an environment variable", () => {
		const sources = ["const e = process.env.DEPLOY_ENV;", "app.node.tryGetContext('env');"];
		assert.deepEqual(detectStageSelector(sources), { kind: "context", key: "env" });
	});

	it("ignores context keys that are not about the stage", () => {
		assert.equal(detectStageSelector(['app.node.tryGetContext("vpcId")', "app.node.tryGetContext(key)"]), undefined);
	});

	it("finds an environment variable named like a stage", () => {
		assert.deepEqual(detectStageSelector(["const s = process.env.APP_STAGE;"]), { kind: "env", name: "APP_STAGE" });
		assert.deepEqual(detectStageSelector(['process.env["ENVIRONMENT"]']), { kind: "env", name: "ENVIRONMENT" });
	});

	it("skips variables that only look like one", () => {
		const sources = [
			"process.env.NODE_ENV",
			"process.env.CDK_DEFAULT_ACCOUNT",
			"process.env.ENVELOPE",
			"process.env.HOME",
		];
		assert.equal(detectStageSelector(sources), undefined);
	});

	it("scans an app's sources but not its dependencies or build output", () => {
		write("app-4/bin/app.ts", "const x = 1;");
		write("app-4/node_modules/lib/index.js", 'app.node.tryGetContext("stage")');
		write("app-4/cdk.out/x.js", 'app.node.tryGetContext("stage")');
		write("app-4/dist/app.js", 'app.node.tryGetContext("stage")');
		assert.equal(scanStageSelector(path.join(dir, "app-4")), undefined);
		write("app-4/lib/stack.ts", 'this.node.tryGetContext("deployEnv")');
		assert.deepEqual(scanStageSelector(path.join(dir, "app-4")), { kind: "context", key: "deployEnv" });
	});
});

describe("environmentsFor", () => {
	const profiles = [{ name: "dev", region: "eu-west-1" }, { name: "prod" }];

	it("makes one environment per profile, selecting its stage by context", () => {
		assert.deepEqual(environmentsFor(profiles, { kind: "context", key: "stage" }), {
			dev: { profile: "dev", region: "eu-west-1", args: ["-c", "stage=dev"] },
			prod: { profile: "prod", args: ["-c", "stage=prod"] },
		});
	});

	it("selects the stage by environment variable, or not at all", () => {
		assert.deepEqual(environmentsFor(profiles, { kind: "env", name: "STAGE" }).prod, {
			profile: "prod",
			env: { STAGE: "prod" },
		});
		assert.deepEqual(environmentsFor(profiles, undefined).prod, { profile: "prod" });
	});
});
