// The code an app imports from outside its own folder, such as a sibling
// package of a monorepo: the helper that picks the stage often lives there.
// Imports are read from the text and resolved the way Node does, without tsconfig.

import * as fs from "node:fs";
import * as path from "node:path";
import type { AppSource } from "./stage-selector";

/** Bounds on the walk, so a huge workspace can't stall detection. */
const MAX_VISITED = 1000;
const MAX_TOTAL_BYTES = 4_000_000;
const MAX_FILE_BYTES = 200_000;

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"];
const SCRIPT = /\.[cm]?[jt]sx?$/;
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"'\n]+)["']/g;
/** Export conditions worth scanning; "types" comes last because declarations have no logic. */
const CONDITIONS = ["source", "import", "require", "node", "default", "types"];

/** Files outside the app folder that its entry file leads to, never ones under node_modules. */
export function readImportedSources(appDir: string): AppSource[] {
	const root = realPath(appDir);
	if (!root) return [];
	const queue = entryFiles(root);
	const seen = new Set(queue);
	const imported: AppSource[] = [];
	let bytes = 0;
	// The loop also walks the files it appends.
	for (const file of queue) {
		const text = readSmall(file);
		if (text === undefined) continue;
		bytes += text.length;
		if (bytes > MAX_TOTAL_BYTES) break;
		if (!file.startsWith(root + path.sep)) imported.push({ file, text });
		for (const match of text.matchAll(IMPORT)) {
			if (seen.size >= MAX_VISITED) break;
			const target = resolveImport(match[1], path.dirname(file));
			if (target && !seen.has(target)) {
				seen.add(target);
				queue.push(target);
			}
		}
	}
	return imported;
}

/** The script files named by cdk.json's "app" command, else everything in bin/. */
function entryFiles(root: string): string[] {
	const command = (readJson(path.join(root, "cdk.json")) as { app?: unknown } | undefined)?.app;
	const words = typeof command === "string" ? command.split(/\s+/).map((w) => w.replace(/^["']|["']$/g, "")) : [];
	const named = words.filter((w) => SCRIPT.test(w)).map((w) => path.resolve(root, w));
	const files = named.filter(isFile);
	return (files.length ? files : list(path.join(root, "bin")).filter((f) => SCRIPT.test(f))).flatMap(
		(f) => realPath(f) ?? [],
	);
}

/** The real path of the source an import leads to, or undefined for built-ins, dependencies and non-scripts. */
function resolveImport(specifier: string, from: string): string | undefined {
	const local = specifier.startsWith(".") || path.isAbsolute(specifier);
	const found = local ? resolveFile(path.resolve(from, specifier)) : resolvePackage(specifier, from);
	const real = found && realPath(found);
	return real && !isDependency(real) ? real : undefined;
}

/** A workspace package is linked into node_modules but lives outside it; third-party code does not. */
function isDependency(real: string): boolean {
	return real.split(path.sep).includes("node_modules");
}

function resolvePackage(specifier: string, from: string): string | undefined {
	const parts = specifier.split("/");
	const name = parts.splice(0, specifier.startsWith("@") ? 2 : 1).join("/");
	if (specifier.includes(":") || specifier.startsWith("#")) return undefined;
	for (let dir = from; ; dir = path.dirname(dir)) {
		const linked = path.join(dir, "node_modules", name);
		if (fs.existsSync(linked)) {
			const real = realPath(linked);
			return real && !isDependency(real) ? resolveInPackage(real, parts.join("/")) : undefined;
		}
		if (path.dirname(dir) === dir) return undefined;
	}
}

function resolveInPackage(dir: string, subpath: string): string | undefined {
	const manifest = readJson(path.join(dir, "package.json")) as { exports?: unknown } | undefined;
	if (manifest?.exports === undefined) return resolveFile(path.join(dir, subpath));
	for (const target of exportTargets(manifest.exports, subpath ? `./${subpath}` : ".")) {
		const file = resolveFile(path.join(dir, target));
		if (file) return file;
	}
	return undefined;
}

/** The paths "exports" offers for a subpath, best first. */
function exportTargets(exports: unknown, subpath: string): string[] {
	const keys = exports && typeof exports === "object" && !Array.isArray(exports) ? Object.keys(exports) : [];
	// "exports": "./x.js" or { "import": … } is short for { ".": … }.
	if (!keys.some((k) => k.startsWith("."))) return subpath === "." ? targetsOf(exports, "") : [];
	const map = exports as Record<string, unknown>;
	if (subpath in map) return targetsOf(map[subpath], "");
	for (const key of keys) {
		const [before, after] = key.split("*");
		if (after === undefined || !subpath.startsWith(before) || !subpath.endsWith(after)) continue;
		return targetsOf(map[key], subpath.slice(before.length, subpath.length - after.length));
	}
	return [];
}

function targetsOf(value: unknown, star: string): string[] {
	if (typeof value === "string") return [value.replaceAll("*", star)];
	if (Array.isArray(value)) return value.flatMap((v) => targetsOf(v, star));
	if (!value || typeof value !== "object") return [];
	const conditions = value as Record<string, unknown>;
	return CONDITIONS.flatMap((c) => targetsOf(conditions[c], star));
}

/** A file from a path written the way imports write it: exact, without extension, .js for .ts, or a folder. */
function resolveFile(base: string): string | undefined {
	const source = base.replace(/\.([cm]?)js(x?)$/, ".$1ts$2");
	const candidates = [source, base, ...EXTENSIONS.map((e) => base + e)];
	const file = candidates.find((c) => SCRIPT.test(c) && !/\.d\.[cm]?ts$/.test(c) && isFile(c));
	if (file) return file;
	const main = (readJson(path.join(base, "package.json")) as { main?: unknown } | undefined)?.main;
	const fromMain = typeof main === "string" && path.join(base, main);
	// A "main" that points at build output nobody built falls back to the index.
	return (
		(fromMain && fromMain !== base ? resolveFile(fromMain) : undefined) ??
		EXTENSIONS.map((e) => path.join(base, `index${e}`)).find(isFile)
	);
}

function isFile(file: string): boolean {
	try {
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

function realPath(file: string): string | undefined {
	try {
		return fs.realpathSync(file);
	} catch {
		return undefined;
	}
}

function readSmall(file: string): string | undefined {
	try {
		return fs.statSync(file).size <= MAX_FILE_BYTES ? fs.readFileSync(file, "utf8") : undefined;
	} catch {
		return undefined;
	}
}

function list(dir: string): string[] {
	try {
		return fs.readdirSync(dir).map((name) => path.join(dir, name));
	} catch {
		return [];
	}
}

function readJson(file: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}
