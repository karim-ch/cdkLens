// Deployed templates, kept by stack version so each one is downloaded once.
// The version comes from the DescribeStacks call cdkLens already makes: any
// deploy, rollback or re-create changes it, so a kept template never goes stale.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** What DescribeStacks says about one stack. */
export interface StackVersion {
	stackId?: string;
	lastUpdated?: string;
	rawStatus?: string;
}

// Kept files for stacks nobody looked at in a month get downloaded again; that's fine.
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export class TemplateCache {
	private readonly kept = new Map<string, Promise<unknown>>();

	/** Without a folder, templates are kept in memory only. */
	constructor(private readonly dir?: string) {
		if (dir) pruneOldFiles(dir);
	}

	/** The kept template for this version, or `download`'s answer, kept for next time. */
	get(version: StackVersion | undefined, download: () => Promise<unknown>): Promise<unknown> {
		const key = versionKey(version);
		if (!key) return download();
		let template = this.kept.get(key);
		if (!template) {
			const fromDisk = this.read(key);
			template =
				fromDisk !== undefined
					? Promise.resolve(fromDisk)
					: download().then((downloaded) => {
							this.write(key, downloaded);
							return downloaded;
						});
			// A failed download isn't an answer; the next call tries again.
			template.catch(() => this.kept.delete(key));
			this.kept.set(key, template);
		}
		return template;
	}

	private read(key: string): unknown {
		if (!this.dir) return undefined;
		try {
			const kept = JSON.parse(fs.readFileSync(this.fileFor(key), "utf8"));
			return kept.key === key ? kept.template : undefined;
		} catch {
			return undefined;
		}
	}

	private write(key: string, template: unknown): void {
		if (!this.dir || template === undefined) return;
		try {
			fs.mkdirSync(this.dir, { recursive: true });
			fs.writeFileSync(this.fileFor(key), JSON.stringify({ key, template }));
		} catch {
			// Only a cache: the next run downloads it again.
		}
	}

	private fileFor(key: string): string {
		return path.join(this.dir ?? "", `${createHash("sha256").update(key).digest("hex")}.json`);
	}
}

/** Undefined while a deploy runs: the template can still change, or roll back, under the same update time. */
function versionKey(version: StackVersion | undefined): string | undefined {
	const { stackId, lastUpdated, rawStatus } = version ?? {};
	if (!stackId || !lastUpdated || !rawStatus || rawStatus.endsWith("_IN_PROGRESS")) return undefined;
	return `${stackId}|${lastUpdated}|${rawStatus}`;
}

function pruneOldFiles(dir: string): void {
	try {
		for (const name of fs.readdirSync(dir)) {
			const file = path.join(dir, name);
			if (Date.now() - fs.statSync(file).mtimeMs > MAX_AGE_MS) fs.rmSync(file, { force: true });
		}
	} catch {
		// No folder yet.
	}
}
