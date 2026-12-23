import * as fs from "node:fs";
import * as path from "node:path";
import { loadAssembly } from "./assembly";
import { compiledCopyOf } from "./build-output";
import { type AssemblyDiff, diffAssemblies } from "./diff";
import type { AssemblyModel } from "./model";
import {
	defaultJournalDir,
	isPutBack,
	notPutBackMessage,
	PendingEdit,
	type Recovery,
	recover,
	type TakeBack,
	takeBack,
} from "./pending-edit";
import { type Anchor, SourceIndex } from "./source";
import { lookupHint, type SynthMode, type SynthResult, synth } from "./synth";
import { WarmSynth } from "./warm-synth";

export interface SessionOptions {
	appDir: string;
	/** Scratch directory owned by cdkLens; assemblies are written under it. */
	workDir: string;
	/** Where edits are noted while they are in the source. Must outlive `workDir`. */
	journalDir?: string;
	command?: string;
	extraArgs?: string[];
	env?: Record<string, string>;
	onOutput?: (chunk: string) => void;
}

export interface EditOutcome {
	ok: boolean;
	synth: SynthResult;
	diff?: AssemblyDiff;
	file: string;
	/** Unified-style summary of the source change. */
	sourceBefore: string;
	sourceAfter: string;
	/** True when the edit was rolled back (preview mode, or synth failure). */
	reverted: boolean;
	/** True when it should have been rolled back and couldn't: `file` may still hold the new value. */
	notRestored?: boolean;
	/** Why an edit that changed nothing may not have been seen by the app. */
	note?: string;
}

/**
 * One CDK app under inspection. Alternates between two assembly
 * directories so the previous one stays readable for diffing.
 */
export class Session {
	readonly source = new SourceIndex();
	model?: AssemblyModel;
	private slot = 0;
	/** Direct synth is much faster; the CLI is the fallback for apps that need lookups. */
	mode: SynthMode = "direct";
	private busy = false;
	private readonly warm: WarmSynth;
	private readonly journalDir: string;
	/** The edit that is in the source while its synth runs. */
	private pending?: PendingEdit;
	private disposed = false;

	constructor(readonly opts: SessionOptions) {
		this.warm = new WarmSynth(opts.appDir);
		this.journalDir = opts.journalDir ?? defaultJournalDir();
	}

	/** Takes back edits that a cdkLens which died left in the source. Call before the first synth. */
	recover(): Recovery[] {
		return recover(this.journalDir, this.opts.appDir);
	}

	private nextOutdir(): string {
		this.slot = (this.slot + 1) % 2;
		return path.join(this.opts.workDir, `assembly-${this.slot}`);
	}

	private async synthOnce(): Promise<{ result: SynthResult; model?: AssemblyModel }> {
		const outdir = this.nextOutdir();
		const result = await synth({
			appDir: this.opts.appDir,
			outdir,
			mode: this.mode,
			command: this.opts.command,
			extraArgs: this.opts.extraArgs,
			env: this.opts.env,
			onOutput: this.opts.onOutput,
			warm: this.warm,
		});
		if (!result.ok) return { result };
		return { result, model: loadAssembly(outdir) };
	}

	private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
		if (this.busy) throw new Error("cdkLens is already synthesizing; wait for it to finish.");
		this.busy = true;
		try {
			return await fn();
		} finally {
			this.busy = false;
		}
	}

	get isBusy(): boolean {
		return this.busy;
	}

	/** Synthesizes the app as it is on disk now. */
	refresh(): Promise<SynthResult> {
		return this.exclusive(async () => {
			let { result, model } = await this.synthOnce();
			if (!model && this.mode === "direct" && !result.unsupported) {
				// Lookups, unusual app commands or env the CLI provides: retry the standard way.
				const why = result.needsCli ? " (context lookups needed)" : "";
				this.opts.onOutput?.(`\n[cdkLens] fast synth failed${why}; retrying with the CDK CLI\n`);
				this.mode = "cli";
				({ result, model } = await this.synthOnce());
				if (!model) {
					this.mode = "direct";
					const hint = lookupHint(result.output);
					if (hint)
						result.output += `
${hint}
`;
				}
			}
			if (model) this.model = model;
			return result;
		});
	}

	/**
	 * Writes one value, resynthesizes, and diffs every stack against the
	 * previous assembly. With `preview`, the value is taken out again afterwards,
	 * as it is after a failed synth.
	 */
	edit(anchor: Anchor, expectedText: string, newSource: string, preview: boolean): Promise<EditOutcome> {
		return this.exclusive(async () => {
			const before = this.model;
			if (!before) throw new Error("No assembly loaded yet. Run cdkLens: Refresh first.");
			// ts-morph gives forward slashes on Windows too; the journal and messages use the native path.
			const file = path.resolve(anchor.file);
			const { before: sourceBefore, after: sourceAfter } = this.source.withValue(anchor, expectedText, newSource);
			this.pending = PendingEdit.write(this.journalDir, this.opts.appDir, file, sourceBefore, sourceAfter);
			const change = { file, sourceBefore, sourceAfter };
			try {
				const { result, model } = await this.synthOnce();
				// dispose() has dealt with the file, so nothing can be reported as applied.
				if (this.disposed) throw new Error("cdkLens closed before the edit finished.");
				if (!model) {
					const restored = this.putBack();
					return { ok: false, synth: result, ...change, reverted: restored, notRestored: !restored };
				}
				const diff = diffAssemblies(before, model);
				let restored = false;
				if (preview) {
					restored = this.putBack();
					// The previous assembly still matches the restored source.
					this.slot = (this.slot + 1) % 2;
				} else {
					this.model = model;
					this.pending.settle();
					this.pending = undefined;
				}
				const note = diff.totals.resources === 0 ? this.compiledCopyNote(file) : undefined;
				const notRestored = preview && !restored;
				return { ok: true, synth: result, diff, ...change, reverted: restored, notRestored, note };
			} catch (err) {
				if (this.pending && !this.putBack()) {
					throw new Error(`${err instanceof Error ? err.message : err}\n${notPutBackMessage(file)}`);
				}
				throw err;
			}
		});
	}

	/** Takes the pending edit out of the source. False when the file couldn't be put back. */
	private putBack(): boolean {
		if (!this.pending) return true;
		const outcome = this.pending.takeBack();
		// After a failed write the entry stays, for the next start to try again.
		if (outcome !== "failed") this.pending.settle();
		this.pending = undefined;
		return isPutBack(outcome);
	}

	private compiledCopyNote(file: string): string | undefined {
		const compiled = compiledCopyOf(file);
		if (!compiled) return undefined;
		const shown = path.relative(this.opts.appDir, compiled);
		return `${shown} is a compiled copy of this file. If the app runs that copy, the edit isn't seen until you rebuild.`;
	}

	/** Takes an applied edit out again, then resynthesizes. Leaves the file alone when it can't do that safely. */
	async undo(file: string, before: string, after: string): Promise<{ restored: boolean; synth?: SynthResult }> {
		if (this.busy) throw new Error("cdkLens is already synthesizing; wait for it to finish.");
		if (!isPutBack(takeBack(file, before, after))) return { restored: false };
		return { restored: true, synth: await this.refresh() };
	}

	/**
	 * Safe to call in the middle of a preview: the edit is taken back before this
	 * returns. What that did is returned, when there was an edit.
	 */
	dispose(): TakeBack | undefined {
		this.disposed = true;
		const outcome = this.pending?.takeBack();
		// Nobody may see the answer now, so what couldn't be put back stays noted for the next start.
		if (outcome && isPutBack(outcome)) this.pending?.settle();
		this.pending = undefined;
		this.warm.stop();
		try {
			fs.rmSync(this.opts.workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
		} catch {
			// A synth that is still ending can write there. Leftovers matter less than telling the outcome.
		}
		return outcome;
	}
}
