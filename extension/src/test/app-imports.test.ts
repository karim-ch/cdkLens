// Environments of an app in a monorepo, where the code that picks the stage
// lives in a sibling package. Nothing calls AWS.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { readImportedSources } from "../core/app-imports";
import { inferEnvironments } from "../core/infer-environments";
import { scanStageSelector } from "../core/stage-selector";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-mono-")));
const write = (name: string, text: string) => {
	const file = path.join(dir, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
};
/** How a workspace package appears in node_modules. A junction needs no rights on Windows. */
const link = (from: string, to: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, from)), { recursive: true });
	fs.symlinkSync(path.join(dir, to), path.join(dir, from), process.platform === "win32" ? "junction" : "dir");
};
const at = (name: string) => path.join(dir, name);
const importedBy = (app: string) =>
	readImportedSources(at(app))
		.map((s) => path.relative(dir, s.file).split(path.sep).join("/"))
		.sort();

// @acme/config is found through "exports", its helper through a .js import of a .ts file.
write("mono/packages/config/package.json", JSON.stringify({ exports: { "./stage": "./src/stage.ts" } }));
write("mono/packages/config/src/stage.ts", 'export { pick } from "./pick.js";\nexport * from "@acme/names";');
write("mono/packages/config/src/pick.ts", 'export const pick = (app) => app.node.tryGetContext("env");');
write("mono/packages/config/src/unused.ts", 'export const OTHER = ["qa", "uat"];');
// @acme/names has no "exports" and a "main" nobody built.
write("mono/packages/names/package.json", JSON.stringify({ main: "dist/index.js" }));
write("mono/packages/names/index.mjs", 'export const ENVIRONMENTS = ["dev", "ppd", "prod"];\nimport "left-pad";');
link("mono/node_modules/@acme/config", "mono/packages/config");
link("mono/node_modules/@acme/names", "mono/packages/names");
// Third-party code, installed the plain way and the pnpm way.
write("mono/node_modules/left-pad/index.js", 'const a = ["sandbox", "live"];');
write("mono/node_modules/.pnpm/dep/node_modules/dep/index.js", 'const a = ["sandbox", "live"];');
link("mono/node_modules/dep", "mono/node_modules/.pnpm/dep/node_modules/dep");
write("mono/apps/web/cdk.json", JSON.stringify({ app: "npx tsx bin/app.ts" }));
write(
	"mono/apps/web/bin/app.ts",
	'import { pick } from "@acme/config/stage";\nimport "dep";\nimport * as fs from "node:fs";\nimport "../lib/stack";',
);
write("mono/apps/web/lib/stack.ts", "export const stack = 1;");

describe("an app that imports workspace packages", () => {
	it("follows only what is imported, never into dependencies", () => {
		assert.deepEqual(importedBy("mono/apps/web"), [
			"mono/packages/config/src/pick.ts",
			"mono/packages/config/src/stage.ts",
			"mono/packages/names/index.mjs",
		]);
	});

	it("detects the environments there", () => {
		assert.deepEqual(inferEnvironments(at("mono/apps/web"), { profiles: [] }), {
			selector: { kind: "context", key: "env" },
			names: ["dev", "ppd", "prod"],
			from: "source",
		});
		assert.deepEqual(scanStageSelector(at("mono/apps/web")), { kind: "context", key: "env" });
	});

	it("keeps what the app's own code says", () => {
		write("mono/apps/own/cdk.json", JSON.stringify({ app: "node bin/app.js" }));
		write(
			"mono/apps/own/bin/app.js",
			'require("@acme/config/stage");\nconst STAGES = ["test", "prod"];\nprocess.env.STAGE;',
		);
		assert.deepEqual(inferEnvironments(at("mono/apps/own"), { profiles: [] })?.names, ["test", "prod"]);
	});
});

describe("an app whose code shows no selector", () => {
	const error = (names: string) => `Error: define it through the context variable 'env'. Possible values are ${names}`;
	// Reads its context in a way the scan can't see, and fails like a real app.
	const app = (name: string, names: string) => {
		write(`${name}/cdk.json`, JSON.stringify({ app: "node bin/app.js" }));
		write(
			`${name}/bin/app.js`,
			`const { env } = JSON.parse(process.env.CDK_CONTEXT_JSON || "{}");
if (env) throw new Error("got " + env);
throw new Error(${JSON.stringify(error(names).slice("Error: ".length))});`,
		);
		return at(name);
	};
	const run = (appDir: string, ...args: string[]) =>
		spawnSync(process.execPath, [path.join(__dirname, "..", "cli.js"), ...args, "--app", appDir], {
			encoding: "utf8",
			env: {
				...process.env,
				AWS_CONFIG_FILE: path.join(dir, "no-config"),
				AWS_SHARED_CREDENTIALS_FILE: path.join(dir, "no-creds"),
				XDG_STATE_HOME: path.join(dir, "state"),
			},
		});

	it("takes the selector and the names from the synth error", () => {
		const found = inferEnvironments(app("quiet", "dev, prod"), { profiles: [], errorText: error("dev, prod") });
		assert.deepEqual(found, { selector: { kind: "context", key: "env" }, names: ["dev", "prod"], from: "error" });
	});

	it("starts on the dev one, or the one asked for", () => {
		const appDir = app("retry", "dev, prod");
		assert.match(run(appDir, "summary").stderr, /got dev/);
		assert.match(run(appDir, "summary", "--env", "prod").stderr, /got prod/);
		assert.match(run(appDir, "summary", "--env", "qa").stderr, /No environment named "qa"\. Valid: dev, prod/);
	});

	it("never starts on a prod one, and says what to pass", () => {
		const result = run(app("prod-only", "prod, live"), "summary");
		assert.equal(result.status, 1);
		assert.match(result.stderr, /Pass --env prod or --env live to pick one/);
	});
});
