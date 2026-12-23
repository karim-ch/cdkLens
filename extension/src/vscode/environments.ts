// The environment cdkLens is looking at (dev, staging, prod…): where the list
// comes from, which one is selected, the status bar switcher, and writing a
// first cdklens.config.json from the AWS profiles on this machine.

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
	CONFIG_FILE,
	type Environment,
	type EnvironmentSettings,
	type EnvironmentSource,
	findConfig,
	loadConfig,
	looksLikeMissingEnvironment,
} from "../core/environments";
import {
	type InferredEnvironments,
	inferEnvironments,
	inferredEnvironments,
	safeDefault,
	stageNamesFor,
} from "../core/infer-environments";
import { accountProfilesFor, awsProfiles } from "../core/profiles";
import {
	describeSelector,
	environmentsFor,
	type StageSelector,
	scanStageSelector,
	selectorFromError,
} from "../core/stage-selector";

const README = "https://github.com/karim-ch/cdkLens#environments-and-aws-profiles";

export class Environments implements vscode.Disposable {
	environments: Environment[] = [{ name: "default", env: {}, args: [] }];
	accounts: Record<string, string> = {};
	source: EnvironmentSource = "default";
	/** Detected environments, but no safe one to start with: wait for the user to pick. */
	needsChoice = false;

	private appDir?: string;
	private inferred?: InferredEnvironments;
	/** What failed synths taught, per app: a new session reads the code again, which alone doesn't say it. */
	private readonly learned = new Map<string, InferredEnvironments>();
	/** Output of the last synth that failed for want of an environment. */
	private lastError?: string;
	private selectedName?: string;
	private signature = "";
	private readonly changed = new vscode.EventEmitter<Environment>();
	/** The selected environment was switched or redefined. */
	readonly onDidChange = this.changed.event;
	private readonly statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
	private readonly disposables: vscode.Disposable[] = [];

	constructor(private readonly context: vscode.ExtensionContext) {
		this.statusBar.command = "cdkLens.selectEnvironment";
		const watcher = vscode.workspace.createFileSystemWatcher(`**/${CONFIG_FILE}`);
		const reload = () => this.reload(true);
		this.disposables.push(
			this.changed,
			this.statusBar,
			watcher,
			watcher.onDidCreate(reload),
			watcher.onDidChange(reload),
			watcher.onDidDelete(reload),
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration("cdkLens.environments") || event.affectsConfiguration("cdkLens.aws")) reload();
			}),
		);
	}

	get selected(): Environment {
		return this.environments.find((e) => e.name === this.selectedName) ?? this.environments[0];
	}

	/** Account -> profile for the selected environment. */
	accountProfiles(): Record<string, string> {
		return accountProfilesFor(this.selected, this.accounts, awsProfiles());
	}

	/** Reads the environments for this app. Does not announce a change; the caller is about to use them. */
	load(appDir: string) {
		this.appDir = appDir;
		this.inferred =
			inferEnvironments(appDir, { profiles: awsProfiles() }) ?? this.learned.get(appDir) ?? this.chosenSelector(appDir);
		this.reload(false);
	}

	/** The command: pick an environment, add one, or share the list. */
	async choose() {
		if (this.source === "default") {
			if (this.lastError) return this.chooseFromError(this.lastError);
			return this.offerSetup();
		}
		const detected = this.source === "detected";
		const actions: (vscode.QuickPickItem & { action?: "add" | "share" })[] = [
			{ label: "", kind: vscode.QuickPickItemKind.Separator },
			{ label: "$(add) Add environment…", description: "Another name your app accepts", action: "add" },
			{ label: "$(organization) Share with your team…", description: `Write ${CONFIG_FILE}`, action: "share" },
		];
		const picked = await vscode.window.showQuickPick(
			[
				...this.environments.map((e) => ({
					label: e.name,
					description: [e.profile, e.region].filter(Boolean).join(" · "),
					detail: e.name === this.selected.name && !this.needsChoice ? "Current" : undefined,
					name: e.name,
				})),
				...(detected ? actions : []),
			],
			{ placeHolder: this.describeSource() ?? "Which environment should cdkLens use?" },
		);
		if (!picked) return;
		if ("action" in picked && picked.action === "add") return this.add();
		if ("action" in picked && picked.action === "share") return this.share();
		if ("name" in picked) await this.select(picked.name);
	}

	/** Where the list came from, for tooltips and the picker. */
	describeSource(): string | undefined {
		if (this.source === "detected" && this.inferred) return `Detected from ${describeSelector(this.inferred.selector)}`;
		if (this.source === "file") return `From ${CONFIG_FILE}`;
		if (this.source === "settings") return "From the cdkLens.environments setting";
		return undefined;
	}

	async select(name: string) {
		if (!this.appDir || !this.environments.some((e) => e.name === name)) return;
		if (name === this.selected.name && !this.needsChoice) return;
		await this.context.workspaceState.update(this.stateKey(this.appDir), name);
		this.reload(true);
	}

	/** Adds a name the app accepts, remembered for this user and this app, and switches to it. */
	async add() {
		if (!this.appDir || !this.inferred) return;
		const name = (
			await vscode.window.showInputBox({
				prompt: `Environment name (set through ${describeSelector(this.inferred.selector)})`,
				validateInput: (value) =>
					/^[w.-]+$/.test(value.trim()) ? undefined : "Letters, digits, dots, dashes and underscores.",
			})
		)?.trim();
		if (!name) return;
		const extras = this.extras(this.appDir);
		if (!extras.includes(name))
			await this.context.workspaceState.update(this.extrasKey(this.appDir), [...extras, name]);
		await this.context.workspaceState.update(this.stateKey(this.appDir), name);
		this.reload(true);
	}

	/**
	 * A synth failed for want of an environment and none was detected. Takes the
	 * names the error lists, if any, and the unambiguous cases as they are.
	 * Returns true when environments were found and the caller should resynth.
	 */
	refineFromError(output: string): boolean {
		if (!this.appDir || this.source !== "default") return false;
		this.lastError = looksLikeMissingEnvironment(output) ? output : undefined;
		this.inferred = inferEnvironments(this.appDir, { errorText: output, profiles: awsProfiles() });
		if (!this.inferred) return false;
		this.learned.set(this.appDir, this.inferred);
		this.reload(true);
		return true;
	}

	/** Asks which environment the app wants: names found in the error, the code and AWS profiles, or typed in. */
	async chooseFromError(output: string) {
		const appDir = this.appDir;
		if (!appDir) return;
		const selector = selectorFromError(output) ?? scanStageSelector(appDir) ?? (await this.askSelector());
		if (!selector) return;
		const found = stageNamesFor(appDir, selector, { errorText: output, profiles: awsProfiles() })?.names ?? [];
		const other = "Other…";
		const picked =
			found.length > 0
				? await vscode.window.showQuickPick([...found, other], {
						placeHolder: `Which environment? Your app reads it from ${describeSelector(selector)}`,
					})
				: other;
		if (!picked) return;
		const name = picked === other ? (await vscode.window.showInputBox({ prompt: "Environment name" }))?.trim() : picked;
		if (!name) return;
		await this.context.workspaceState.update(this.selectorKey(appDir), selector);
		await this.context.workspaceState.update(this.extrasKey(appDir), [...new Set([...this.extras(appDir), name])]);
		await this.context.workspaceState.update(this.stateKey(appDir), name);
		this.load(appDir);
		this.reload(true);
	}

	/** Writes a cdklens.config.json next to cdk.json from the current list, so the team gets the same switcher. */
	async share() {
		if (!this.appDir) return;
		const existing = findConfig(this.appDir);
		if (existing) return this.open(existing, `cdkLens: ${CONFIG_FILE} already exists. Add environments there.`);
		const environments: EnvironmentSettings = {};
		for (const { name, env, args } of this.environments) {
			environments[name] = { ...(Object.keys(env).length > 0 && { env }), ...(args.length > 0 && { args }) };
		}
		const file = path.join(this.appDir, CONFIG_FILE);
		fs.writeFileSync(
			file,
			`${JSON.stringify({ environments }, null, 2)}
`,
		);
		await this.open(file, `cdkLens: wrote ${CONFIG_FILE}. Commit it to share these environments.`);
	}

	/** Writes a cdklens.config.json next to cdk.json from the AWS profiles the user picks. */
	async setup() {
		if (!this.appDir) return void vscode.window.showInformationMessage("cdkLens: open a CDK app first.");
		const existing = findConfig(this.appDir);
		if (existing) return this.open(existing, `cdkLens: ${CONFIG_FILE} already exists. Add environments there.`);

		const profiles = awsProfiles();
		if (profiles.length === 0) return this.explainNoProfiles();
		const picked = await vscode.window.showQuickPick(
			profiles.map((profile) => ({
				label: profile.name,
				description: [profile.account, profile.region].filter(Boolean).join(" · "),
				profile,
			})),
			{ canPickMany: true, placeHolder: "AWS profiles to switch between (one environment each)" },
		);
		if (!picked?.length) return;

		const selector = scanStageSelector(this.appDir);
		const file = path.join(this.appDir, CONFIG_FILE);
		const config = {
			environments: environmentsFor(
				picked.map((p) => p.profile),
				selector,
			),
		};
		fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
		await this.open(file, `cdkLens: wrote ${CONFIG_FILE}. ${describeGuess(selector)}`);
	}

	dispose() {
		for (const d of this.disposables) d.dispose();
	}

	private reload(announce: boolean) {
		if (!this.appDir) return;
		const before = this.signature;
		const settings = vscode.workspace.getConfiguration("cdkLens");
		const fallback = {
			env: settings.get<Record<string, string>>("synth.env") ?? {},
			args: settings.get<string[]>("synth.args") ?? [],
			profile: settings.get<string>("aws.profile") || undefined,
			region: settings.get<string>("aws.region") || undefined,
		};
		try {
			const config = loadConfig(
				findConfig(this.appDir),
				fallback,
				settings.get<EnvironmentSettings>("environments"),
				this.detected(fallback),
			);
			this.environments = config.environments;
			this.accounts = config.accounts;
			this.source = config.source;
		} catch (err) {
			void vscode.window.showWarningMessage(`cdkLens: can't read the environments: ${(err as Error).message}`);
			this.environments = [{ name: "default", ...fallback }];
			this.accounts = {};
			this.source = "default";
		}
		const names = this.environments.map((e) => e.name);
		const remembered = this.context.workspaceState.get<string>(this.stateKey(this.appDir));
		// Nothing remembered: start on a dev-like name, never a prod-like one, without asking.
		const start = this.source === "detected" ? safeDefault(names) : names[0];
		this.selectedName = remembered && names.includes(remembered) ? remembered : start;
		this.needsChoice = !this.selectedName;
		this.signature = JSON.stringify([this.selected, this.accounts, this.needsChoice]);
		this.updateStatusBar();
		if (announce && this.signature !== before) this.changed.fire(this.selected);
	}

	/** The detected environments, plus the names this user added. */
	private detected(fallback: Omit<Environment, "name">): Environment[] {
		if (!this.inferred || !this.appDir) return [];
		const names = [...this.inferred.names, ...this.extras(this.appDir)];
		return inferredEnvironments(this.inferred.selector, names, fallback, awsProfiles());
	}

	private chosenSelector(appDir: string): InferredEnvironments | undefined {
		const selector = this.context.workspaceState.get<StageSelector>(this.selectorKey(appDir));
		return selector && { selector, names: [], from: "source" };
	}

	private extras(appDir: string): string[] {
		return this.context.workspaceState.get<string[]>(this.extrasKey(appDir)) ?? [];
	}

	private stateKey(appDir: string): string {
		return `cdkLens.environment:${appDir}`;
	}

	private extrasKey(appDir: string): string {
		return `cdkLens.addedEnvironments:${appDir}`;
	}

	private selectorKey(appDir: string): string {
		return `cdkLens.environmentSelector:${appDir}`;
	}

	private updateStatusBar() {
		if (this.environments.length < 2) return this.statusBar.hide();
		const { name, profile, region } = this.selected;
		this.statusBar.text = this.needsChoice
			? "$(server-environment) choose environment"
			: `$(server-environment) ${name}`;
		const where = this.describeSource();
		this.statusBar.tooltip = `cdkLens environment: ${[name, profile, region].filter(Boolean).join(" · ")}${where ? `. ${where}` : ""}. Click to switch.`;
		this.statusBar.show();
	}

	/** The app's error named nothing to select with: ask for the context key or variable. */
	private async askSelector(): Promise<StageSelector | undefined> {
		const name = (
			await vscode.window.showInputBox({
				prompt: "Which context key or environment variable does your app read to pick its environment?",
				placeHolder: "env, or DEPLOY_ENV",
			})
		)?.trim();
		if (!name) return undefined;
		return /^[A-Z][A-Z0-9_]*$/.test(name) && name.includes("_")
			? { kind: "env", name }
			: { kind: "context", key: name };
	}

	private async offerSetup() {
		const choice = await vscode.window.showQuickPick(
			[
				{
					label: "Set up environments…",
					description: "Switch between dev, staging and prod, each with its own AWS profile",
				},
			],
			{ placeHolder: "cdkLens has one environment" },
		);
		if (choice) await this.setup();
	}

	private async explainNoProfiles() {
		const choice = await vscode.window.showInformationMessage(
			"cdkLens found no AWS profiles in ~/.aws/config. Add some, or write cdklens.config.json by hand.",
			"Open README",
		);
		if (choice) void vscode.env.openExternal(vscode.Uri.parse(README));
	}

	private async open(file: string, message: string) {
		await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));
		void vscode.window.showInformationMessage(message);
	}
}

function describeGuess(selector: StageSelector | undefined): string {
	if (selector?.kind === "context")
		return `Check how each environment picks its stage: guessed context "${selector.key}".`;
	if (selector?.kind === "env") return `Check how each environment picks its stage: guessed variable ${selector.name}.`;
	return 'Check how each environment picks its stage: cdkLens found no selector in the app, so add "args" or "env".';
}
