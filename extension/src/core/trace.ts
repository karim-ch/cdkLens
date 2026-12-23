// Maps constructs to the lines of code that created them, and lines back to
// everything they create. Built only from the creation stack traces CDK records
// during synth; no source parsing is needed to answer "which line did this?".

import * as fs from "node:fs";
import { findNode, resourcesUnder } from "./assembly";
import { frameKey, normalizeFileKey } from "./frames";
import type { AssemblyModel, CfnResource, SourceFrame } from "./model";

const traces = new WeakMap<AssemblyModel, Map<string, SourceFrame[]>>();

/**
 * The chain of calls that created a construct, innermost first: the
 * `new X(this, "Id")` line itself, then whoever called that, up to the app's
 * entry point. Each step is a place where the construct can be changed.
 */
export function traceConstruct(model: AssemblyModel, nodePath: string): SourceFrame[] {
	let cache = traces.get(model);
	if (!cache) {
		cache = new Map();
		traces.set(model, cache);
	}
	let chain = cache.get(nodePath);
	if (!chain) {
		chain = findCreationChain(model, nodePath);
		cache.set(nodePath, chain);
	}
	return chain;
}

function findCreationChain(model: AssemblyModel, nodePath: string): SourceFrame[] {
	// A CloudFormation resource carries its own trace.
	const own = model.resources.get(nodePath);
	if (own) return own.frames;

	// A higher-level construct has no trace of its own; its resources do. Their
	// traces all pass through the line that created the construct, but children
	// added later (`bucket.addToResourcePolicy(...)`) also carry the frames of
	// whatever added them. So: look at the shallowest resources, and pick the
	// innermost frame whose source line mentions this construct's id.
	const traced = resourcesUnder(model, nodePath).filter((r) => r.frames.length > 0);
	if (traced.length === 0) return [];

	const id = nodePath.slice(nodePath.lastIndexOf("/") + 1);
	const depth = (r: CfnResource) => r.path.split("/").length;
	const shallowest = Math.min(...traced.map(depth));
	for (const resource of traced.filter((r) => depth(r) === shallowest)) {
		const at = resource.frames.findIndex((frame) => lineNamesId(frame, id));
		if (at >= 0) return resource.frames.slice(at);
	}

	// Ids built at runtime (`${name}Queue`) can't be matched by text. Fall back to
	// the frames every resource has in common, which ends at the shared caller.
	return sharedTail(traced.map((r) => r.frames));
}

/** A construct path from the command line, with its leading slash. */
export function constructPathArg(given: string): string {
	// Git Bash rewrites an argument like /Stack/Fn into C:/Program Files/Git/Stack/Fn.
	if (/^[A-Za-z]:\//.test(given)) {
		throw new Error(
			`"${given}" is a Windows path. Git Bash rewrote the leading "/" of the construct path: leave it out, or set MSYS_NO_PATHCONV=1.`,
		);
	}
	return given.startsWith("/") ? given : `/${given}`;
}

/** Every resource whose creation passes through `file:line`, and the stacks they live in. */
export function reachOf(model: AssemblyModel, file: string, line: number) {
	const paths = model.frameIndex.get(frameKey(file, line)) ?? [];
	const resources = paths.flatMap((p) => model.resources.get(p) ?? []);
	return { resources, stacks: [...new Set(resources.map((r) => r.stackPath))].sort() };
}

/**
 * The constructs a line creates, one per instance. A shared construct created
 * on one line but used by three stacks gives three paths.
 */
export function constructsAt(model: AssemblyModel, file: string, line: number): string[] {
	const here = frameKey(file, line);
	const found = new Set<string>();
	for (const resource of reachOf(model, file, line).resources) {
		// Walk up from the resource. The outermost ancestor whose own chain starts on this line wins.
		const segments = resource.path.split("/");
		let match: string | undefined;
		for (let depth = segments.length; depth > 1; depth--) {
			const ancestor = segments.slice(0, depth).join("/");
			if (!findNode(model.root, ancestor)) continue;
			const [innermost] = traceConstruct(model, ancestor);
			if (innermost && frameKey(innermost.file, innermost.line) === here) match = ancestor;
			else if (match) break;
		}
		if (match) found.add(match);
	}
	return [...found].sort();
}

/** Does the call at this frame pass `id` as a string literal, within a few lines? */
function lineNamesId(frame: SourceFrame, id: string): boolean {
	const lines = linesOf(frame.file);
	const call = [lines[frame.line - 1]?.slice(frame.column - 1) ?? "", ...lines.slice(frame.line, frame.line + 3)];
	const text = call.join("\n");
	return text.includes(`"${id}"`) || text.includes(`'${id}'`) || text.includes(`\`${id}\``);
}

function sharedTail(chains: SourceFrame[][]): SourceFrame[] {
	const [first, ...others] = chains;
	const same = (a: SourceFrame, b: SourceFrame) =>
		a.line === b.line && a.column === b.column && normalizeFileKey(a.file) === normalizeFileKey(b.file);
	let length = first.length;
	for (const chain of others) {
		let common = 0;
		while (
			common < length &&
			common < chain.length &&
			same(first[first.length - 1 - common], chain[chain.length - 1 - common])
		) {
			common++;
		}
		length = common;
	}
	return first.slice(first.length - length);
}

const fileLines = new Map<string, { mtime: number; lines: string[] }>();

function linesOf(file: string): string[] {
	try {
		const mtime = fs.statSync(file).mtimeMs;
		const cached = fileLines.get(file);
		if (cached?.mtime === mtime) return cached.lines;
		const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
		fileLines.set(file, { mtime, lines });
		return lines;
	} catch {
		return [];
	}
}
