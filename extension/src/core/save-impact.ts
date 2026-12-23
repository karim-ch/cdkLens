// After a save, which lines of code are responsible for which changes?
// Each changed resource is pinned to one line, preferring a line in a file the
// user just saved, since that's almost always where the edit was.

import * as path from "node:path";
import type { AssemblyDiff } from "./diff";
import { normalizeFileKey } from "./frames";
import type { AssemblyModel } from "./model";

export interface SaveImpact {
	diff: AssemblyDiff;
	/** The files saved since the previous synth. */
	files: string[];
	before: AssemblyModel;
	after: AssemblyModel;
}

export interface LineMark {
	file: string;
	line: number;
	updates: number;
	replacements: number;
	creates: number;
	deletes: number;
	types: Set<string>;
	stacks: Set<string>;
}

export function markLines(impact: SaveImpact): LineMark[] {
	const saved = new Set(impact.files.map(normalizeFileKey));
	const marks = new Map<string, LineMark>();

	for (const stack of impact.diff.stacks) {
		for (const change of stack.resources) {
			if (!change.constructPath) continue;
			// A deleted resource only exists in the previous synth.
			const resource =
				impact.after.resources.get(change.constructPath) ?? impact.before.resources.get(change.constructPath);
			if (!resource?.frames.length) continue;

			const frame = resource.frames.find((f) => saved.has(normalizeFileKey(f.file))) ?? resource.frames[0];
			const key = `${normalizeFileKey(frame.file)}:${frame.line}`;
			let mark = marks.get(key);
			if (!mark) {
				mark = {
					file: path.normalize(frame.file),
					line: frame.line,
					updates: 0,
					replacements: 0,
					creates: 0,
					deletes: 0,
					types: new Set(),
					stacks: new Set(),
				};
				marks.set(key, mark);
			}

			if (change.replacement) mark.replacements++;
			else if (change.action === "CREATE") mark.creates++;
			else if (change.action === "DELETE") mark.deletes++;
			else mark.updates++;
			mark.types.add(change.resourceType);
			mark.stacks.add(stack.displayName);
		}
	}
	return [...marks.values()];
}

/** One line for the editor, e.g. "replaces 6 · DynamoDB Table · 6 stacks". */
export function describeMark(mark: LineMark): string {
	const counts = [
		mark.replacements && `replaces ${mark.replacements}`,
		mark.deletes && `deletes ${mark.deletes}`,
		mark.creates && `creates ${mark.creates}`,
		mark.updates && `updates ${mark.updates}`,
	].filter(Boolean);
	// "AWS::DynamoDB::Table" reads better as "DynamoDB Table".
	const types = [...mark.types].map((type) => type.split("::").slice(1).join(" "));
	const shownTypes = types.slice(0, 2).join(", ") + (types.length > 2 ? "…" : "");
	const stacks = `${mark.stacks.size} stack${mark.stacks.size === 1 ? "" : "s"}`;
	return `${counts.join(", ")} · ${shownTypes} · ${stacks}`;
}
