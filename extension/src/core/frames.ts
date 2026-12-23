import * as path from "node:path";
import type { SourceFrame } from "./model";

// V8 stack frames, as CDK records them:
//   "new OrdersStack (/repo/lib/stacks/orders-stack.ts:16:3)"
//   "/repo/bin/app.ts:9:2"                       (no function name)
//   "...new Table2 in aws-cdk-lib..."             (CDK's summary of library frames)
// and Python ones, which jsii writes without a column, innermost first:
//   "__init__ (/repo/shop/stack.py:21)"
const NAMED_FRAME = /^(.*?)\s*\((.+):(\d+):(\d+)\)$/;
const BARE_FRAME = /^()(.+):(\d+):(\d+)$/;
const PYTHON_FRAME = /^(.*?)\s*\((.+\.pyw?):(\d+)\)$/;
const LIBRARY_CODE = /[\\/]node_modules[\\/]|^node:|^internal[\\/]/;
// Packages, and the standard library: .../lib/python3.12/, .../Python312/Lib/, .../cpython-3.12.4-.../Lib/.
const PYTHON_LIBRARY_CODE =
	/[\\/](site-packages|dist-packages)[\\/]|[\\/]lib[\\/]python[\d.]+[\\/]|[\\/](python[\d.]*|cpython-[^\\/]+)[\\/]Lib[\\/]/i;
// Older aws-cdk-lib records only the JavaScript stack of a Python app, which ends in jsii's runtime.
const JSII_RUNTIME = /[\\/]tmp[^\\/]*[\\/]lib[\\/]program\.js$/i;
// CDK sums up library frames, such as "...node internals, tsx...".
const TSX_SUMMARY = /^\.\.\.node internals.*\btsx\b/;
// A warm synth runs the app from cdkLens' worker. Its frames sit outside the entry point.
const SYNTH_WORKER = /[\\/]synth-worker\.(?:[jt]s|py)$/;

/** Keeps the frames that point at your code, innermost first. */
export function parseCreationStack(entries: readonly string[]): SourceFrame[] {
	const frames: SourceFrame[] = [];
	let skippedWrapper = false;
	// tsx ends the stack with a module-wrapper frame; ts-node and node don't.
	const viaTsx = entries.some((entry) => TSX_SUMMARY.test(entry));
	for (const entry of entries) {
		const match = NAMED_FRAME.exec(entry.trim()) ?? BARE_FRAME.exec(entry.trim()) ?? PYTHON_FRAME.exec(entry.trim());
		if (!match) continue;
		// Python frames have no column; the start of the line is as close as it gets.
		const [, fn, location, line, column = "1"] = match;
		const file = location.replace(/^file:\/\/\/?/, "");
		if (SYNTH_WORKER.test(file)) break;
		if (LIBRARY_CODE.test(file) || PYTHON_LIBRARY_CODE.test(file) || JSII_RUNTIME.test(file)) continue;
		if (!path.isAbsolute(file)) continue;

		// Two anonymous frames in a row in one file: the second is tsx's wrapper, pointing at nothing useful.
		const previous = frames[frames.length - 1];
		if (fn === "<anonymous>" && previous?.fn === "<anonymous>" && sameFile(previous.file, file)) {
			skippedWrapper = true;
			continue;
		}

		frames.push({ fn, file: path.normalize(file), line: Number(line), column: Number(column) });
	}
	// With tsx the last user frame is the wrapper, whatever the top-level call is named.
	const last = frames[frames.length - 1];
	const before = frames[frames.length - 2];
	if (viaTsx && !skippedWrapper && last?.fn === "<anonymous>" && before && sameFile(before.file, last.file))
		frames.pop();
	return frames;
}

function sameFile(a: string, b: string): boolean {
	return normalizeFileKey(a) === normalizeFileKey(b);
}

/** A file path usable as a map key. Lowercased on Windows, where V8 and VS Code disagree on drive-letter case. */
export function normalizeFileKey(file: string): string {
	const normalized = path.normalize(file);
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function frameKey(file: string, line: number): string {
	return `${normalizeFileKey(file)}:${line}`;
}
