// What the dashboard shows: the data built in core/, and the
// pages' markup, by running the page scripts outside a browser.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import * as vm from "node:vm";
import { buildMap } from "../core/app-map";
import type { StackStatus } from "../core/app-status";
import type { LiveStackDetail } from "../core/aws";
import {
	type AppContext,
	deployCommand,
	driftReportView,
	eventHours,
	eventsView,
	liveStackView,
	localStackView,
	loginCommand,
	outOfSyncView,
	repoRoot,
	shortFile,
	stackLogGroups,
	statusViews,
} from "../core/dashboard";
import type { AssemblyDiff, ResourceChange } from "../core/diff";
import type { DriftReport } from "../core/drift";
import type { StackInfo } from "../core/model";
import { Session } from "../core/session";
import { removeFolder } from "./remove-folder";

const SAMPLE = path.resolve(__dirname, "../../../examples/sample-app");
const MEDIA = path.resolve(__dirname, "../../media");
const ENVIRONMENT = { name: "dev", env: {}, args: [] };

const change = (rest: Partial<ResourceChange> = {}): ResourceChange => ({
	logicalId: "Fn",
	resourceType: "AWS::Lambda::Function",
	action: "UPDATE",
	replacement: false,
	properties: ["MemorySize"],
	...rest,
});
const diffOf = (stacks: Record<string, ResourceChange[]>): AssemblyDiff => ({
	stacks: Object.entries(stacks).map(([stackPath, resources]) => ({
		stackPath,
		displayName: stackPath.slice(1),
		status: "changed",
		resources,
	})),
	totals: { stacks: 0, resources: Object.values(stacks).flat().length, replacements: 0 },
});

describe("deployCommand", () => {
	it("carries the environment's variables, arguments and profile, quoted when needed", () => {
		const environment = { name: "prod", env: { STAGE: "prod eu" }, args: ["-c", "stage=prod"], profile: "shop-prod" };
		assert.equal(
			deployCommand(environment, "Prod/Orders", "linux").text,
			"STAGE='prod eu' npx cdk deploy Prod/Orders --exclusively -c stage=prod --profile shop-prod",
		);
		assert.equal(deployCommand(ENVIRONMENT, "My Stack", "win32").text, "npx cdk deploy 'My Stack' --exclusively");
	});
});

describe("loginCommand", () => {
	it("signs in to the known profile the error is about, else the main one", () => {
		const login = (error: string) => loginCommand(error, ["main", "other"]).text;
		assert.equal(login("Token is expired. Run: aws sso login --profile other"), "aws sso login --profile other");
		assert.equal(login("no AWS credentials found"), "aws sso login --profile main");
		assert.equal(login("expired. Run: aws sso login --profile x; id"), "aws sso login --profile main");
		assert.equal(loginCommand("no AWS credentials found", [undefined]).text, "aws sso login");
	});
});

describe("eventHours", () => {
	it("keeps the window between an hour and two weeks, whatever is asked", () => {
		assert.deepEqual([72, "6", 0, -5, 1e9].map(eventHours), [72, 6, 1, 1, 336]);
		assert.deepEqual(["soon", undefined, Number.NaN, {}].map(eventHours), [24, 24, 24, 24]);
	});
});

describe("short file paths", () => {
	it("are relative to the git root, and whole outside it", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-root-"));
		const appDir = path.join(root, "infra", "app");
		fs.mkdirSync(appDir, { recursive: true });
		fs.mkdirSync(path.join(root, ".git"));
		assert.equal(repoRoot(appDir), root);
		assert.equal(shortFile(root, path.join(appDir, "lib", "a.ts")), "infra/app/lib/a.ts");
		const outside = path.join(path.dirname(root), "b.ts");
		assert.equal(shortFile(root, outside), outside.replace(/\\/g, "/"));
		removeFolder(root);
	});
});

/** The page scripts, loaded the way the webview does but with no document: enough for everything that returns markup. */
function loadPages() {
	const window: Record<string, unknown> = {};
	const context = vm.createContext({ window, console, Intl });
	for (const file of ["common.js", "dashboard-ui.js", "dashboard-charts.js", "dashboard-pages.js"]) {
		new vm.Script(fs.readFileSync(path.join(MEDIA, file), "utf8"), { filename: file }).runInContext(context);
	}
	return (window.cdklens as { dashboard: { page: (state: unknown) => unknown; header: (state: unknown) => unknown } })
		.dashboard;
}

describe("dashboard of the sample app", { timeout: 300_000 }, () => {
	const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-dashboard-"));
	const session = new Session({ appDir: SAMPLE, workDir });
	const pages = loadPages();
	let app: AppContext;
	let orders: StackInfo;
	let status: StackStatus;
	let detail: LiveStackDetail;

	before(async () => {
		assert.ok((await session.refresh()).ok);
		assert.ok(session.model);
		app = { model: session.model, environment: ENVIRONMENT, root: SAMPLE };
		orders = app.model.stacks.get("/Dev/Orders") as StackInfo;
		const lambda = [...app.model.resources.values()].find(
			(r) => r.stackPath === "/Dev/Orders" && r.type === "AWS::Lambda::Function",
		);
		assert.ok(lambda);
		const live = { logicalId: lambda.logicalId, type: lambda.type, constructPath: lambda.path };
		const pending = diffOf({ "/Dev/Orders": [change({ logicalId: lambda.logicalId, constructPath: lambda.path })] });
		status = {
			stackPath: "/Dev/Orders",
			stackName: "Dev-Orders",
			region: "eu-west-1",
			sync: "OutOfSync",
			health: "Degraded",
			reasons: ["alarm <b>x</b> is firing"],
			pending,
			alarms: [],
			services: [],
			warnings: [],
			checkedAt: "",
		};
		detail = {
			stackPath: "/Dev/Orders",
			stackName: "Dev-Orders",
			region: "eu-west-1",
			status: "deployed",
			stackId: "arn:aws:cloudformation:eu-west-1:1:stack/Dev-Orders/1",
			resources: [{ ...live, physicalId: "orders-fn", status: "UPDATE_COMPLETE" }],
			failures: [{ ...live, status: "UPDATE_FAILED", reason: "too <big>" }],
			pending,
			warnings: [],
		};
	});

	after(() => session.dispose());

	/** The page's state, as media/dashboard.js keeps it. */
	const stateOf = (route: object, rest: { aws?: object; synth?: object; info?: object; parts?: object } = {}) => ({
		info: {
			app: "shop",
			synth: { state: "ready", at: new Date().toISOString(), durationMs: 900, mode: "direct", ...rest.synth },
			map: buildMap(app.model),
			environments: [{ name: "dev" }, { name: "prod" }],
			environment: "dev",
			aws: { connected: false, ...rest.aws },
			statuses: [],
			driftChecks: [],
			...rest.info,
		},
		route: { from: "apps", ...route },
		filter: { text: "", sync: "", health: "" },
		eventsHours: 72,
		expanded: new Set(),
		...rest.parts,
	});
	const show = (...args: Parameters<typeof stateOf>) => String(pages.page(stateOf(...args)));

	it("lists a stack's resources with the lines that create them, without AWS", () => {
		const view = localStackView(app, orders);
		assert.equal(view.resources.length, 12);
		assert.ok(view.resources.every((r) => r.source?.file.startsWith("lib/") && r.source.line > 0));
		assert.equal(view.deployCommand.text, "npx cdk deploy Dev/Orders --exclusively");
	});

	it("pins deployed resources, failures and changes to their lines, with console links", () => {
		const view = liveStackView(app, orders, detail);
		for (const item of [view.resources[0], view.failures[0], view.changes?.[0]]) {
			assert.equal(item?.source?.file, "lib/constructs/api-service.ts");
		}
		assert.match(view.resources[0].consoleUrl ?? "", /^https:.*orders-fn/);
		assert.match(view.consoleUrl ?? "", /^https:.*stackinfo/);
		assert.deepEqual(view.logGroups, stackLogGroups(orders, detail.resources));
		assert.equal(view.logGroups.length, 1);
	});

	it("lists only the stacks that are out of sync", () => {
		const synced: StackStatus = { ...status, stackPath: "/Dev/Catalog", sync: "Synced" };
		const [stack, ...others] = outOfSyncView(app, [synced, status]);
		assert.equal(others.length, 0);
		assert.equal(stack.displayName, "Dev/Orders");
		assert.equal(stack.changes[0].service, "lambda");
		const [view] = statusViews([status]);
		assert.equal(view.changes, 1);
		assert.equal("pending" in view, false);
	});

	it("caps deploy events, and pins them to their lines", () => {
		const [resource] = detail.resources;
		const event = {
			...resource,
			time: "2026-01-01",
			stackPath: "/Dev/Orders",
			stackName: "x",
			status: "UPDATE_COMPLETE",
		};
		const view = eventsView(app, Array(600).fill(event));
		assert.equal(view.events.length, 500);
		assert.equal(view.total, 600);
		assert.equal(view.events[0].source?.file, "lib/constructs/api-service.ts");
	});

	it("shows the applications without AWS, and how to connect", () => {
		const markup = show({ page: "apps" });
		assert.match(markup, /6 stacks in 2 stages · 92 resources · 100% traced to source · \d+ source files/);
		assert.match(markup, /Service mix/);
		assert.equal(markup.match(/data-card/g)?.length, 6);
		assert.match(markup, /Connect to AWS/);
		assert.doesNotMatch(markup, /Checking|data-act="filter"/);
	});

	it("says why AWS can't be read and how to sign in, and keeps the last answers", () => {
		const aws = { error: "Token is <expired>", login: { text: "aws sso login --profile x" } };
		const markup = show({ page: "apps" }, { aws, info: { statuses: statusViews([status]) } });
		assert.match(markup, /Token is &lt;expired&gt;/);
		assert.match(markup, /data-text="aws sso login --profile x"/);
		assert.match(markup, /Degraded/);
	});

	it("shows a stack from the code alone, then with what AWS says, escaped", () => {
		const route = { page: "stack", stack: "/Dev/Orders" };
		const code = { value: localStackView(app, orders) };
		const offline = show(route, { parts: { stack: { path: "/Dev/Orders", code } } });
		assert.match(offline, /12 in the code/);
		assert.match(offline, /Used by/);

		const live = { value: liveStackView(app, orders, detail) };
		const parts = { stack: { path: "/Dev/Orders", code, live, logGroup: live.value.logGroups[0] } };
		const online = show(route, { aws: { connected: true }, info: { statuses: statusViews([status]) }, parts });
		assert.match(online, /Why degraded/);
		assert.match(online, /alarm &lt;b&gt;x&lt;\/b&gt; is firing/);
		assert.match(online, /too &lt;big&gt;/);
		assert.match(online, /Load last hour/);
		assert.doesNotMatch(online, /<big>|undefined|\[object/);
	});

	it("shows drift apart from sync, pinned to its line, escaped", () => {
		const route = { page: "stack", stack: "/Dev/Orders" };
		const report: DriftReport = {
			status: "Drifted",
			checkedAt: "2026-01-02T00:00:00.000Z",
			resources: [
				{
					logicalId: detail.resources[0].logicalId,
					type: "AWS::Lambda::Function",
					deleted: false,
					properties: [
						{ path: "/Description", expected: undefined, actual: "<img src=x>" },
						{ path: "/Environment", expected: "a".repeat(900), actual: "b" },
					],
				},
			],
			compared: 4,
			notCompared: ["Custom::A", "Custom::A", "AWS::X::Y"],
			warnings: ["no permission for <x>"],
		};
		const view = driftReportView(app, orders, report);
		assert.equal(view.resources[0].source?.file, "lib/constructs/api-service.ts");
		assert.equal(view.resources[0].properties[1].expected?.length, 501);

		const old = { status: "NotChecked" as const };
		const synced: StackStatus = { ...status, sync: "Synced", health: "Healthy", drift: old };
		const statuses = statusViews([synced], new Map([["/Dev/Orders", report]]));
		assert.equal(statuses[0].drift?.status, "Drifted");
		const stack = { path: "/Dev/Orders", code: { value: localStackView(app, orders) }, drift: { value: view } };
		const page = (info: object) =>
			show(route, { aws: { connected: true }, info: { statuses, ...info }, parts: { stack } });
		const markup = page({});
		assert.match(markup, /Synced/);
		assert.match(markup, /Drifted/);
		assert.match(markup, /&lt;img src=x&gt;/);
		assert.match(markup, /not set/);
		assert.match(markup, /4 resources compared/);
		assert.match(markup, /Custom::A \(2\), AWS::X::Y">3 not compared/);
		assert.match(markup, /no permission for &lt;x&gt;/);
		assert.doesNotMatch(markup, /<img|undefined|\[object/);
		assert.match(page({ driftChecks: ["/Dev/Orders"] }), /disabled[^>]*>.*Checking drift/s);

		const cards = show({ page: "apps" }, { aws: { connected: true }, info: { statuses } });
		assert.match(cards, /stack-card warning/);
	});

	it("says when the last drift check is older than the last deploy", () => {
		const drift = { status: "InSync" as const, checkedAt: "2026-01-01T00:00:00.000Z" };
		const [view] = statusViews([{ ...status, drift, lastUpdated: "2026-01-02T00:00:00.000Z" }]);
		assert.equal(view.drift?.beforeDeploy, true);
	});

	it("shows a failed synth with its error, over the last good one when there is one", () => {
		const synth = { state: "failed", error: "Error: no <stage>" };
		const over = show({ page: "apps" }, { synth });
		assert.match(over, /no &lt;stage&gt;/);
		assert.match(over, /data-act="resynthesize"/);
		assert.match(over, /data-card/);
		assert.match(show({ page: "apps" }, { synth, info: { map: undefined } }), /no &lt;stage&gt;/);
	});

	it("warns when nothing traced to code, and says when a stack left the app", () => {
		assert.match(show({ page: "apps" }, { info: { untraced: "Update aws-cdk-lib" } }), /Update aws-cdk-lib/);
		assert.match(show({ page: "stack", stack: "/Gone" }), /Not in this synth/);
	});

	it("starts a long table with its first rows, and says how many events are left out", () => {
		const [resource] = detail.resources;
		const event = {
			...resource,
			time: "2026-01-01",
			stackPath: "/Dev/Orders",
			stackName: "x",
			status: "UPDATE_COMPLETE",
		};
		const events = { value: { ...eventsView(app, Array(1800).fill(event)), skipped: [] } };
		const rowsOf = (expanded: string[]) =>
			show({ page: "events" }, { aws: { connected: true }, parts: { events, expanded: new Set(expanded) } });
		assert.equal(rowsOf([]).match(/update complete/g)?.length, 100);
		assert.match(rowsOf([]), /Showing the latest 500 of 1800 events/);
		assert.match(rowsOf([]), /Show 400 more/);
		assert.equal(rowsOf(["events"]).match(/update complete/g)?.length, 500);
	});

	it("says why there is no deploy command", () => {
		const route = { page: "stack", stack: "/Dev/Orders" };
		const unsafe = { ...app, environment: { ...ENVIRONMENT, env: { STAGE: "dev\nid" } } };
		const stack = {
			path: "/Dev/Orders",
			code: { value: localStackView(unsafe, orders) },
			live: { value: liveStackView(unsafe, orders, detail) },
		};
		const markup = show(route, { aws: { connected: true }, parts: { stack } });
		assert.match(markup, /No command to copy/);
		assert.doesNotMatch(markup, /cdk deploy/);
	});

	it("marks the current environment and page in the header", () => {
		const markup = String(pages.header(stateOf({ page: "events" })));
		assert.match(markup, /data-name="dev" aria-pressed="true"/);
		assert.match(markup, /data-page="events" aria-current="page"/);
	});
});

describe("page scripts", () => {
	it("all parse", () => {
		for (const file of fs.readdirSync(MEDIA).filter((f) => f.endsWith(".js"))) {
			assert.doesNotThrow(
				() => new vm.Script(fs.readFileSync(path.join(MEDIA, file), "utf8"), { filename: file }),
				file,
			);
		}
	});
});
