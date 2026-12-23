import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { loadAssembly } from "../core/assembly";
import { parseCreationStack } from "../core/frames";
import { awsCdkLibVersion, isPythonCommand, MIN_AWS_CDK_LIB, programOf, virtualEnvBins } from "../core/python";
import { Session } from "../core/session";
import { PYTHON_EDIT_NOTE } from "../core/source";
import { detectStageSelector } from "../core/stage-selector";
import { synth, unsupportedLanguage, untracedHint } from "../core/synth";
import { constructsAt, reachOf, traceConstruct } from "../core/trace";
import { pythonEntryOf } from "../core/warm-python";
import { WarmSynth } from "../core/warm-synth";
import { removeFolder } from "./remove-folder";

const SAMPLE = path.resolve(__dirname, "../../../examples/sample-app-python");
const SAMPLE_VENV = path.join(SAMPLE, ".venv");

function tempDir(name: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), `cdklens-${name}-`));
}

function writeCdkJson(dir: string, app: string) {
	fs.writeFileSync(path.join(dir, "cdk.json"), JSON.stringify({ app }));
}

function makeVenv(dir: string, name = ".venv"): string {
	const venv = path.join(dir, name);
	fs.mkdirSync(venv, { recursive: true });
	fs.writeFileSync(path.join(venv, "pyvenv.cfg"), "home = /usr/bin\n");
	return venv;
}

/** The sample's own virtualenv, when it has one, so an app in a temp folder runs with it too. */
function linkSampleVenv(app: string) {
	if (fs.existsSync(SAMPLE_VENV)) fs.symlinkSync(SAMPLE_VENV, path.join(app, ".venv"), "junction");
}

describe("parseCreationStack, Python frames", () => {
	it("keeps the app's frames, with the start of the line as column, and drops libraries", () => {
		const frames = parseCreationStack([
			"__init__ (/repo/shop/constructs/api.py:44)",
			"__call__ (/repo/.venv/lib/python3.12/site-packages/jsii/_runtime.py:135)",
			"__init__ (/repo/shop/stacks/orders.py:15)",
			"<module> (/repo/app.py:10)",
			"_run_code (/usr/lib/python3.12/runpy.py:88)",
			"run_path (/usr/lib/python3.12/runpy.py:286)",
			"run (/home/me/.vscode/extensions/cdklens/dist/synth-worker.py:44)",
			"<module> (/repo/other.py:1)",
		]);
		assert.deepEqual(
			frames.map((f) => `${path.basename(f.file)}:${f.line}:${f.column}:${f.fn}`),
			["api.py:44:1:__init__", "orders.py:15:1:__init__", "app.py:10:1:<module>"],
		);
	});

	it("drops the standard library of a Windows install and of a uv-managed Python", () => {
		const frames = parseCreationStack([
			"<module> (/repo/app.py:3)",
			"run_path (/Python312/Lib/runpy.py:286)",
			"run_path (/tools/pythons/cpython-3.12.15-windows-x86_64-none/Lib/runpy.py:286)",
			"run_path (C:\\Python312\\Lib\\runpy.py:286)",
		]);
		assert.equal(frames.length, 1);
	});

	it("ignores the JavaScript frames older aws-cdk-lib records for a Python app", () => {
		const frames = parseCreationStack([
			"new Queue (/tmp/jsii-kernel-abc/node_modules/aws-cdk-lib/aws-sqs/lib/queue.js:1:4526)",
			"Kernel.create (/tmp/tmprf3qk44q/lib/program.js:1:53243)",
			"process.processImmediate (timers:504:21)",
			"...aws-cdk-lib, jsii runtime, node internals...",
			"(no user code in 10 frames, use --stack-trace-limit to capture more)",
		]);
		assert.deepEqual(frames, []);
	});

	it("still reads V8 frames, which carry a column", () => {
		const [frame] = parseCreationStack(["new MyStack (/repo/lib/my-stack.ts:12:5)"]);
		assert.equal(frame.column, 5);
	});
});

describe("isPythonCommand", () => {
	it("recognizes the ways cdk.json starts a Python app", () => {
		for (const command of [
			"python app.py",
			"python3 app.py",
			"python3.12 app.py",
			"py -3 app.py",
			"uv run app.py",
			"poetry run python app.py",
			"pipenv run python app.py",
			".venv/bin/python app.py",
			"..\\venv\\Scripts\\python.exe app.py",
			"source .venv/bin/activate && python app.py",
		]) {
			assert.equal(isPythonCommand(command), true, command);
		}
	});

	it("leaves other languages alone", () => {
		for (const command of [
			"npx tsx bin/app.ts",
			"node bin/app.js",
			"mvn exec:java",
			"go run app.go",
			"uv sync",
			"pythonic-tool x",
		]) {
			assert.equal(isPythonCommand(command), false, command);
		}
		assert.equal(programOf("C:\\x\\Python.EXE"), "python");
	});
});

describe("virtualEnvBins", () => {
	it("finds .venv and venv from the app up to the root, nearest first", () => {
		const root = tempDir("venv");
		const app = path.join(root, "infra", "app");
		fs.mkdirSync(app, { recursive: true });
		const near = makeVenv(app);
		const far = makeVenv(root, "venv");
		fs.mkdirSync(path.join(root, "not-a-venv"));
		const bin = process.platform === "win32" ? "Scripts" : "bin";
		assert.deepEqual(virtualEnvBins(app), [path.join(near, bin), path.join(far, bin)]);
		removeFolder(root);
	});
});

describe("pythonEntryOf", () => {
	it("returns the interpreter and script for commands a warm process can run", () => {
		const app = tempDir("warm-py");
		fs.writeFileSync(path.join(app, "app.py"), "");
		const launcherOf = (command: string) => pythonEntryOf(command, app)?.launcher;
		assert.deepEqual(launcherOf("python app.py"), ["python"]);
		assert.deepEqual(launcherOf("python3 -u app.py"), ["python3"]);
		assert.deepEqual(launcherOf("py -3.12 app.py"), ["py", "-3.12"]);
		assert.deepEqual(launcherOf("uv run app.py"), ["uv", "run", "python"]);
		assert.deepEqual(launcherOf("poetry run python app.py"), ["poetry", "run", "python"]);
		assert.deepEqual(launcherOf(".venv/bin/python app.py"), [path.resolve(app, ".venv/bin/python")]);
		assert.equal(pythonEntryOf("python app.py", app)?.entry, path.join(app, "app.py"));
		removeFolder(app);
	});

	it("leaves everything else to a fresh process", () => {
		const app = tempDir("warm-py-no");
		fs.writeFileSync(path.join(app, "app.py"), "");
		for (const command of [
			"python -m app",
			"python app.py --stage dev",
			"python missing.py",
			"python app.py && echo done",
			"python -c 'print(1)'",
			"uv run --with x app.py",
			"npx tsx app.py",
		]) {
			assert.equal(pythonEntryOf(command, app), undefined, command);
		}
		removeFolder(app);
	});
});

describe("detectStageSelector, Python", () => {
	it("reads context keys and environment variables from .py source", () => {
		const context = (key: string) => ({ kind: "context", key });
		const env = (name: string) => ({ kind: "env", name });
		assert.deepEqual(detectStageSelector(['stage = app.node.try_get_context("stage")']), context("stage"));
		assert.deepEqual(detectStageSelector(["e = self.node.try_get_context('environment')"]), context("environment"));
		assert.deepEqual(detectStageSelector(['stage = os.environ["DEPLOY_STAGE"]']), env("DEPLOY_STAGE"));
		assert.deepEqual(detectStageSelector(["stage = os.environ.get('APP_ENV', 'dev')"]), env("APP_ENV"));
		assert.deepEqual(detectStageSelector(['stage = os.getenv("STAGE")']), env("STAGE"));
		assert.equal(detectStageSelector(['region = os.environ["AWS_REGION"]']), undefined);
	});
});

describe("unsupported languages", () => {
	it("no longer includes Python, and keeps the others", () => {
		const app = tempDir("lang");
		const languageOf = (command: string) => {
			writeCdkJson(app, command);
			return unsupportedLanguage(app);
		};
		assert.equal(languageOf("python app.py"), undefined);
		assert.equal(languageOf("uv run app.py"), undefined);
		assert.equal(languageOf("poetry run python app.py"), undefined);
		assert.equal(languageOf("mvn exec:java"), "Java");
		assert.equal(languageOf("dotnet run"), "C#");
		removeFolder(app);
	});

	it("refuses a Java app without running it, naming the supported languages", async () => {
		const app = tempDir("java");
		writeCdkJson(app, "mvn -e -q compile exec:java");
		const result = await synth({ appDir: app, outdir: path.join(app, "out") });
		assert.equal(result.ok, false);
		assert.equal(result.unsupported, true);
		assert.match(result.output, /TypeScript, JavaScript and Python/);
		assert.match(result.output, /written in Java/);
		removeFolder(app);
	});
});

describe("untracedHint, Python", () => {
	it("names the aws-cdk-lib in the app's virtualenv and the version that fixes it", () => {
		const app = tempDir("untraced");
		writeCdkJson(app, "python app.py");
		const venv = makeVenv(app);
		const sitePackages =
			process.platform === "win32"
				? path.join(venv, "Lib", "site-packages")
				: path.join(venv, "lib", "python3.12", "site-packages");
		fs.mkdirSync(path.join(sitePackages, "aws_cdk_lib-2.170.0.dist-info"), { recursive: true });
		assert.equal(awsCdkLibVersion(app), "2.170.0");
		const hint = untracedHint(app);
		assert.match(hint, /aws-cdk-lib 2\.170\.0/);
		assert.ok(hint.includes(`aws-cdk-lib ${MIN_AWS_CDK_LIB} or newer`));
		removeFolder(app);
	});
});

/** Python with aws-cdk-lib: the sample's own virtualenv, else the `python` on PATH. */
function pythonWithCdk(): boolean {
	const venvPython = path.join(SAMPLE_VENV, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
	const python = fs.existsSync(venvPython) ? venvPython : "python";
	return spawnSync(python, ["-c", "import aws_cdk"], { stdio: "ignore", timeout: 120_000 }).status === 0;
}

const skipPython = pythonWithCdk() ? false : "Python with aws-cdk-lib not found";

describe("Python sample app, end to end", { timeout: 300_000, skip: skipPython }, () => {
	let dir: string;
	let app: string;
	let session: Session;

	before(async () => {
		// Work on a copy, like the TypeScript sample's tests.
		dir = tempDir("py-sample");
		app = path.join(dir, "app");
		fs.cpSync(SAMPLE, app, { recursive: true, filter: (src) => !/[\\/](\.venv|__pycache__|cdk\.out)$/.test(src) });
		linkSampleVenv(app);
		session = new Session({ appDir: app, workDir: path.join(dir, "work"), journalDir: path.join(dir, "journal") });
		const result = await session.refresh();
		assert.ok(result.ok, result.output);
		assert.equal(result.warm, true);
	});

	after(() => {
		session?.dispose();
		// The warm process may still hold its folder on Windows; a leftover temp folder is harmless.
		try {
			removeFolder(dir);
		} catch {}
	});

	it("traces every resource to a .py line", () => {
		const resources = [...session.model!.resources.values()];
		assert.equal(session.model!.stacks.size, 4);
		assert.deepEqual(
			resources.filter((r) => r.frames.length === 0).map((r) => r.path),
			[],
		);
		assert.ok(resources.every((r) => r.frames.every((f) => f.file.endsWith(".py"))));
	});

	it("traces a construct through each layer of the call chain", () => {
		const chain = traceConstruct(session.model!, "/Dev/Orders/Api/Handler");
		assert.deepEqual(
			chain.map((f) => path.basename(f.file)),
			["api_service.py", "orders_stack.py", "shop_stage.py", "app.py"],
		);
	});

	it("tells constructs made on one line apart, ids built at runtime included", () => {
		const table = traceConstruct(session.model!, "/Dev/Catalog/ProductsTable");
		assert.equal(path.basename(table[0].file), "catalog_stack.py");
		const [handler] = traceConstruct(session.model!, "/Dev/Orders/Api/Handler");
		assert.deepEqual(constructsAt(session.model!, handler.file, handler.line), [
			"/Dev/Catalog/Api/Handler",
			"/Dev/Orders/Api/Handler",
			"/Prod/Catalog/Api/Handler",
			"/Prod/Orders/Api/Handler",
		]);
	});

	it("answers reach for a file:line", () => {
		const [handler] = traceConstruct(session.model!, "/Dev/Orders/Api/Handler");
		const { resources, stacks } = reachOf(session.model!, handler.file, handler.line);
		assert.equal(stacks.length, 4);
		assert.ok(resources.some((r) => r.type === "AWS::Lambda::Function"));
	});

	it("shows the source line of a Python frame and says editing is not supported", () => {
		const [handler] = traceConstruct(session.model!, "/Dev/Orders/Api/Handler");
		const site = session.source.inspectCallSite(handler);
		assert.match(site.snippet, /lambda_\.Function\(/);
		assert.equal(site.note, PYTHON_EDIT_NOTE);
		assert.deepEqual(site.props, []);
		assert.throws(() => session.source.withValue(handler, "x", "y"), /not supported yet/);
	});

	it("synthesizes again in the warm process, with the same templates as a fresh one", async () => {
		const warm = await session.refresh();
		assert.ok(warm.ok, warm.output);
		assert.equal(warm.warm, true);

		const outdir = path.join(dir, "cold");
		const cold = await synth({ appDir: app, outdir });
		assert.ok(cold.ok, cold.output);
		assert.notEqual(cold.warm, true);
		const templates = (assemblyDir: string) =>
			[...loadAssembly(assemblyDir).stacks.values()].map((s) => fs.readFileSync(s.templateFile, "utf8")).sort();
		assert.deepEqual(templates(session.model!.outdir), templates(outdir));
	});

	it("falls back to a fresh process, with the app's output, when the app fails", async () => {
		const broken = path.join(dir, "broken");
		fs.mkdirSync(broken);
		fs.writeFileSync(path.join(broken, "app.py"), 'print("starting up")\nraise RuntimeError("boom")\n');
		writeCdkJson(broken, "python app.py");
		linkSampleVenv(broken);
		const warm = new WarmSynth(broken);
		const messages: string[] = [];
		const result = await synth({
			appDir: broken,
			outdir: path.join(dir, "broken-out"),
			warm,
			onOutput: (chunk) => messages.push(chunk),
		});
		warm.stop();
		assert.equal(result.ok, false);
		assert.match(result.output, /boom/);
		assert.match(messages.join(""), /starting up/);
		assert.match(messages.join(""), /warm synth failed; trying a fresh process/);
	});
});
