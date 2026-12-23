export interface DiffLine {
	kind: " " | "-" | "+";
	text: string;
	/** Line number in the old file for " " and "-", in the new file for "+". */
	n: number;
}

/**
 * A single hunk around the changed lines, with a little context. cdkLens edits
 * one value at a time, so there is only ever one changed region to show.
 */
export function lineDiff(before: string, after: string, context = 2): DiffLine[] {
	const oldLines = before.split(/\r?\n/);
	const newLines = after.split(/\r?\n/);

	let first = 0;
	while (first < oldLines.length && first < newLines.length && oldLines[first] === newLines[first]) first++;
	if (first === oldLines.length && first === newLines.length) return [];

	let lastOld = oldLines.length - 1;
	let lastNew = newLines.length - 1;
	while (lastOld >= first && lastNew >= first && oldLines[lastOld] === newLines[lastNew]) {
		lastOld--;
		lastNew--;
	}

	const hunk: DiffLine[] = [];
	for (let i = Math.max(0, first - context); i < first; i++) hunk.push({ kind: " ", text: oldLines[i], n: i + 1 });
	for (let i = first; i <= lastOld; i++) hunk.push({ kind: "-", text: oldLines[i], n: i + 1 });
	for (let i = first; i <= lastNew; i++) hunk.push({ kind: "+", text: newLines[i], n: i + 1 });
	for (let i = lastOld + 1; i <= Math.min(oldLines.length - 1, lastOld + context); i++) {
		hunk.push({ kind: " ", text: oldLines[i], n: i + 1 });
	}
	return hunk;
}
