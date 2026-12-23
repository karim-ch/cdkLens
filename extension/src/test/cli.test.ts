import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { it } from "node:test";

it("cdklens ui says in one line where the dashboard went, and fails", () => {
	const run = spawnSync(process.execPath, [path.join(__dirname, "..", "cli.js"), "ui", "--port", "8080"], {
		encoding: "utf8",
	});
	assert.equal(run.status, 1);
	assert.equal(run.stdout, "");
	assert.match(run.stderr, /^The dashboard now lives in the cdkLens VS Code extension.*\n$/);
});
