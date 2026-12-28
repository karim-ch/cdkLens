// The dashboard: every stack of the app at a glance, what is out of sync, recent
// deploys, and one stack in depth. The page asks with requests, all answered by
// the handler table below; the extension pushes a new state when something moved.

import * as path from "node:path";
import * as vscode from "vscode";
import { type AppMap, buildMap } from "../core/app-map";
import { findNode } from "../core/assembly";
import { explainAwsError } from "../core/aws";
import {
	type AppContext,
	driftReportView,
	eventHours,
	eventsView,
	liveStackView,
	localStackView,
	loginCommand,
	outOfSyncView,
	repoRoot,
	stackLogGroups,
	statusViews,
} from "../core/dashboard";
import { untracedMessage } from "../core/synth";
import { traceConstruct } from "../core/trace";
import type { Controller } from "./controller";
import type { Environments } from "./environments";
import { openAt, openWebPage } from "./inspector";
import type { LiveService } from "./live";
import { webviewHtml } from "./webview";

const SCRIPTS = ["dashboard-ui.js", "dashboard-charts.js", "dashboard-pages.js", "dashboard.js"];
/** Several things often change together; the page gets one state for all of them. */
const PUSH_MS = 100;
/** A sweep moves many times a second, and each state redraws every card. */
const PROGRESS_MS = 500;
const LOG_LIMIT = 200;

type Params = Record<string, unknown>;

export type Answer = { type: "response"; id: unknown; result?: unknown; error?: string };

/** The current model with what is worked out from it once: the map takes a while on a large app. */
interface App extends AppContext {
	map: AppMap;
	untraced?: string;
}

export class Dashboard implements vscode.Disposable {
	private panel?: vscode.WebviewPanel;
	/** The page has loaded and listens. */
	ready = false;
	private app?: App;
	/** Goes up with every new model, so the page knows its details are old. */
	private revision = 0;
	/** The stack to open once the page listens. */
	private openStack?: string;
	private pushTimer?: NodeJS.Timeout;
	private progressTimer?: NodeJS.Timeout;
	/** The map the page has. It is large, so it is sent again only when it changed. */
	private sentMap?: AppMap;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly controller: Controller,
		private readonly environments: Environments,
		private readonly iconServices: string[],
		private readonly live: LiveService,
	) {
		const pushSoon = () => this.pushSoon();
		this.disposables.push(
			controller.onDidChangeModel(pushSoon),
			controller.onDidChangeState(pushSoon),
			environments.onDidChange(pushSoon),
			live.onDidChange(pushSoon),
			live.onDidProgress(() => {
				this.progressTimer ??= setTimeout(() => this.push(), PROGRESS_MS);
			}),
		);
	}

	/** Opens the dashboard, on one stack when given its path. */
	show(stackPath?: unknown) {
		if (typeof stackPath === "string" && this.controller.model?.stacks.has(stackPath)) this.openStack = stackPath;
		if (this.panel) this.panel.reveal();
		else this.createPanel();
		this.push();
	}

	dispose() {
		this.clearTimers();
		this.panel?.dispose();
		for (const d of this.disposables) d.dispose();
	}

	/**
	 * Answers one message from the page, or nothing when it isn't a request. The page
	 * shows text from AWS and from the app, so what it sends is checked, never trusted.
	 */
	async answer(message: unknown): Promise<Answer | undefined> {
		if (!isRecord(message) || message.type !== "request") return undefined;
		const { id, method } = message;
		try {
			if (typeof method !== "string" || !Object.hasOwn(this.handlers, method)) throw new Error("Unknown request.");
			const result = await this.handlers[method](isRecord(message.params) ? message.params : {});
			return { type: "response", id, result };
		} catch (err) {
			return { type: "response", id, error: explainAwsError(err) };
		}
	}

	private readonly handlers: Record<string, (params: Params) => unknown> = {
		ready: () => {
			this.ready = true;
			this.sentMap = undefined;
			this.push();
		},

		// ---- Actions ----

		resynthesize: async () => void (await this.controller.refresh()),
		chooseApp: () => this.controller.selectApp(true),
		chooseEnvironment: () => this.environments.choose(),
		selectEnvironment: ({ name }) => {
			const environment = this.environments.environments.find((e) => e.name === name);
			if (!environment) throw new Error("No such environment.");
			return this.environments.select(environment.name);
		},
		// Always signs in again, so new credentials are picked up. The check follows, being due.
		checkAws: () => this.live.connect({ quiet: true }),
		inspect: async (params) => {
			await vscode.commands.executeCommand("cdkLens.inspect", this.constructIn(params));
		},
		openSource: async (params) => {
			const [frame] = traceConstruct(this.currentApp().model, this.constructIn(params));
			if (!frame) throw new Error("This was created entirely inside a library.");
			await openAt(frame.file, frame.line, frame.column);
		},
		openConsole: ({ url }) => openWebPage(url),

		// Answers at once: the state says which stacks are being checked, and "drift" has the result.
		checkDrift: (params) => this.live.checkDrift(this.currentApp().model, this.stackIn(params)),

		// ---- Data from the synth and the last sweep ----

		stack: (params) => localStackView(this.currentApp(), this.stackIn(params)),
		outOfSync: () => outOfSyncView(this.currentApp(), this.live.check.statuses.values()),

		drift: (params) => {
			const stack = this.stackIn(params);
			const { errors, reports } = this.live.drift;
			const error = errors.get(stack.path);
			if (error) throw new Error(error);
			const report = reports.get(stack.path);
			return report && driftReportView(this.currentApp(), stack, report);
		},

		// ---- Data asked from AWS ----

		liveStack: async (params) => {
			const app = this.currentApp();
			const stack = this.stackIn(params);
			return liveStackView(app, stack, await this.fromAws(this.live.detail(app.model, stack)));
		},
		metrics: async (params) => {
			const detail = await this.fromAws(this.live.detail(this.currentApp().model, this.stackIn(params)));
			return this.fromAws(this.live.metrics(detail));
		},
		logs: async (params) => {
			const stack = this.stackIn(params);
			const detail = await this.fromAws(this.live.detail(this.currentApp().model, stack));
			const group = stackLogGroups(stack, detail.resources).find((name) => name === params.group);
			if (!group) throw new Error("That log group doesn't belong to this stack.");
			return this.fromAws(this.live.recentLogs(detail.region, group, detail.account, LOG_LIMIT));
		},
		events: async ({ hours }) => {
			const app = this.currentApp();
			const { events, skipped } = await this.fromAws(this.live.deployEvents(app.model, eventHours(hours)));
			return { ...eventsView(app, events), skipped };
		},
	};

	private currentApp(): App {
		const model = this.controller.model;
		const appDir = this.controller.appDir;
		if (!model || !appDir) throw new Error("The app hasn't been synthesized yet.");
		if (this.app?.model !== model) {
			this.revision++;
			this.app = {
				model,
				environment: this.environments.selected,
				root: repoRoot(appDir),
				map: buildMap(model),
				untraced: untracedMessage(appDir, model),
			};
		}
		return this.app;
	}

	private stackIn({ path }: Params) {
		const stack = this.currentApp().model.stacks.get(String(path));
		if (!stack) throw new Error("No such stack in this synth.");
		return stack;
	}

	private constructIn({ path }: Params): string {
		const node = findNode(this.currentApp().model.root, String(path));
		if (!node) throw new Error("No such construct in this synth.");
		return node.path;
	}

	/** An answer from AWS. Refused when the app or the environment changed while waiting for it. */
	private async fromAws<T>(answer: Promise<T> | undefined): Promise<T> {
		if (!answer) throw new Error("Not connected to AWS.");
		const { model } = this.controller;
		const value = await answer;
		if (this.controller.model !== model) throw new Error("The app changed while AWS was answering.");
		return value;
	}

	private createPanel() {
		const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
		const panel = vscode.window.createWebviewPanel("cdkLens.dashboard", "cdkLens: Dashboard", vscode.ViewColumn.One, {
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: [media],
		});
		this.panel = panel;
		this.ready = false;
		panel.iconPath = vscode.Uri.joinPath(media, "cdklens.svg");
		panel.onDidDispose(() => (this.panel = undefined));
		panel.onDidChangeViewState(() => this.push());
		panel.webview.onDidReceiveMessage(async (message) => {
			const answer = await this.answer(message);
			// The panel may have been closed meanwhile.
			if (answer && this.panel === panel) void panel.webview.postMessage(answer);
		});
		panel.webview.html = webviewHtml(panel.webview, this.context.extensionUri, "dashboard", this.iconServices, SCRIPTS);
	}

	private pushSoon() {
		this.pushTimer ??= setTimeout(() => this.push(), PUSH_MS);
	}

	private clearTimers() {
		clearTimeout(this.pushTimer);
		clearTimeout(this.progressTimer);
		this.pushTimer = this.progressTimer = undefined;
	}

	/** Sends the state and starts a sweep if one is due. A hidden dashboard does neither, so saves cost no AWS calls. */
	private push() {
		this.clearTimers();
		if (!this.ready || !this.panel?.visible) return;
		void this.panel.webview.postMessage(this.state());
		if (this.openStack) void this.panel.webview.postMessage({ type: "open", stack: this.openStack });
		this.openStack = undefined;

		const model = this.controller.model;
		// While synthesizing, the model is about to be replaced and the sweep would start over.
		const due = this.live.connected && this.live.check.checked !== model && this.controller.state !== "synthesizing";
		if (model && due) void this.live.checkStacks(model);
	}

	private state() {
		const { controller, environments, live } = this;
		const app = controller.model && this.currentApp();
		const sameMap = app?.map === this.sentMap;
		this.sentMap = app?.map;
		return {
			type: "state",
			app: controller.appDir && path.basename(controller.appDir),
			revision: this.revision,
			synth: { state: controller.state, ...controller.lastSynth },
			sameMap,
			map: sameMap ? undefined : app?.map,
			untraced: app?.untraced,
			environments: environments.environments.map(({ name, profile, region }) => ({ name, profile, region })),
			environment: environments.needsChoice ? undefined : environments.selected.name,
			environmentsNote: environments.describeSource(),
			aws: {
				connected: live.connected,
				connecting: live.connecting,
				checking: live.check.progress,
				identity: live.identity,
				profile: live.profile,
				error: live.error,
				login: live.error && loginCommand(live.error, live.profiles),
			},
			statuses: statusViews(live.check.statuses.values(), live.drift.reports),
			driftChecks: live.drift.running,
			driftsFinished: live.drift.finished,
		};
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}
