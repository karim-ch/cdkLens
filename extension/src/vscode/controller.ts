// Owns the session for the CDK app being inspected: which app it is, when to
// resynthesize, and the status bar. Everything else listens to its events.

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { diffAssemblies } from "../core/diff";
import { looksLikeMissingEnvironment, synthEnv } from "../core/environments";
import type { AssemblyModel } from "../core/model";
import { notPutBackMessage } from "../core/pending-edit";
import { Session } from "../core/session";
import { findCdkApps, type SynthMode, untracedMessage } from "../core/synth";
import type { Environments } from "./environments";
import type { SaveImpact } from "./save-guard";

export type State = "idle" | "synthesizing" | "ready" | "stale" | "failed" | "no-app" | "pick-app";

const STATUS_BAR: Record<State, { text: string; tooltip: string }> = {
	idle: { text: "$(telescope) cdkLens", tooltip: "Click to synthesize" },
	synthesizing: { text: "$(sync~spin) cdkLens: synthesizing", tooltip: "Synthesizing" },
	ready: { text: "$(telescope) cdkLens", tooltip: "Up to date. Click to resynthesize." },
	stale: { text: "$(warning) cdkLens: stale", tooltip: "Source changed since the last synth. Click to resynthesize." },
	failed: { text: "$(error) cdkLens: synth failed", tooltip: "Click to retry. The cdkLens output has the details." },
	"no-app": { text: "$(telescope) cdkLens: no CDK app", tooltip: "No cdk.json found in this workspace" },
	"pick-app": { text: "$(telescope) cdkLens: choose an app", tooltip: "Several CDK apps found. Click to choose one." },
};

export interface SynthReport {
	/** When it finished, ISO. */
	at: string;
	durationMs: number;
	mode: SynthMode;
	/** The app's output, only when it failed. */
	error?: string;
}

/** How long after cdkLens writes a file its own save event is ignored. */
const OWN_WRITE_GRACE_MS = 2000;
/** Saves in quick succession (format on save, save all) trigger one synth. */
const SAVE_DEBOUNCE_MS = 1500;

export class Controller implements vscode.Disposable {
	session?: Session;
	state: State = "idle";
	/** How the last synth went. */
	lastSynth?: SynthReport;
	readonly output = vscode.window.createOutputChannel("cdkLens");

	private readonly modelChanged = new vscode.EventEmitter<AssemblyModel | undefined>();
	readonly onDidChangeModel = this.modelChanged.event;
	private readonly stateChanged = new vscode.EventEmitter<State>();
	readonly onDidChangeState = this.stateChanged.event;
	private readonly savedWithImpact = new vscode.EventEmitter<SaveImpact>();
	/** A save-triggered synth changed resources. */
	readonly onDidSaveImpact = this.savedWithImpact.event;

	private readonly statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
	private readonly disposables: vscode.Disposable[] = [];
	private savedFiles = new Set<string>();
	private toldUnsupported = false;
	private toldUntraced = false;
	private saveTimer?: NodeJS.Timeout;
	private ignoreSavesUntil = 0;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly environments: Environments,
	) {
		this.statusBar.command = "cdkLens.refresh";
		this.statusBar.show();
		this.disposables.push(
			this.modelChanged,
			this.stateChanged,
			this.savedWithImpact,
			this.output,
			this.statusBar,
			vscode.workspace.onDidSaveTextDocument((document) => this.onSave(document)),
			environments.onDidChange(() => void this.switchEnvironment()),
			vscode.workspace.onDidChangeConfiguration((event) => {
				// Only a different app or different synth settings need a new session.
				if (event.affectsConfiguration("cdkLens.appPath") || event.affectsConfiguration("cdkLens.synth")) {
					void this.selectApp();
				} else if (event.affectsConfiguration("cdkLens")) {
					this.stateChanged.fire(this.state);
				}
			}),
		);
		this.updateStatusBar();
	}

	get model(): AssemblyModel | undefined {
		return this.session?.model;
	}

	get appDir(): string | undefined {
		return this.session?.opts.appDir;
	}

	/**
	 * Settles on one app: the configured one, the only one in the workspace, the
	 * one chosen last time, or (only when asked) the user's pick. Startup never
	 * blocks on a picker; with several apps it says so and waits.
	 */
	async selectApp(askUser = false): Promise<void> {
		const apps = vscode.workspace.workspaceFolders?.flatMap((folder) => findCdkApps(folder.uri.fsPath)) ?? [];
		const remembered = this.context.workspaceState.get<string>("cdkLens.appDir");

		let appDir = askUser ? undefined : this.configuredApp();
		if (!appDir && apps.length === 1) appDir = apps[0];
		if (!appDir && apps.length > 1) {
			if (askUser) appDir = await this.pickApp(apps);
			else if (remembered && apps.includes(remembered)) appDir = remembered;
			else return this.waitForPick(apps.length);
		}

		if (!appDir) {
			this.session = undefined;
			this.setState("no-app");
			this.modelChanged.fire(undefined);
			return;
		}
		await this.context.workspaceState.update("cdkLens.appDir", appDir);
		this.openSession(appDir);
		if (askUser || vscode.workspace.getConfiguration("cdkLens").get<boolean>("synthOnStartup", true)) {
			await this.refresh();
		}
	}

	/** Synthesizes the app. With reason "save", also reports what the save changed. */
	async refresh(reason: "save" | "manual" = "manual"): Promise<boolean> {
		if (!this.session) {
			await this.selectApp(this.state === "pick-app");
			return Boolean(this.model);
		}
		if (this.session.isBusy) return false;
		// Detected environments and none is safe to start on: ask, never guess prod.
		if (this.environments.needsChoice) {
			void this.environments.choose();
			return false;
		}

		const session = this.session;
		const before = this.model;
		const modeBefore = session.mode;
		const savedFiles = [...this.savedFiles];
		this.savedFiles.clear();

		this.setState("synthesizing");
		this.output.appendLine(`\n[cdkLens] synthesizing ${session.opts.appDir}`);
		const result = await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Window, title: "cdkLens: synthesizing" },
			() => session.refresh(),
		);

		this.lastSynth = {
			at: new Date().toISOString(),
			durationMs: result.durationMs,
			mode: session.mode,
			error: result.ok ? undefined : result.output,
		};
		if (!result.ok) {
			this.setState("failed");
			if (!result.unsupported) void this.reportSynthFailure(result.output);
			else if (!this.toldUnsupported) {
				// Once is enough: every save would repeat it.
				this.toldUnsupported = true;
				void vscode.window.showInformationMessage(result.output.trim());
			}
			return false;
		}

		this.output.appendLine(`[cdkLens] done in ${(result.durationMs / 1000).toFixed(1)}s`);
		this.setState("ready");
		this.modelChanged.fire(this.model);
		this.warnIfUntraced(session);

		// Two synths only compare cleanly when they ran the same way.
		const after = this.model;
		if (reason === "save" && before && after && session.mode === modeBefore) {
			const diff = diffAssemblies(before, after);
			if (diff.totals.resources > 0) this.savedWithImpact.fire({ diff, files: savedFiles, before, after });
		}
		return true;
	}

	/** Once per session: resources exist but none traced to code. */
	private warnIfUntraced(session: Session) {
		const untraced = untracedMessage(session.opts.appDir, session.model);
		if (!untraced || this.toldUntraced) return;
		this.toldUntraced = true;
		this.output.appendLine(`[cdkLens] ${untraced}`);
		void vscode.window.showWarningMessage(`cdkLens: ${untraced}`);
	}

	/** A different environment is another synth: new session, new model. */
	private async switchEnvironment() {
		const appDir = this.appDir;
		if (!appDir) return;
		this.openSession(appDir);
		this.modelChanged.fire(undefined);
		await this.refresh();
	}

	/** Call around every file write cdkLens makes, so its own saves don't look like the user's. */
	markOwnWrite() {
		this.ignoreSavesUntil = Date.now() + OWN_WRITE_GRACE_MS;
	}

	/** After an applied edit, the session already holds the new model. */
	modelReplaced() {
		this.setState("ready");
		this.modelChanged.fire(this.model);
	}

	dispose() {
		// Closing the window mid-preview must not leave the previewed value behind.
		this.session?.dispose();
		clearTimeout(this.saveTimer);
		for (const d of this.disposables) d.dispose();
	}

	private configuredApp(): string | undefined {
		const configured = vscode.workspace.getConfiguration("cdkLens").get<string>("appPath");
		if (!configured) return undefined;
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
		const appDir = path.resolve(root, configured);
		if (fs.existsSync(path.join(appDir, "cdk.json"))) return appDir;
		void vscode.window.showWarningMessage(`cdkLens: cdkLens.appPath points to ${appDir}, which has no cdk.json.`);
		return undefined;
	}

	private waitForPick(count: number) {
		this.session = undefined;
		this.setState("pick-app");
		this.modelChanged.fire(undefined);
		void vscode.window
			.showInformationMessage(
				`cdkLens found ${count} CDK apps in this workspace. Which one should it inspect?`,
				"Choose…",
			)
			.then((choice) => choice && this.selectApp(true));
	}

	private async pickApp(apps: string[]): Promise<string | undefined> {
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
		const picked = await vscode.window.showQuickPick(
			apps.map((appDir) => ({
				label: path.relative(root, appDir) || path.basename(appDir),
				description: appDir,
				appDir,
			})),
			{ placeHolder: "Which CDK app should cdkLens inspect?" },
		);
		return picked?.appDir;
	}

	private openSession(appDir: string) {
		this.session?.dispose();
		this.environments.load(appDir);
		const environment = this.environments.selected;
		const config = vscode.workspace.getConfiguration("cdkLens");
		const storage = this.context.storageUri ?? this.context.globalStorageUri;
		// One scratch folder per app, named after its path.
		const folder = Buffer.from(appDir).toString("base64url").slice(-40);
		this.session = new Session({
			appDir,
			workDir: path.join(storage.fsPath, "assemblies", folder),
			journalDir: path.join(storage.fsPath, "edits"),
			command: config.get<string>("synth.command") || undefined,
			extraArgs: environment.args,
			env: synthEnv(environment),
			onOutput: (chunk) => this.output.append(chunk),
		});
		this.recoverEdits(this.session);
		this.setState("idle");
	}

	/** An edit left in the source by a window that died is taken back before anything is synthesized. */
	private recoverEdits(session: Session) {
		for (const { file, restored } of session.recover()) {
			const message = restored
				? `cdkLens was interrupted during an edit and has now put ${file} back.`
				: notPutBackMessage(file);
			this.output.appendLine(`[cdkLens] ${message}`);
			void vscode.window.showWarningMessage(message);
		}
	}

	private async reportSynthFailure(output: string) {
		// The error may list the environments (and the code names how to select one): use them and resynth.
		if (this.environments.refineFromError(output)) return;
		const reason = appErrorIn(output);
		const wantsEnvironment = looksLikeMissingEnvironment(reason ?? "") && this.environments.source === "default";
		const choice = await vscode.window.showErrorMessage(
			`cdkLens: synth failed${reason ? `: ${reason}` : "."} If your app needs environment variables or context, set them in cdkLens.synth.env or cdkLens.synth.args.`,
			...(wantsEnvironment ? ["Choose environment…"] : []),
			"Synth Settings",
			"Show Output",
		);
		if (choice === "Choose environment…") void this.environments.chooseFromError(output);
		if (choice === "Show Output") this.output.show();
		if (choice === "Synth Settings")
			void vscode.commands.executeCommand("workbench.action.openSettings", "cdkLens.synth");
	}

	private onSave(document: vscode.TextDocument) {
		if (!this.appDir || Date.now() < this.ignoreSavesUntil || this.session?.isBusy) return;
		if (!/\.(ts|js|mjs|cjs|json|py)$/.test(document.fileName)) return;
		if (/[\\/](node_modules|cdk\.out|\.venv|venv|__pycache__|site-packages)[\\/]/.test(document.fileName)) return;

		if (this.state === "ready") this.setState("stale");
		if (!vscode.workspace.getConfiguration("cdkLens").get<boolean>("refreshOnSave", true)) return;
		this.savedFiles.add(document.fileName);
		clearTimeout(this.saveTimer);
		this.saveTimer = setTimeout(() => void this.refresh("save"), SAVE_DEBOUNCE_MS);
	}

	private setState(state: State) {
		this.state = state;
		this.updateStatusBar();
		this.stateChanged.fire(state);
	}

	private updateStatusBar() {
		const { text, tooltip } = STATUS_BAR[this.state];
		const model = this.model;
		const app = this.appDir ? path.basename(this.appDir) : "";
		this.statusBar.text =
			this.state === "ready" && model
				? `${text}: ${model.stacks.size} stacks · ${model.resources.size} resources`
				: text;
		this.statusBar.tooltip = app ? `${app}: ${tooltip}` : tooltip;
		void vscode.commands.executeCommand("setContext", "cdkLens.state", this.state);
	}
}

/** The app's own error message in synth output, e.g. "Error: No deployment environment found". */
function appErrorIn(output: string): string | undefined {
	const line = output
		.split(/\r?\n/)
		.map((l) => l.trim())
		.find((l) => /^\w*Error:\s/.test(l));
	const message = line?.replace(/^\w*Error:\s*/, "");
	return message && message.length > 220 ? `${message.slice(0, 217)}...` : message;
}
