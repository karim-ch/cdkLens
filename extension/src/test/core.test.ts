import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { loadAssembly } from "../core/assembly";
import { compiledCopyOf } from "../core/build-output";
import { diffAssemblies } from "../core/diff";
import { parseCreationStack } from "../core/frames";
import { describeMark, markLines } from "../core/save-impact";
import { Session } from "../core/session";
import { toSource } from "../core/source";
import { lookupHint, synth, unsupportedLanguage, untracedHint } from "../core/synth";
import { lineDiff } from "../core/text-diff";
import { constructPathArg, constructsAt, reachOf, traceConstruct } from "../core/trace";
import { warmEntryOf } from "../core/warm-synth";
import { removeFolder } from "./remove-folder";

const SAMPLE = path.resolve(__dirname, "../../../examples/sample-app");

describe("parseCreationStack", () => {
	it("keeps user frames and drops library and module-wrapper frames", () => {
		const frames = parseCreationStack([
			"...new Table2 in aws-cdk-lib...",
			"new MyStack (/repo/lib/my-stack.ts:12:5)",
			"Array.forEach (:)",
			"new Lib (/repo/node_modules/lib/index.js:1:1)",
			"<anonymous> (/repo/bin/app.ts:4:1)",
			"<anonymous> (/repo/bin/app.ts:9:9)",
			"...node internals, tsx...",
			"run (/home/me/.vscode/extensions/cdklens/dist/synth-worker.js:1:2)",
			"<anonymous> (/repo/bin/other.ts:1:1)",
		]);
		assert.deepEqual(
			frames.map((f) => `${path.basename(f.file)}:${f.line}:${f.column}`),
			["my-stack.ts:12:5", "app.ts:4:1"],
		);
	});

	it("keeps an anonymous top-level call in the same file as the stack class", () => {
		const ctor = "new MyStack (/repo/src/main.ts:13:5)";
		const topLevel = "<anonymous> (/repo/src/main.ts:30:1)";
		// ts-node has no wrapper frame.
		const tsNode = parseCreationStack([
			"...new Function2 in aws-cdk-lib...",
			ctor,
			topLevel,
			"...node internals, ts-node...",
		]);
		assert.deepEqual(
			tsNode.map((f) => f.line),
			[13, 30],
		);
		// tsx adds one, after the real call.
		const wrapper = "<anonymous> (/repo/src/main.ts:48:11)";
		const tsx = parseCreationStack([ctor, topLevel, wrapper, "...node internals, tsx..."]);
		assert.deepEqual(
			tsx.map((f) => f.line),
			[13, 30],
		);
		// ...also when the real call has a name.
		const named = parseCreationStack([ctor, "app (/repo/src/main.ts:30:1)", wrapper, "...node internals, tsx..."]);
		assert.deepEqual(
			named.map((f) => f.line),
			[13, 30],
		);
	});
});

describe("loadAssembly", () => {
	it("reads creation stacks from the logical ID entry, as older aws-cdk-lib writes them", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-legacy-"));
		const app = path.join(dir, "bin", "app.ts");
		const trace = [
			`new Bucket (${path.join(dir, "node_modules", "aws-cdk-lib", "bucket.js")}:1:1)`,
			`<anonymous> (${app}:3:1)`,
		];
		const manifest = {
			artifacts: {
				S: {
					type: "aws:cloudformation:stack",
					properties: { templateFile: "S.template.json" },
					metadata: { "/S/B/Resource": [{ type: "aws:cdk:logicalId", data: "B1", trace }] },
				},
			},
		};
		fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
		fs.writeFileSync(
			path.join(dir, "S.template.json"),
			JSON.stringify({ Resources: { B1: { Type: "AWS::S3::Bucket" } } }),
		);
		const frames = loadAssembly(dir).resources.get("/S/B/Resource")?.frames ?? [];
		assert.deepEqual(
			frames.map((f) => `${path.basename(f.file)}:${f.line}`),
			["app.ts:3"],
		);
		removeFolder(dir);
	});
});

describe("warmEntryOf", () => {
	const entry = path.join(SAMPLE, "bin", "app.ts");

	it("runs tsx, ts-node and node apps warm, and everything else cold", () => {
		assert.deepEqual(warmEntryOf("npx tsx bin/app.ts", SAMPLE), { entry, loader: "tsx" });
		assert.deepEqual(warmEntryOf("tsx bin/app.ts", SAMPLE), { entry, loader: "tsx" });
		assert.equal(warmEntryOf("npx tsx bin/missing.ts", SAMPLE), undefined);
		assert.equal(warmEntryOf("npm run build && node bin/app.js", SAMPLE), undefined);
		assert.equal(warmEntryOf("python app.py", SAMPLE), undefined);
		assert.equal(warmEntryOf("npx tsx bin/app.ts --verbose", SAMPLE), undefined);
	});

	it("takes the ts-node flags that cdk init and projen write", () => {
		assert.deepEqual(warmEntryOf("npx ts-node --prefer-ts-exts bin/app.ts", SAMPLE), {
			entry,
			loader: "ts-node",
			tsNode: { preferTsExts: true },
		});
		assert.deepEqual(warmEntryOf("npx ts-node -P tsconfig.json --prefer-ts-exts bin/app.ts", SAMPLE), {
			entry,
			loader: "ts-node",
			tsNode: { project: path.join(SAMPLE, "tsconfig.json"), preferTsExts: true },
		});
		assert.equal(warmEntryOf("npx ts-node --esm bin/app.ts", SAMPLE), undefined);
	});

	it("skips a tsc step only when it just type-checks", () => {
		const app = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-tsc-"));
		fs.cpSync(path.join(SAMPLE, "bin"), path.join(app, "bin"), { recursive: true });
		fs.symlinkSync(path.join(SAMPLE, "node_modules"), path.join(app, "node_modules"), "junction");
		const command = "npx tsc && npx tsx bin/app.ts";
		fs.writeFileSync(path.join(app, "tsconfig.json"), '{ "compilerOptions": { "outDir": "dist" } }');
		assert.equal(warmEntryOf(command, app), undefined);
		fs.writeFileSync(path.join(app, "tsconfig.json"), '{\n  "compilerOptions": {\n    "noEmit": true\n  }\n}');
		assert.equal(warmEntryOf(command, app)?.loader, "tsx");
		removeFolder(app);
	});
});

describe("unsupportedLanguage", () => {
	it("names CDK languages cdkLens doesn't support", () => {
		const app = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-lang-"));
		const languageOf = (command: string) => {
			fs.writeFileSync(path.join(app, "cdk.json"), JSON.stringify({ app: command }));
			return unsupportedLanguage(app);
		};
		assert.equal(languageOf("mvn -e -q compile exec:java"), "Java");
		assert.equal(languageOf("dotnet run -p src/App/App.csproj"), "C#");
		assert.equal(languageOf("go mod download && go run app.go"), "Go");
		assert.equal(languageOf("npx tsx bin/app.ts"), undefined);
		assert.equal(languageOf("node bin/app.js"), undefined);
		removeFolder(app);
	});
});

describe("compiledCopyOf", () => {
	it("finds the build output of a workspace package, and nothing for noEmit apps", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-built-"));
		const pkg = path.join(root, "packages", "lib");
		fs.mkdirSync(path.join(pkg, "src"), { recursive: true });
		fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
		fs.writeFileSync(
			path.join(pkg, "tsconfig.json"),
			'{ // comments are fine\n "compilerOptions": { "outDir": "dist", "rootDir": "src" } }',
		);
		fs.writeFileSync(path.join(pkg, "src", "queue.ts"), "");
		assert.equal(compiledCopyOf(path.join(pkg, "src", "queue.ts")), undefined);
		fs.writeFileSync(path.join(pkg, "dist", "queue.js"), "");
		assert.equal(compiledCopyOf(path.join(pkg, "src", "queue.ts")), path.join(pkg, "dist", "queue.js"));

		fs.writeFileSync(path.join(pkg, "tsconfig.json"), '{ "compilerOptions": { "noEmit": true } }');
		assert.equal(compiledCopyOf(path.join(pkg, "src", "queue.ts")), undefined);
		removeFolder(root);
	});
});

describe("cdklens command", () => {
	it("says which app it picked when several sit below the current folder", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-apps-"));
		for (const name of ["one", "two"]) {
			fs.mkdirSync(path.join(root, name));
			fs.writeFileSync(path.join(root, name, "cdk.json"), '{"app":"mvn exec:java"}');
		}
		const run = spawnSync("node", [path.resolve(__dirname, "../cli.js"), "summary"], {
			cwd: root,
			encoding: "utf8",
			env: { ...process.env, XDG_STATE_HOME: path.join(root, "state") },
		});
		assert.match(run.stderr, /Found 2 CDK apps below here \(one, two\)\. Using one;/);
		removeFolder(root);
	});
});

describe("constructPathArg", () => {
	it("adds the leading slash and explains a path Git Bash rewrote", () => {
		assert.equal(constructPathArg("Stack/Fn"), "/Stack/Fn");
		assert.equal(constructPathArg("/Stack/Fn"), "/Stack/Fn");
		assert.throws(() => constructPathArg("C:/Program Files/Git/Stack/Fn"), /MSYS_NO_PATHCONV/);
	});
});

describe("lookupHint", () => {
	it("recognizes a lookup that has no credentials", () => {
		const output = "ERROR Need to perform AWS calls for account 123456789012, but no credentials have been configured";
		assert.match(lookupHint(output) ?? "", /AWS_PROFILE/);
		assert.equal(lookupHint("Cannot find module './stack'"), undefined);
	});
});

describe("untracedHint", () => {
	it("names the aws-cdk-lib version the app uses, found from a parent folder", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-hint-"));
		const lib = path.join(root, "node_modules", "aws-cdk-lib");
		fs.mkdirSync(lib, { recursive: true });
		fs.writeFileSync(path.join(lib, "package.json"), '{"version":"2.3.0"}');
		fs.mkdirSync(path.join(root, "apps", "cdk"), { recursive: true });
		assert.match(untracedHint(path.join(root, "apps", "cdk")), /aws-cdk-lib 2.3.0/);
		removeFolder(root);
	});
});

describe("direct synth", () => {
	it("turns on CDK_DEBUG, which older aws-cdk-lib needs to record creation stacks", async () => {
		const app = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-debug-"));
		const script =
			"const fs=require('fs');fs.writeFileSync(process.env.CDK_OUTDIR+'/debug.txt',String(process.env.CDK_DEBUG));fs.writeFileSync(process.env.CDK_OUTDIR+'/manifest.json','{}')";
		fs.writeFileSync(path.join(app, "cdk.json"), JSON.stringify({ app: `node -e "${script}"` }));
		const outdir = path.join(app, "out");
		const result = await synth({ appDir: app, outdir });
		assert.equal(result.ok, true, result.output);
		assert.equal(fs.readFileSync(path.join(outdir, "debug.txt"), "utf8"), "true");
		removeFolder(app);
	});
});

describe("sample app on ts-node, warm", { timeout: 300_000 }, () => {
	it("synthesizes twice in one process and traces to the .ts source", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-tsnode-"));
		const app = path.join(dir, "app");
		fs.cpSync(SAMPLE, app, { recursive: true, filter: (src) => !/[\\/](node_modules|cdk\.out)$/.test(src) });
		fs.symlinkSync(path.join(SAMPLE, "node_modules"), path.join(app, "node_modules"), "junction");
		const cdkJson = JSON.parse(fs.readFileSync(path.join(app, "cdk.json"), "utf8"));
		fs.writeFileSync(
			path.join(app, "cdk.json"),
			JSON.stringify({ ...cdkJson, app: "npx ts-node --prefer-ts-exts bin/app.ts" }),
		);
		const session = new Session({
			appDir: app,
			workDir: path.join(dir, "work"),
			journalDir: path.join(dir, "journal"),
		});
		try {
			for (let i = 0; i < 2; i++) {
				const result = await session.refresh();
				assert.ok(result.ok, result.output);
				assert.equal(result.warm, true);
			}
			const chain = traceConstruct(session.model!, "/Dev/Orders/Api/Handler");
			assert.deepEqual(
				chain.map((f) => path.basename(f.file)),
				["api-service.ts", "orders-stack.ts", "shop-stage.ts", "app.ts"],
			);
		} finally {
			session.dispose();
			removeFolder(dir);
		}
	});
});

describe("toSource", () => {
	it("serializes each value kind", () => {
		assert.equal(toSource("42", "number"), "42");
		assert.equal(toSource("true", "boolean"), "true");
		assert.equal(toSource('say "hi"', "string"), '"say \\"hi\\""');
		assert.equal(toSource("it's", "string", "'old'"), "'it\\'s'");
		assert.equal(toSource("7", "duration:days", "cdk.Duration.days(14)"), "cdk.Duration.days(7)");
		assert.equal(toSource("Foo.BAR", "enum"), "Foo.BAR");
		assert.throws(() => toSource("abc", "number"));
		assert.throws(() => toSource("", "number"));
		assert.throws(() => toSource(" ", "duration:days", "Duration.days(1)"));
	});
});

describe("lineDiff", () => {
	it("returns a hunk around the change", () => {
		const d = lineDiff("a\nb\nc\nd\ne", "a\nb\nX\nd\ne", 1);
		assert.deepEqual(
			d.map((l) => `${l.kind}${l.text}`),
			[" b", "-c", "+X", " d"],
		);
		assert.deepEqual(lineDiff("same", "same"), []);
	});
});

describe("sample app, end to end", { timeout: 300_000 }, () => {
	let dir: string;
	let session: Session;

	before(async () => {
		// Work on a copy so a failed test can never leave the sample edited.
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-test-"));
		const app = path.join(dir, "app");
		fs.cpSync(SAMPLE, app, { recursive: true, filter: (src) => !/[\\/](node_modules|cdk\.out)$/.test(src) });
		fs.symlinkSync(path.join(SAMPLE, "node_modules"), path.join(app, "node_modules"), "junction");
		session = new Session({ appDir: app, workDir: path.join(dir, "work"), journalDir: path.join(dir, "journal") });
		const result = await session.refresh();
		assert.ok(result.ok, result.output);
	});

	after(() => {
		session?.dispose();
		removeFolder(dir);
	});

	const file = (rel: string) => path.join(dir, "app", rel);

	it("loads every stack and traces every resource to source", () => {
		const m = session.model!;
		assert.equal(m.stacks.size, 6);
		const untraced = [...m.resources.values()].filter((r) => r.frames.length === 0);
		assert.deepEqual(
			untraced.map((r) => r.path),
			[],
		);
	});

	it("traces a construct through each layer of the call chain", () => {
		const chain = traceConstruct(session.model!, "/Dev/Orders/Api/Handler");
		assert.deepEqual(
			chain.map((f) => path.basename(f.file)),
			["api-service.ts", "orders-stack.ts", "shop-stage.ts", "app.ts"],
		);
	});

	it("synthesizes again in the warm process, with the same result", async () => {
		const before = session.model!;
		const result = await session.refresh();
		assert.ok(result.ok, result.output);
		assert.equal(result.warm, true);
		const after = session.model!;
		assert.equal(diffAssemblies(before, after).totals.resources, 0);
		const handler = (m: typeof before) =>
			traceConstruct(m, "/Dev/Orders/Api/Handler").map((f) => `${path.basename(f.file)}:${f.line}`);
		assert.deepEqual(handler(after), handler(before));
	});

	it("measures the reach of a shared line", () => {
		const m = session.model!;
		const [frame] = traceConstruct(m, "/Dev/Orders/Api/Handler");
		const reach = reachOf(m, frame.file, frame.line);
		assert.equal(reach.stacks.length, 6);
		assert.equal(constructsAt(m, frame.file, frame.line).length, 6);
	});

	it("follows a value to the const that defines it", () => {
		const [frame] = traceConstruct(session.model!, "/Dev/Orders/Api/Handler");
		const site = session.source.inspectCallSite(frame);
		assert.equal(site.callee, "lambda.Function");
		assert.equal(site.constructId, "Handler");
		const memory = site.props.find((p) => p.keyPath.join(".") === "memorySize");
		assert.ok(memory?.editable);
		assert.equal(memory.definedAt?.name, "SERVICE_MEMORY_MB");
		assert.equal(path.basename(memory.definedAt!.file), "config.ts");
		const runtime = site.props.find((p) => p.keyPath.join(".") === "runtime");
		assert.equal(runtime?.type, "enum");
		assert.ok(runtime?.options?.includes("lambda.Runtime.NODEJS_22_X"));
	});

	it("previews an edit across every stack and restores the file", async () => {
		const [frame] = traceConstruct(session.model!, "/Dev/Orders/Api/Handler");
		const memory = session.source.inspectCallSite(frame).props.find((p) => p.keyPath.join(".") === "memorySize")!;
		const before = fs.readFileSync(file("lib/config.ts"), "utf8");
		const out = await session.edit(memory.anchor!, memory.anchorText!, "1024", true);
		assert.ok(out.ok);
		assert.ok(out.reverted);
		assert.equal(fs.readFileSync(file("lib/config.ts"), "utf8"), before);
		assert.equal(out.diff!.totals.stacks, 6);
		assert.equal(out.diff!.totals.replacements, 0);
		for (const s of out.diff!.stacks) {
			assert.deepEqual(
				s.resources.map((r) => [r.resourceType, r.properties.join()]),
				[["AWS::Lambda::Function", "MemorySize"]],
			);
		}
	});

	it("edits a duration, and an enum chosen in the file that defines it", async () => {
		const propAt = (construct: string, key: string) => {
			const [frame] = traceConstruct(session.model!, construct);
			return session.source.inspectCallSite(frame).props.find((p) => p.keyPath.join(".") === key)!;
		};
		const preview = async (prop: ReturnType<typeof propAt>, value: string) => {
			const newSource = toSource(value, prop.type, prop.anchorText);
			const out = await session.edit(prop.anchor!, prop.anchorText!, newSource, true);
			assert.ok(out.ok && out.reverted, out.synth.output);
			return out.diff!.stacks.flatMap((s) => s.resources.flatMap((r) => r.properties));
		};

		const timeout = propAt("/Dev/Orders/Api/Handler", "timeout");
		assert.deepEqual([timeout.type, timeout.value], ["duration:seconds", "10"]);
		assert.ok((await preview(timeout, "20")).includes("Timeout"));

		const retention = propAt("/Dev/Orders/Api/Logs", "retention");
		assert.equal(path.basename(retention.definedAt!.file), "config.ts");
		assert.ok(retention.options?.includes("logs.RetentionDays.ONE_WEEK"));
		assert.ok((await preview(retention, "logs.RetentionDays.ONE_WEEK")).includes("RetentionInDays"));
	});

	it("flags a replacement", async () => {
		const [frame] = traceConstruct(session.model!, "/Dev/Orders/Api/Table");
		const sortKey = session.source.inspectCallSite(frame).props.find((p) => p.keyPath.join(".") === "sortKey.name")!;
		const out = await session.edit(sortKey.anchor!, sortKey.anchorText!, '"sk2"', true);
		assert.ok(out.ok);
		assert.equal(out.diff!.totals.replacements, 6);
		assert.ok(out.diff!.stacks.every((s) => s.resources.every((r) => r.replacement)));
	});

	it("applies an edit, then undoes it", async () => {
		const [frame] = traceConstruct(session.model!, "/Dev/Catalog/ProductImages");
		const versioned = session.source.inspectCallSite(frame).props.find((p) => p.keyPath.join(".") === "versioned")!;
		const original = fs.readFileSync(frame.file, "utf8");
		const out = await session.edit(versioned.anchor!, versioned.anchorText!, "false", false);
		assert.ok(out.ok && !out.reverted);
		assert.match(fs.readFileSync(frame.file, "utf8"), /versioned: false/);
		assert.equal(out.diff!.totals.stacks, 2);
		const undone = await session.undo(out.file, out.sourceBefore, out.sourceAfter);
		assert.ok(undone.synth?.ok);
		assert.equal(fs.readFileSync(frame.file, "utf8"), original);
	});

	it("restores the file when synth fails", async () => {
		const [frame] = traceConstruct(session.model!, "/Dev/Orders/Api/Handler");
		const handler = session.source.inspectCallSite(frame).props.find((p) => p.keyPath.join(".") === "handler")!;
		const original = fs.readFileSync(frame.file, "utf8");
		const out = await session.edit(handler.anchor!, handler.anchorText!, "undefinedVariable.boom", false);
		assert.equal(out.ok, false);
		assert.ok(out.reverted);
		assert.equal(fs.readFileSync(frame.file, "utf8"), original);
	});

	it("keeps CRLF line endings byte-for-byte", async () => {
		const configFile = file("lib/config.ts");
		const crlf = fs.readFileSync(configFile, "utf8").replace(/\r?\n/g, "\r\n");
		fs.writeFileSync(configFile, crlf);
		const [frame] = traceConstruct(session.model!, "/Dev/Orders/Api/Handler");
		const memory = session.source.inspectCallSite(frame).props.find((p) => p.keyPath.join(".") === "memorySize")!;

		const preview = await session.edit(memory.anchor!, memory.anchorText!, "768", true);
		assert.ok(preview.ok);
		assert.equal(fs.readFileSync(configFile, "utf8"), crlf);

		const applied = await session.edit(memory.anchor!, memory.anchorText!, "768", false);
		assert.ok(applied.ok);
		assert.equal(
			fs.readFileSync(configFile, "utf8"),
			crlf.replace("SERVICE_MEMORY_MB = 512", "SERVICE_MEMORY_MB = 768"),
		);
		await session.undo(applied.file, applied.sourceBefore, applied.sourceAfter);
		assert.equal(fs.readFileSync(configFile, "utf8"), crlf);
	});

	it("attributes a hand-typed save to the line that caused it", async () => {
		const svc = file("lib/constructs/api-service.ts");
		const original = fs.readFileSync(svc, "utf8");
		const before = session.model!;
		fs.writeFileSync(svc, original.replace('sortKey: { name: "sk"', 'sortKey: { name: "sk2"'));
		try {
			assert.ok((await session.refresh()).ok);
			const after = session.model!;
			const diff = diffAssemblies(before, after);
			const marks = markLines({ diff, files: [svc], before, after });
			assert.equal(marks.length, 1);
			const [m] = marks;
			assert.equal(path.basename(m.file), "api-service.ts");
			assert.match(fs.readFileSync(svc, "utf8").split(/\r?\n/)[m.line - 1], /new dynamodb\.Table/);
			assert.equal(m.replacements, 6);
			assert.equal(m.stacks.size, 6);
			assert.match(describeMark(m), /^replaces 6 · DynamoDB Table · 6 stacks$/);
		} finally {
			fs.writeFileSync(svc, original);
			await session.refresh();
		}
	});

	it("refuses to edit when the source moved on", () => {
		const [frame] = traceConstruct(session.model!, "/Dev/Orders/Api/Handler");
		const handler = session.source.inspectCallSite(frame).props.find((p) => p.keyPath.join(".") === "handler")!;
		assert.throws(() => session.source.withValue(handler.anchor!, '"stale.text"', '"x"'), /changed since/);
	});
});
