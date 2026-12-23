// Writes an edit into the user's source and takes it back again, without ever
// writing over something they saved in the meantime. The edit is noted in a
// journal first, so one that a dead process left behind is undone on next start.
// Recovery writes what the journal says, so it trusts little of it.

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * What taking an edit back did:
 * - restored: the file still held exactly the edit; the old text is back.
 * - merged: the file was saved since; only our value was replaced.
 * - unchanged: our value is already gone.
 * - changed: newer changes around our value; the file is left alone.
 * - failed: the file could not be written.
 */
export type TakeBack = "restored" | "merged" | "unchanged" | "changed" | "failed";

export interface Recovery {
	file: string;
	restored: boolean;
}

interface Entry {
	app: string;
	file: string;
	before: string;
	after: string;
	pid: number;
	time: number;
}

/** Characters either side of our value that must still match. Widened until they point at one place. */
const CONTEXT = 20;
/** No synth runs this long, so an older entry's pid now belongs to some other program. */
const STALE_MS = 60 * 60 * 1000;

/** The files an edit can be in: what the source reader parses. */
const SOURCE_FILE = /\.[cm]?[jt]sx?$/i;

/** Journal entries an edit in this process is still working on. */
const held = new Set<string>();

/** A state folder of the user's own. The temp folder won't do: on Linux others can write there. */
export function defaultJournalDir(): string {
	const state = process.env.XDG_STATE_HOME;
	if (state && path.isAbsolute(state)) return path.join(state, "cdklens", "edits");
	const base =
		process.platform === "win32"
			? (process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"))
			: path.join(os.homedir(), ".local", "state");
	return path.join(base, "cdklens", "edits");
}

export function isPutBack(outcome: TakeBack): boolean {
	return outcome !== "changed" && outcome !== "failed";
}

export function notPutBackMessage(file: string): string {
	return `cdkLens could not put ${file} back. It may still hold the value cdkLens wrote: check it.`;
}

/** The text of a source file. Refuses one that writing back as UTF-8 would alter. */
export function readSource(file: string): string {
	const bytes = fs.readFileSync(file);
	const text = bytes.toString("utf8");
	if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error(`${file} is not UTF-8, so cdkLens won't edit it.`);
	return text;
}

/** An edit that is in the file and not yet settled. */
export class PendingEdit {
	private constructor(
		private readonly journal: string,
		private readonly entry: Entry,
	) {}

	/** Notes the edit in the journal, then makes it. */
	static write(journalDir: string, app: string, file: string, before: string, after: string): PendingEdit {
		fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });
		if (!isPrivate(journalDir)) {
			throw new Error(`${journalDir} is not a private folder of yours, so cdkLens won't note edits there.`);
		}

		const entry: Entry = { app: path.resolve(app), file, before, after, pid: process.pid, time: Date.now() };
		const journal = path.join(journalDir, `${entry.time}-${randomBytes(6).toString("hex")}.json`);
		writeWhole(journal, JSON.stringify(entry), 0o600);
		const pending = new PendingEdit(journal, entry);
		try {
			// A save that landed since the edit was worked out must not be lost.
			if (readSource(file) !== before) throw new Error(`${file} changed just now. Refresh and try again.`);
			writeWhole(file, after);
		} catch (err) {
			pending.settle();
			throw err;
		}
		held.add(journal);
		return pending;
	}

	/** Takes our value out of the file. The journal entry stays until `settle`. */
	takeBack(): TakeBack {
		held.delete(this.journal);
		return takeBack(this.entry.file, this.entry.before, this.entry.after);
	}

	/** Forgets the edit: it was taken back, or it stays on purpose. */
	settle(): void {
		held.delete(this.journal);
		fs.rmSync(this.journal, { force: true });
	}
}

/** Goes from `after` back to `before`, keeping anything saved since. */
export function takeBack(file: string, before: string, after: string): TakeBack {
	const { outcome, text } = compare(file, before, after);
	if (text === undefined) return outcome;
	try {
		writeWhole(file, text);
	} catch {
		return "failed";
	}
	return outcome;
}

/** What taking the edit back would do, and the text it would write. Only reads. */
function compare(file: string, before: string, after: string): { outcome: TakeBack; text?: string } {
	let current: string;
	try {
		current = readSource(file);
	} catch {
		return { outcome: "changed" };
	}
	if (current === before) return { outcome: "unchanged" };
	if (current === after) return { outcome: "restored", text: before };

	const { ours, old } = changedPart(before, after);
	const found = countOf(current, ours);
	if (found === 0 && countOf(current, old) === 1) return { outcome: "unchanged" };
	if (found !== 1) return { outcome: "changed" };
	return { outcome: "merged", text: current.replace(ours, () => old) };
}

/**
 * Undoes what dead processes left in the source of this app. Entries of a
 * cdkLens that is still running are its own business.
 */
export function recover(journalDir: string, appDir: string): Recovery[] {
	if (!isPrivate(journalDir)) return [];
	const app = path.resolve(appDir);
	const limit = outerLimit(app);
	const recovered: Recovery[] = [];
	// Newest first: a later edit of the same file sits on top of an earlier one.
	for (const name of fs.readdirSync(journalDir).sort().reverse()) {
		const journal = path.join(journalDir, name);
		const entry = name.endsWith(".json") ? readEntry(journal) : undefined;
		if (!entry || !(entry.app === app || entry.file.startsWith(app + path.sep))) continue;
		if (!isSourceFile(entry.file) || inUse(journal, entry)) continue;
		if (!isWithin(entry.file, limit)) {
			// Never written from here, but the user has to hear that it still holds a previewed value.
			if (entry.app !== app) continue;
			fs.rmSync(journal, { force: true });
			const { outcome } = compare(entry.file, entry.before, entry.after);
			if (outcome !== "unchanged") recovered.push({ file: entry.file, restored: false });
			continue;
		}

		const outcome = takeBack(entry.file, entry.before, entry.after);
		// A failed write is tried again next time.
		if (outcome !== "failed") fs.rmSync(journal, { force: true });
		if (outcome !== "unchanged") recovered.push({ file: entry.file, restored: isPutBack(outcome) });
	}
	return recovered;
}

/**
 * The folder recovery may not write outside of. Apps in a monorepo edit shared
 * files next to them, so it is the repository, and the app only without one.
 */
function outerLimit(app: string): string {
	for (let dir = app; ; dir = path.dirname(dir)) {
		if (fs.existsSync(path.join(dir, ".git"))) return dir;
		if (path.dirname(dir) === dir) return app;
	}
}

/** An existing file of a kind cdkLens edits, symlinks followed. */
function isSourceFile(file: string): boolean {
	try {
		const real = fs.realpathSync(file);
		return SOURCE_FILE.test(real) && fs.statSync(real).isFile();
	} catch {
		return false;
	}
}

/** Does `file` really sit inside `folder`, symlinks followed? */
function isWithin(file: string, folder: string): boolean {
	try {
		const inside = path.relative(fs.realpathSync(folder), fs.realpathSync(file));
		return !(inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside));
	} catch {
		return false;
	}
}

/**
 * Is a running cdkLens still working on this entry? A pid alone can't say,
 * because pids get reused: after a reboot, or after an hour, it is someone
 * else's. Our own pid counts only for edits this process still holds.
 */
function inUse(journal: string, entry: Entry): boolean {
	if (entry.pid === process.pid) return held.has(journal);
	const bootedAt = Date.now() - os.uptime() * 1000;
	if (entry.time < bootedAt || Date.now() - entry.time > STALE_MS) return false;
	try {
		// Signal 0 only asks. It fails for a dead process, and for another user's, which isn't ours either.
		process.kill(entry.pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** A real folder that only we can write to: anyone else could put their text into our source. */
function isPrivate(dir: string): boolean {
	try {
		const stat = fs.lstatSync(dir);
		if (!stat.isDirectory()) return false;
		// Windows has no owner ids or mode bits to look at; the profile folder is already per user.
		if (process.getuid === undefined) return true;
		return stat.uid === process.getuid() && (stat.mode & 0o022) === 0;
	} catch {
		return false;
	}
}

/** An entry, if this is a plain file holding one. */
function readEntry(journal: string): Entry | undefined {
	try {
		if (!fs.lstatSync(journal).isFile()) return undefined;
		const entry = JSON.parse(fs.readFileSync(journal, "utf8")) as Entry;
		const texts = [entry.app, entry.file, entry.before, entry.after];
		const valid =
			texts.every((text) => typeof text === "string") &&
			path.isAbsolute(entry.file) &&
			// A pid of 0 or below would ask about a whole group of processes.
			Number.isInteger(entry.pid) &&
			entry.pid > 0 &&
			Number.isFinite(entry.time);
		return valid ? entry : undefined;
	} catch {
		return undefined;
	}
}

/** Our value and the old one, each between the same surrounding text, so that each names one place. */
function changedPart(before: string, after: string): { ours: string; old: string } {
	let start = 0;
	while (start < before.length && before[start] === after[start]) start++;
	let oldEnd = before.length;
	let newEnd = after.length;
	while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
		oldEnd--;
		newEnd--;
	}

	for (let context = CONTEXT; ; context *= 2) {
		const head = after.slice(Math.max(0, start - context), start);
		const tail = after.slice(newEnd, newEnd + context);
		const ours = head + after.slice(start, newEnd) + tail;
		const old = head + before.slice(start, oldEnd) + tail;
		// Ends at the latest when the context is the whole file.
		if (countOf(after, ours) === 1 && countOf(before, old) === 1) return { ours, old };
	}
}

/** 0, 1, or 2 for "more than once". */
function countOf(text: string, part: string): number {
	const first = text.indexOf(part);
	if (first < 0) return 0;
	return text.indexOf(part, first + 1) < 0 ? 1 : 2;
}

/**
 * Replaces a file in one step, so it is never left half written. Keeps its mode,
 * and writes through a symlink rather than over it.
 */
function writeWhole(file: string, text: string, newMode = 0o644): void {
	const exists = fs.existsSync(file);
	const target = exists ? fs.realpathSync(file) : file;
	// Renaming over a read-only file would work; writing to it shouldn't.
	if (exists) fs.accessSync(target, fs.constants.W_OK);
	const mode = exists ? fs.statSync(target).mode & 0o7777 : newMode;
	const temp = `${target}.${process.pid}.cdklens-tmp`;
	try {
		const handle = fs.openSync(temp, "w", mode);
		try {
			fs.writeFileSync(handle, text, "utf8");
			// The umask trims the mode given to open.
			fs.fchmodSync(handle, mode);
			fs.fsyncSync(handle);
		} finally {
			fs.closeSync(handle);
		}
		fs.renameSync(temp, target);
	} catch (err) {
		fs.rmSync(temp, { force: true });
		// Windows refuses to rename over a file another program has open, and some folders take no new files.
		const code = (err as NodeJS.ErrnoException).code;
		if (!exists || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw err;
		fs.writeFileSync(target, text, "utf8");
	}
}
