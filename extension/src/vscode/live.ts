import * as vscode from "vscode";
import { AppCheck, mainIdentity } from "../core/app-check";
import { metricQueriesFor, recentDeployEvents } from "../core/app-status";
import {
	type AwsLive,
	explainAwsError,
	type Identity,
	type LiveStackDetail,
	type LiveStackSummary,
	localTemplateOf,
	logGroupsFor,
} from "../core/aws";
import { DriftChecks, detectDrift } from "../core/drift";
import type { AssemblyModel, StackInfo } from "../core/model";
import type { Controller } from "./controller";
import type { Environments } from "./environments";

/** AWS answers are reused for this long, so clicking around the explorer stays fast. */
const CACHE_MS = 30_000;
const TAIL_POLL_MS = 3000;
const METRIC_HOURS = 3;

type Cached<T> = { at: number; value: Promise<T> };

/**
 * The read-only AWS connection for one VS Code window. Off until the user
 * connects; remembered per workspace after that.
 */
export class LiveService implements vscode.Disposable {
	/** Undefined while disconnected, and when only accounts with a profile of their own can be read. */
	identity?: Identity;
	/** Why AWS can't be read, after a connection or a check failed. */
	error?: string;
	connecting = false;
	/** Set only once connected. */
	private aws?: AwsLive;
	/** Bumped when the connection starts over, so an answer for an older one is dropped. */
	private attempt = 0;
	/** The app and credentials everything known here is about. */
	private scope = "";
	private details = new Map<string, Cached<LiveStackDetail>>();
	private statuses = new Map<AssemblyModel, Cached<LiveStackSummary[]>>();
	private readonly tails = new Map<string, { channel: vscode.OutputChannel; timer: NodeJS.Timeout }>();
	private readonly changed = new vscode.EventEmitter<void>();
	/** Connected, disconnected, or failed to connect. */
	readonly onDidChange = this.changed.event;
	private readonly progressed = new vscode.EventEmitter<void>();
	/** Connecting started, or the sweep over every stack moved. Fires often. */
	readonly onDidProgress = this.progressed.event;
	/** Sync and health of every stack, from the last sweep. */
	readonly check = new AppCheck(() => this.progressed.fire());
	/** Drift detections the user started. They outlive a new synth: they are about what is deployed. */
	readonly drift = new DriftChecks(() => this.progressed.fire());

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly controller: Controller,
		private readonly environments: Environments,
		private readonly createClient: (
			profile: string | undefined,
			region: string | undefined,
			accountProfiles: Record<string, string>,
		) => AwsLive,
	) {
		environments.onDidChange(() => this.forget());
		controller.onDidChangeModel((model) => this.onModel(model));
	}

	get connected(): boolean {
		return Boolean(this.aws);
	}

	get profile(): string | undefined {
		return this.environments.selected.profile || process.env.AWS_PROFILE || undefined;
	}

	/** Every profile AWS is read with, the main one first. */
	get profiles(): (string | undefined)[] {
		return [this.profile, ...Object.values(this.environments.accountProfiles())];
	}

	/**
	 * Checks the credentials with a single GetCallerIdentity call. Always uses a new
	 * client, so a new sign-in is picked up. What was known stays visible meanwhile.
	 */
	async connect({ quiet = false } = {}): Promise<boolean> {
		const attempt = ++this.attempt;
		const { region } = this.environments.selected;
		const accountProfiles = this.environments.accountProfiles();
		const aws = this.createClient(this.profile, region, accountProfiles);
		this.connecting = true;
		this.progressed.fire();

		let identity: Identity | undefined;
		let failure: unknown;
		try {
			identity = await mainIdentity(aws, this.controller.model, accountProfiles);
		} catch (err) {
			failure = err;
		}
		if (attempt !== this.attempt) {
			aws.dispose();
			return false;
		}
		if (failure) {
			aws.dispose();
			this.drop(explainAwsError(failure));
			if (!quiet) this.explainConnectFailure(failure);
			return false;
		}
		this.release();
		this.aws = aws;
		this.identity = identity;
		void this.context.workspaceState.update("cdkLens.live", true);
		this.changed.fire();
		return true;
	}

	async disconnect() {
		await this.context.workspaceState.update("cdkLens.live", false);
		this.forget();
	}

	/** Asks AWS about every stack again. Does nothing while disconnected. */
	async checkStacks(model: AssemblyModel) {
		const aws = this.aws;
		if (!aws) return;
		this.invalidate();
		try {
			await this.check.run(aws, model, aws.summaries(model));
		} catch (err) {
			if (aws === this.aws) this.drop(explainAwsError(err));
		}
	}

	/** Drop cached answers, e.g. when the user asks to refresh. */
	invalidate() {
		this.details.clear();
		this.statuses.clear();
	}

	detail(model: AssemblyModel, stack: StackInfo): Promise<LiveStackDetail> | undefined {
		const aws = this.aws;
		if (!aws) return undefined;
		return cached(this.details, `${model.outdir}|${stack.path}`, () => aws.detail(model, stack));
	}

	summaries(model: AssemblyModel): Promise<LiveStackSummary[]> | undefined {
		const aws = this.aws;
		if (!aws) return undefined;
		return cached(this.statuses, model, () => aws.summaries(model));
	}

	/** Starts a drift detection on one stack. How it goes is in `drift`. */
	checkDrift(model: AssemblyModel, stack: StackInfo) {
		const aws = this.client();
		void this.drift.run(stack.path, (signal) => detectDrift(aws, model, stack, { signal }));
	}

	/** Log groups belonging to resources at or under `nodePath`. A stack gets all of its own. */
	logGroups(detail: LiveStackDetail, stack: StackInfo, nodePath: string) {
		const owned = (p?: string) => !!p && (p === nodePath || p.startsWith(`${nodePath}/`));
		const mine = new Set(detail.resources.filter((r) => owned(r.constructPath)).map((r) => r.logicalId));
		return logGroupsFor(detail.resources, localTemplateOf(stack)).filter(
			(group) => nodePath === stack.path || group.sources.some((source) => mine.has(source)),
		);
	}

	recentLogs(region: string, group: string, account?: string, limit = 60) {
		return this.client().recentLogs(region, group, { limit, account });
	}

	/** The charts worth showing for a deployed stack, over the last few hours. */
	async metrics(detail: LiveStackDetail) {
		const queries = metricQueriesFor(detail.resources);
		if (queries.length === 0) return [];
		return this.client().metricSeries(detail.region, queries, METRIC_HOURS, detail.account);
	}

	/** Deploy events across the app, newest first, and the stacks whose events couldn't be read. */
	async deployEvents(model: AssemblyModel, hours: number) {
		const aws = this.client();
		const summaries = (await this.summaries(model)) ?? [];
		return recentDeployEvents(aws, model, summaries, hours * 3600_000);
	}

	/** Streams a log group into its own output channel by polling. */
	tail(region: string, group: string, account?: string) {
		this.client();
		const running = this.tails.get(group);
		if (running) return running.channel.show(true);

		const channel = vscode.window.createOutputChannel(`cdkLens logs: ${group}`, "log");
		channel.show(true);
		channel.appendLine(`[cdkLens] tailing ${group} (${region}), read-only. Stop with "cdkLens: Stop Tailing Logs".`);

		// Start a few minutes back, then keep asking for anything newer than the last event seen.
		let since = Date.now() - 5 * 60 * 1000;
		const seen = new Set<string>();
		const poll = async () => {
			// Signing in again replaces the client; tailing goes on with the new one.
			const aws = this.aws;
			if (!aws) return;
			try {
				for (const event of await aws.recentLogs(region, group, { since, limit: 200, account })) {
					const key = `${event.time}|${event.stream}|${event.message}`;
					if (seen.has(key)) continue;
					seen.add(key);
					channel.appendLine(`${new Date(event.time).toISOString()}  ${event.message}`);
					since = Math.max(since, event.time);
				}
				if (seen.size > 5000) seen.clear();
			} catch (err) {
				channel.appendLine(`[cdkLens] ${err instanceof Error ? err.message : String(err)}`);
			}
		};
		void poll();
		this.tails.set(group, { channel, timer: setInterval(poll, TAIL_POLL_MS) });
	}

	stopTails() {
		for (const { channel, timer } of this.tails.values()) {
			clearInterval(timer);
			channel.appendLine("[cdkLens] stopped");
		}
		this.tails.clear();
	}

	dispose() {
		this.stopTails();
		this.drift.forget();
		this.release();
		this.changed.dispose();
		this.progressed.dispose();
	}

	/** A new synth. Reconnects when AWS was in use, which also covers a new window and a new environment. */
	private onModel(model: AssemblyModel | undefined) {
		if (!model) return;
		const { region } = this.environments.selected;
		const scope = JSON.stringify([this.controller.appDir, this.profile, region, this.environments.accountProfiles()]);
		if (scope !== this.scope) this.forget();
		this.scope = scope;
		this.invalidate();
		this.check.modelChanged(model);
		const wanted = this.context.workspaceState.get<boolean>("cdkLens.live");
		if (wanted && !this.connected) void this.connect({ quiet: true });
	}

	/** Another app, environment or account, or disconnected: nothing known so far applies. */
	private forget() {
		this.attempt++;
		this.stopTails();
		this.check.forget();
		this.drift.forget();
		this.drop();
	}

	/** Disconnected. The last known statuses stay, with the reason nothing newer comes. */
	private drop(error?: string) {
		this.release();
		this.error = error;
		this.changed.fire();
	}

	private release() {
		this.connecting = false;
		this.invalidate();
		this.check.stop();
		this.aws?.dispose();
		this.aws = undefined;
		this.identity = undefined;
		this.error = undefined;
	}

	private client(): AwsLive {
		if (!this.aws) throw new Error("Not connected to AWS.");
		return this.aws;
	}

	private explainConnectFailure(err: unknown) {
		const message = explainAwsError(err);
		const hint = message.includes("aws sso login")
			? ""
			: " Set cdkLens.aws.profile, or pick an environment with a profile.";
		void vscode.window
			.showErrorMessage(`cdkLens could not reach AWS: ${message}.${hint}`, "AWS Settings")
			.then((choice) => {
				if (choice) void vscode.commands.executeCommand("workbench.action.openSettings", "cdkLens.aws");
			});
	}
}

/** Returns the cached promise while fresh; failures are forgotten so the next call retries. */
function cached<K, T>(cache: Map<K, Cached<T>>, key: K, load: () => Promise<T>): Promise<T> {
	const hit = cache.get(key);
	if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
	const value = load();
	value.catch(() => {
		if (cache.get(key)?.value === value) cache.delete(key);
	});
	cache.set(key, { at: Date.now(), value });
	return value;
}
