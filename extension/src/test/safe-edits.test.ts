// A preview must never damage or lose the user's source. The app here is a few
// lines of node that write an assembly by hand, so a synth takes milliseconds
// and can be held open while the test saves, kills or disposes.

import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { defaultJournalDir } from "../core/pending-edit";
import { type EditOutcome, Session } from "../core/session";
import { removeFolder } from "./remove-folder";

const CLI = path.join(__dirname, "../cli.js");

const CONFIG = `// Sizes.
new Thing(this, "A", { memorySize: 512 });

export const untouched = "one";
`;

/** Waits while a file called `hold` names text that is in the source. Fails when the source says "boom". */
const APP = `const fs = require("fs");
const path = require("path");
const out = process.env.CDK_OUTDIR;
const config = path.resolve("lib/config.ts");
const source = fs.readFileSync(config, "utf8");
const held = () => fs.existsSync("hold") && source.includes(fs.readFileSync("hold", "utf8"));
if (held()) fs.writeFileSync("started", "");
for (let i = 0; i < 400 && held(); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
if (source.includes("boom")) process.exit(1);
const trace = ["new Thing (" + config + ":2:1)"];
const stack = {
	type: "aws:cloudformation:stack",
	properties: { templateFile: "S.template.json" },
	metadata: { "/S/A/Resource": [{ type: "aws:cdk:logicalId", data: "A1", trace }] },
};
const size = Number(/memorySize: (\\d+)/.exec(source)?.[1]);
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify({ artifacts: { S: stack } }));
const template = { Resources: { A1: { Type: "AWS::Lambda::Function", Properties: { MemorySize: size } } } };
fs.writeFileSync(path.join(out, "S.template.json"), JSON.stringify(template));
`;

const made: string[] = [];
after(() => {
	for (const dir of made) removeFolder(dir);
});

function makeApp(config = CONFIG) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-safe-")));
	made.push(dir);
	const app = path.join(dir, "app");
	fs.mkdirSync(path.join(app, "lib"), { recursive: true });
	// The extra argument keeps the app out of the warm process.
	fs.writeFileSync(path.join(app, "cdk.json"), JSON.stringify({ app: "node app.js --cold" }));
	fs.writeFileSync(path.join(app, "app.js"), APP);
	const file = path.join(app, "lib", "config.ts");
	fs.writeFileSync(file, config);
	// Where the CLI looks when XDG_STATE_HOME is `stateHome`, so no test touches the real one.
	const stateHome = path.join(dir, "state");
	const journalDir = path.join(stateHome, "cdklens", "edits");
	return {
		dir,
		app,
		file,
		journalDir,
		env: { ...process.env, XDG_STATE_HOME: stateHome },
		workDir: path.join(dir, "work"),
		read: () => fs.readFileSync(file, "utf8"),
		/** Makes a synth of source containing `text` wait until `release`. */
		hold: (text = "") => fs.writeFileSync(path.join(app, "hold"), text),
		release: () => fs.rmSync(path.join(app, "hold"), { force: true }),
		journal: () => (fs.existsSync(journalDir) ? fs.readdirSync(journalDir) : []),
	};
}

type App = ReturnType<typeof makeApp>;

async function open({ app, workDir, journalDir }: App) {
	const session = new Session({ appDir: app, workDir, journalDir });
	const result = await session.refresh();
	assert.ok(result.ok, result.output);
	return session;
}

/** Starts an edit of memorySize to 1024 and returns once its synth is running, held open. */
async function startEdit(app: App, preview = true) {
	const session = await open(app);
	const prop = session.source.inspectCallSite({ file: app.file, line: 2, column: 1 }, false).props[0];
	app.hold();
	const done: Promise<EditOutcome> = session.edit(prop.anchor!, prop.anchorText!, "1024", preview);
	// Looked at by the test later; until then a failure must not count as unhandled.
	done.catch(() => {});
	await started(app);
	return { session, done };
}

async function started({ app }: App) {
	const marker = path.join(app, "started");
	for (let i = 0; i < 400 && !fs.existsSync(marker); i++) await new Promise((resolve) => setTimeout(resolve, 25));
	assert.ok(fs.existsSync(marker), "the synth never started");
	fs.rmSync(marker);
}

/** A process of its own that previews an edit and is still in the middle of it. */
async function previewInChild(app: App): Promise<ChildProcess> {
	const script = `
		const { Session } = require(${JSON.stringify(path.join(__dirname, "../core/session.js"))});
		const session = new Session(${JSON.stringify({ appDir: app.app, workDir: app.workDir, journalDir: app.journalDir })});
		session.refresh().then(() => {
			require("fs").writeFileSync(${JSON.stringify(path.join(app.app, "hold"))}, "");
			const prop = session.source.inspectCallSite(${JSON.stringify({ file: app.file, line: 2, column: 1 })}, false).props[0];
			return session.edit(prop.anchor, prop.anchorText, "1024", true);
		});
	`;
	const child = spawn(process.execPath, ["-e", script], { stdio: "inherit" });
	await started(app);
	return child;
}

function kill(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL") {
	const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
	child.kill(signal);
	return exited;
}

const PREVIEWED = CONFIG.replace("512", "1024");

describe("a preview never loses source", { timeout: 120_000 }, () => {
	it("undoes the edit of a process that was killed mid-preview", async () => {
		const app = makeApp();
		const child = await previewInChild(app);
		assert.equal(app.read(), PREVIEWED);
		await kill(child);
		app.release();

		const session = new Session({ appDir: app.app, workDir: app.workDir, journalDir: app.journalDir });
		assert.deepEqual(session.recover(), [{ file: app.file, restored: true }]);
		assert.equal(app.read(), CONFIG);
		assert.deepEqual(app.journal(), []);
		assert.deepEqual(session.recover(), []);
		session.dispose();
	});

	const canDelete = process.platform === "win32" || process.getuid?.() === 0;
	it("tells the outcome when its scratch folder can't be deleted", { skip: canDelete }, async () => {
		const app = makeApp();
		const { session, done } = await startEdit(app);
		fs.chmodSync(app.dir, 0o555);
		try {
			assert.equal(session.dispose(), "restored");
		} finally {
			fs.chmodSync(app.dir, 0o755);
		}
		assert.equal(app.read(), CONFIG);
		app.release();
		await done.catch(() => {});
	});

	it("keeps an unrelated save made during the preview, and takes our value out", async () => {
		const app = makeApp();
		const { session, done } = await startEdit(app);
		fs.writeFileSync(app.file, app.read().replace('"one"', '"two"'));
		app.release();

		const outcome = await done;
		assert.equal(app.read(), CONFIG.replace('"one"', '"two"'));
		assert.ok(outcome.reverted && !outcome.notRestored);
		assert.deepEqual(app.journal(), []);
		session.dispose();
	});

	it("leaves the file alone and says so when the previewed line was saved over", async () => {
		const app = makeApp();
		const { session, done } = await startEdit(app);
		const theirs = app.read().replace("1024", "2048");
		fs.writeFileSync(app.file, theirs);
		app.release();

		const outcome = await done;
		assert.equal(app.read(), theirs);
		assert.equal(outcome.reverted, false);
		assert.equal(outcome.notRestored, true);
		assert.equal(outcome.file, app.file);
		session.dispose();
	});

	it("restores the file when synth fails", async () => {
		const app = makeApp();
		const session = await open(app);
		const prop = session.source.inspectCallSite({ file: app.file, line: 2, column: 1 }, false).props[0];
		const outcome = await session.edit(prop.anchor!, prop.anchorText!, "boom", false);
		assert.equal(outcome.ok, false);
		assert.ok(outcome.reverted);
		assert.equal(app.read(), CONFIG);
		assert.deepEqual(app.journal(), []);
		session.dispose();
	});

	for (const preview of [true, false]) {
		it(`takes the edit back at once on dispose, mid-${preview ? "preview" : "apply"}`, async () => {
			const app = makeApp();
			const { session, done } = await startEdit(app, preview);
			assert.equal(session.dispose(), "restored");
			assert.equal(app.read(), CONFIG);
			app.release();
			await assert.rejects(done, /closed before the edit finished/);
			assert.equal(app.read(), CONFIG);
			assert.deepEqual(app.journal(), []);
		});
	}

	it("leaves the edit of a cdkLens that is still running", async () => {
		const app = makeApp();
		const child = await previewInChild(app);
		const session = new Session({ appDir: app.app, workDir: path.join(app.workDir, "2"), journalDir: app.journalDir });
		assert.deepEqual(session.recover(), []);
		assert.equal(app.read(), PREVIEWED);
		assert.equal(app.journal().length, 1);

		// An entry this old can't belong to the process that now has its pid.
		const journal = path.join(app.journalDir, app.journal()[0]);
		const entry = JSON.parse(fs.readFileSync(journal, "utf8"));
		fs.writeFileSync(journal, JSON.stringify({ ...entry, time: Date.now() - 2 * 60 * 60 * 1000 }));
		assert.deepEqual(session.recover(), [{ file: app.file, restored: true }]);
		assert.equal(app.read(), CONFIG);

		await kill(child);
		app.release();
		session.dispose();
	});

	it("keeps CRLF, the BOM and the file mode", async () => {
		const original = `\uFEFF${CONFIG.replace(/\n/g, "\r\n")}`;
		const app = makeApp(original);
		fs.chmodSync(app.file, 0o640);
		const mode = fs.statSync(app.file).mode;

		const { session, done } = await startEdit(app);
		assert.equal(app.read(), original.replace("512", "1024"));
		if (process.platform !== "win32") {
			assert.equal(fs.statSync(path.join(app.journalDir, app.journal()[0])).mode & 0o777, 0o600);
		}
		fs.writeFileSync(app.file, app.read().replace('"one"', '"two"'));
		app.release();
		await done;

		assert.equal(app.read(), original.replace('"one"', '"two"'));
		assert.equal(fs.statSync(app.file).mode, mode);
		assert.deepEqual(fs.readdirSync(path.dirname(app.file)), ["config.ts"]);
		session.dispose();
	});

	it("won't edit a file that isn't UTF-8", async () => {
		const app = makeApp();
		const latin1 = Buffer.from(CONFIG.replace('"one"', '"é"'), "latin1");
		fs.writeFileSync(app.file, latin1);
		const session = await open(app);
		const prop = session.source.inspectCallSite({ file: app.file, line: 2, column: 1 }, false).props[0];
		await assert.rejects(session.edit(prop.anchor!, prop.anchorText!, "1024", true), /not UTF-8/);
		assert.deepEqual(fs.readFileSync(app.file), latin1);
		session.dispose();
	});

	it("undoes an applied edit around later changes, but never over them", async () => {
		const app = makeApp();
		const session = await open(app);
		const prop = session.source.inspectCallSite({ file: app.file, line: 2, column: 1 }, false).props[0];
		const outcome = await session.edit(prop.anchor!, prop.anchorText!, "1024", false);
		const undo = () => session.undo(outcome.file, outcome.sourceBefore, outcome.sourceAfter);

		const theirs = app.read().replace("1024", "2048");
		fs.writeFileSync(app.file, theirs);
		assert.deepEqual(await undo(), { restored: false });
		assert.equal(app.read(), theirs);

		fs.writeFileSync(app.file, PREVIEWED.replace('"one"', '"two"'));
		assert.ok((await undo()).restored);
		assert.equal(app.read(), CONFIG.replace('"one"', '"two"'));
		session.dispose();
	});

	it("does not mistake a twin of our line for the one it changed", async () => {
		const twin = `new Thing(this, "A", { memorySize: 1024 });\n`;
		const app = makeApp(`// Sizes.\nnew Thing(this, "A", { memorySize: 512 });\n\n// Sizes.\n${twin}`);
		const original = app.read();
		const { session, done } = await startEdit(app);
		// Our line is deleted; the twin, which already said 1024, must stay as it is.
		const theirs = original.replace('new Thing(this, "A", { memorySize: 512 });\n', "");
		fs.writeFileSync(app.file, theirs);
		app.release();
		await done;
		assert.equal(app.read(), theirs);
		session.dispose();
	});

	for (const [signal, code] of [
		["SIGINT", 130],
		["SIGTERM", 143],
	] as const) {
		it(`cdklens impact restores the file on ${signal}`, { skip: process.platform === "win32" }, async () => {
			const app = makeApp();
			app.hold("1024");
			const child = spawn(process.execPath, [CLI, "impact", "lib/config.ts:2", "memorySize=1024", "--app", "."], {
				cwd: app.app,
				env: app.env,
				stdio: "ignore",
			});
			await started(app);
			assert.equal(app.read(), PREVIEWED);
			assert.equal(await kill(child, signal), code);
			assert.equal(app.read(), CONFIG);
			app.release();
		});
	}

	it("cdklens says what it recovered, on stderr", async () => {
		const app = makeApp();
		const child = await previewInChild(app);
		await kill(child);
		app.release();
		const run = spawnSync(process.execPath, [CLI, "summary", "--app", app.app], { encoding: "utf8", env: app.env });
		assert.equal(run.status, 0, run.stderr);
		assert.match(run.stderr, /has now put .*config\.ts back/);
		assert.equal(app.read(), CONFIG);
	});
});

/** Puts an entry in the journal by hand, old enough that no running process can own it. */
function plant(app: App, name: string, file: string, folder = app.journalDir) {
	fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
	const entry = { app: app.app, file, before: "planted\n", after: fs.readFileSync(file, "utf8"), pid: 1, time: 1 };
	fs.writeFileSync(path.join(folder, name), JSON.stringify(entry));
}

function recoverIn(app: App) {
	const session = new Session({ appDir: app.app, workDir: app.workDir, journalDir: app.journalDir });
	const recovered = session.recover();
	session.dispose();
	return recovered;
}

/** A file next to the app, outside its folder. */
function beside(app: App, name: string) {
	const file = path.join(app.dir, name);
	fs.writeFileSync(file, "theirs\n");
	return file;
}

describe("recovery trusts little of the journal", () => {
	const posixOnly = { skip: process.platform === "win32" };

	it("keeps it in the user's state folder, never the temp folder", () => {
		const saved = process.env.XDG_STATE_HOME;
		try {
			process.env.XDG_STATE_HOME = path.join(os.tmpdir(), "xdg");
			assert.equal(defaultJournalDir(), path.join(os.tmpdir(), "xdg", "cdklens", "edits"));
			// A relative one is to be ignored, says the XDG spec.
			process.env.XDG_STATE_HOME = "state";
			assert.ok(defaultJournalDir().startsWith(os.homedir()) || process.platform === "win32");
		} finally {
			if (saved === undefined) delete process.env.XDG_STATE_HOME;
			else process.env.XDG_STATE_HOME = saved;
		}
	});

	it("never writes a file outside the app, when there is no repository, but names it", () => {
		const app = makeApp();
		const victim = beside(app, "victim.ts");
		plant(app, "1-a.json", victim);
		// Only the path and the verdict: nothing from the file is reported.
		assert.deepEqual(recoverIn(app), [{ file: victim, restored: false }]);
		assert.equal(fs.readFileSync(victim, "utf8"), "theirs\n");
		assert.deepEqual(app.journal(), []);
	});

	it("drops an entry for an outside file quietly once our value is gone", () => {
		const app = makeApp();
		const shared = beside(app, "shared.ts");
		plant(app, "1-a.json", shared);
		fs.writeFileSync(shared, "planted\n");
		assert.deepEqual(recoverIn(app), []);
		assert.equal(fs.readFileSync(shared, "utf8"), "planted\n");
		assert.deepEqual(app.journal(), []);
	});

	it("recovers a shared file next to the app inside one repository, and nothing above it", () => {
		const app = makeApp();
		fs.mkdirSync(path.join(app.app, ".git"));
		const outside = beside(app, "outside.ts");
		plant(app, "1-a.json", outside);
		assert.deepEqual(recoverIn(app), [{ file: outside, restored: false }]);
		assert.equal(fs.readFileSync(outside, "utf8"), "theirs\n");

		// Now the repository is the folder above the app, as in a monorepo.
		fs.rmSync(path.join(app.app, ".git"), { recursive: true });
		fs.mkdirSync(path.join(app.dir, ".git"));
		plant(app, "2-b.json", outside);
		assert.deepEqual(recoverIn(app), [{ file: outside, restored: true }]);
		assert.equal(fs.readFileSync(outside, "utf8"), "planted\n");
	});

	it("follows symlinks before deciding, and only writes source files", posixOnly, () => {
		const app = makeApp();
		const victim = beside(app, "victim.ts");
		const link = path.join(app.app, "lib", "link.ts");
		fs.symlinkSync(victim, link);
		plant(app, "1-a.json", link);
		plant(app, "2-b.json", path.join(app.app, "cdk.json"));
		assert.deepEqual(recoverIn(app), [{ file: link, restored: false }]);
		assert.equal(fs.readFileSync(victim, "utf8"), "theirs\n");
		assert.match(fs.readFileSync(path.join(app.app, "cdk.json"), "utf8"), /--cold/);
	});

	it("ignores an entry that is not a regular file", posixOnly, () => {
		const app = makeApp();
		plant(app, "real.json", app.file, path.join(app.dir, "elsewhere"));
		fs.mkdirSync(app.journalDir, { recursive: true, mode: 0o700 });
		fs.symlinkSync(path.join(app.dir, "elsewhere", "real.json"), path.join(app.journalDir, "1-a.json"));
		assert.deepEqual(recoverIn(app), []);
		assert.equal(app.read(), CONFIG);
	});

	for (const [what, spoil] of [
		[
			"a symlinked journal folder",
			(app: App) => {
				const real = path.join(app.dir, "elsewhere");
				fs.renameSync(app.journalDir, real);
				fs.symlinkSync(real, app.journalDir);
			},
		],
		["a journal folder others can write to", (app: App) => fs.chmodSync(app.journalDir, 0o777)],
	] as const) {
		it(`refuses ${what}`, posixOnly, async () => {
			const app = makeApp();
			plant(app, "1-a.json", app.file);
			spoil(app);
			assert.deepEqual(recoverIn(app), []);
			assert.equal(app.read(), CONFIG);

			const session = await open(app);
			const prop = session.source.inspectCallSite({ file: app.file, line: 2, column: 1 }, false).props[0];
			await assert.rejects(session.edit(prop.anchor!, prop.anchorText!, "1024", true), /not a private folder/);
			assert.equal(app.read(), CONFIG);
			session.dispose();
		});
	}

	it("creates the journal folder for the user alone", posixOnly, async () => {
		const app = makeApp();
		const { session, done } = await startEdit(app);
		assert.equal(fs.statSync(app.journalDir).mode & 0o777, 0o700);
		app.release();
		await done;
		session.dispose();
	});
});
