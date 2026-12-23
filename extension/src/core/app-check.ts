// The sweep over every stack: sync and health, one stack at a time as AWS
// answers. Holds the last known answers, so a new sweep never blanks the page.

import { checkApp, type StackStatus } from "./app-status";
import type { AwsLive, Identity, LiveStackSummary } from "./aws";
import type { AssemblyModel } from "./model";

export class AppCheck {
	/** The last answer for each stack. Old ones stay until a new one replaces them. */
	statuses = new Map<string, StackStatus>();
	/** How far the running sweep is. Undefined when none is running. */
	progress?: { done: number; total: number };
	/** The model of the last sweep, finished or not. Undefined when a sweep is due. */
	checked?: AssemblyModel;
	private running?: AbortController;

	/** `changed` is called whenever progress or a status moves. */
	constructor(private readonly changed: () => void) {}

	/**
	 * Asks AWS about every stack of the model. A sweep already running is
	 * replaced: its remaining calls are not made and late answers are dropped.
	 */
	async run(aws: AwsLive, model: AssemblyModel, summaries: Promise<LiveStackSummary[]>): Promise<void> {
		this.stop();
		const run = new AbortController();
		const progress = { done: 0, total: model.stacks.size };
		this.running = run;
		this.progress = progress;
		this.checked = model;
		this.changed();
		try {
			const listed = await summaries;
			// Nothing at all could be listed: that is one problem, not one per stack.
			if (listed.length > 0 && listed.every((s) => s.status === "unreadable")) throw new Error(listed[0].error);

			const onStatus = (status: StackStatus) => {
				if (run.signal.aborted) return;
				this.statuses.set(status.stackPath, status);
				progress.done++;
				this.changed();
			};
			await checkApp(aws, model, listed, onStatus, run.signal);
		} catch (err) {
			if (!run.signal.aborted) throw err;
		} finally {
			if (!run.signal.aborted) {
				this.progress = undefined;
				this.changed();
			}
		}
	}

	/** A new synth: what was being asked no longer matters, and stacks that left the app are forgotten. */
	modelChanged(model: AssemblyModel) {
		this.stop();
		for (const stackPath of this.statuses.keys()) if (!model.stacks.has(stackPath)) this.statuses.delete(stackPath);
	}

	/** Ends the running sweep. The next one is due. */
	stop() {
		this.running?.abort();
		this.progress = undefined;
		this.checked = undefined;
	}

	/** Another app, environment or account: nothing known so far applies. */
	forget() {
		this.stop();
		this.statuses = new Map();
	}
}

/**
 * Who the main credentials are. They may be missing when every stack has a
 * profile of its own; then there is no answer, and that is fine.
 */
export async function mainIdentity(
	aws: AwsLive,
	model: AssemblyModel | undefined,
	accountProfiles: Record<string, string>,
): Promise<Identity | undefined> {
	const stacks = [...(model?.stacks.values() ?? [])];
	const needed = stacks.length === 0 || stacks.some((s) => !s.account || !accountProfiles[s.account]);
	try {
		return await aws.identity();
	} catch (err) {
		if (needed) throw err;
		return undefined;
	}
}
