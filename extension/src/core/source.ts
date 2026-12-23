// Reads and edits the CDK source behind a stack frame. Given "this file, this
// line, this column", it finds the `new X(this, "Id", {...})` call there, works
// out which of its props are plain values that are safe to edit, and puts a new
// value in its place without touching a single other byte of the file.

import * as fs from "node:fs";
import {
	IndentationText,
	type Node,
	type ObjectLiteralExpression,
	Project,
	type PropertyDeclaration,
	type SourceFile,
	SyntaxKind,
} from "ts-morph";
import { readSource } from "./pending-edit";

/** A position in a file, 1-based, as V8 reports it in stack traces. */
export interface Anchor {
	file: string;
	line: number;
	column: number;
}

export interface PropInfo {
	/** Where the prop sits in the props object: `partitionKey: { name }` is ["partitionKey", "name"]. */
	keyPath: string[];
	/** The value as written in the source. */
	text: string;
	editable: boolean;
	/** "string", "number", "boolean", "enum", or "duration:<unit>" for `Duration.<unit>(n)`. */
	type?: string;
	/** What an input shows: the literal, or the number inside `Duration.days(n)`. */
	value?: string;
	/** For enums: every valid choice, e.g. all of `RemovalPolicy.*`. */
	options?: string[];
	/** Why a value can't be edited here. */
	reason?: string;
	/** Where an edit lands. For a value defined elsewhere, this is the definition. */
	anchor?: Anchor;
	/** The text at `anchor` when inspected. An edit is refused if it has changed since. */
	anchorText?: string;
	/** Set when `editable` came from following a name to the literal it holds. */
	definedAt?: Anchor & { name: string };
	/** Left unresolved by a fast pass that skipped the type checker. */
	pending?: boolean;
	line: number;
}

export interface CallSite extends Anchor {
	kind: "new" | "call" | "super" | "unknown";
	/** e.g. "dynamodb.Table" or "this.addService". */
	callee: string;
	/** The second argument, when it's a string literal: the construct id. */
	constructId?: string;
	props: PropInfo[];
	/** The source line, trimmed, for display. */
	snippet: string;
	/** Why nothing here can be edited, for sources cdkLens only reads. */
	note?: string;
}

const PYTHON_FILE = /\.pyw?$/i;
export const PYTHON_EDIT_NOTE = "Editing values in Python is not supported yet";

/** Python sources are traced but not parsed: only the line is shown. */
function pythonSite(at: Anchor): CallSite {
	let text = "";
	try {
		text = fs.readFileSync(at.file, "utf8");
	} catch {}
	const snippet = text.split(/\r?\n/)[at.line - 1]?.trim() ?? "";
	return { ...at, kind: "unknown", callee: "", props: [], snippet, note: PYTHON_EDIT_NOTE };
}

/** `{ a: { b: { c: 1 } } }` is flattened this deep; anything deeper shows as one value. */
const MAX_NESTING = 3;

type Classified = { type: string; value: string; options?: string[] };

/**
 * One TypeScript project for the whole session. Loading CDK's type definitions
 * is the slow part, so the project stays alive and files are re-read from disk
 * whenever they change.
 */
export class SourceIndex {
	private readonly project = new Project({
		manipulationSettings: { indentationText: IndentationText.Tab },
		compilerOptions: { allowJs: true, skipLibCheck: true, esModuleInterop: true },
	});
	private readonly knownMtimes = new Map<string, number>();
	/** Files the type checker opened on its own, to resolve a name. The project doesn't list those. */
	private readonly resolvedFiles = new Set<SourceFile>();

	/**
	 * The call a stack frame points at, with its props. With `typed` false, the
	 * type checker is skipped: much faster, but enum choices and values defined
	 * in other files come back `pending`.
	 */
	inspectCallSite(at: Anchor, typed = true): CallSite {
		if (PYTHON_FILE.test(at.file)) return pythonSite(at);
		const file = this.open(at.file);
		const snippet = file.getFullText().split(/\r?\n/)[at.line - 1]?.trim() ?? "";
		const base = { ...at, file: file.getFilePath(), snippet };

		const token = file.getDescendantAtPos(positionOf(file, at));
		const call = token
			?.getAncestors()
			.find((node) => node.isKind(SyntaxKind.NewExpression) || node.isKind(SyntaxKind.CallExpression));
		if (!call) return { ...base, kind: "unknown", callee: "", props: [] };

		const expression = call.asKind(SyntaxKind.NewExpression) ?? call.asKindOrThrow(SyntaxKind.CallExpression);
		const callee = expression.getExpression();
		const args = expression.getArguments();
		// Props are conventionally the last object argument: new X(scope, id, props).
		const props = [...args].reverse().find((arg) => arg.isKind(SyntaxKind.ObjectLiteralExpression));

		return {
			...base,
			kind: call.isKind(SyntaxKind.NewExpression) ? "new" : callee.isKind(SyntaxKind.SuperKeyword) ? "super" : "call",
			callee: callee.getText(),
			constructId: args[1]?.asKind(SyntaxKind.StringLiteral)?.getLiteralText(),
			props: props ? this.readProps(props as ObjectLiteralExpression, [], typed) : [],
		};
	}

	/**
	 * The file as it is, and with the value at `anchor` replaced by `newSource`.
	 * Writes nothing. Refuses if the text there is no longer `expectedText`, so an
	 * edit made against a stale inspection can't land in the wrong place.
	 */
	withValue(anchor: Anchor, expectedText: string, newSource: string): { before: string; after: string } {
		if (PYTHON_FILE.test(anchor.file)) throw new Error(`${PYTHON_EDIT_NOTE}.`);
		const file = this.open(anchor.file);
		const stale = () =>
			new Error(`Source changed since it was inspected (${anchor.file}:${anchor.line}). Refresh and try again.`);

		// The token at the anchor is only the start of the value: `Duration.days(14)`
		// starts with the identifier `Duration`. Climb to the outermost node that
		// starts at the same spot until its text is the value we expect.
		const start = positionOf(file, anchor);
		let target = file.getDescendantAtPos(start);
		for (const ancestor of target?.getAncestors() ?? []) {
			if (target?.getText() === expectedText || ancestor.getStart() !== start) break;
			target = ancestor;
		}
		if (!target || target.getText() !== expectedText) throw stale();

		// ts-morph normalizes line endings, so the edit is spliced into the raw
		// file instead. CRLF files, BOMs and everything else stay byte-for-byte.
		const before = readSource(anchor.file);
		const from = offsetInRaw(before, file.getLineAndColumnAtPos(target.getStart()));
		const to = offsetInRaw(before, file.getLineAndColumnAtPos(target.getEnd()));
		if (before.slice(from, to).replace(/\r\n/g, "\n") !== expectedText.replace(/\r\n/g, "\n")) throw stale();

		return { before, after: before.slice(0, from) + newSource + before.slice(to) };
	}

	private open(path: string): SourceFile {
		this.reloadChangedFiles();
		const file = this.project.getSourceFile(path) ?? this.project.addSourceFileAtPath(path);
		this.knownMtimes.set(file.getFilePath(), mtimeOf(file.getFilePath()));
		return file;
	}

	private reloadChangedFiles() {
		for (const file of new Set([...this.project.getSourceFiles(), ...this.resolvedFiles])) {
			const path = file.getFilePath();
			if (path.includes("/node_modules/")) continue;
			const mtime = mtimeOf(path);
			if (this.knownMtimes.get(path) === mtime) continue;
			file.refreshFromFileSystemSync();
			this.knownMtimes.set(path, mtime);
		}
	}

	private readProps(object: ObjectLiteralExpression, parentPath: string[], typed: boolean): PropInfo[] {
		const props: PropInfo[] = [];
		for (const member of object.getProperties()) {
			const line = member.getStartLineNumber();

			const assignment = member.asKind(SyntaxKind.PropertyAssignment);
			if (assignment) {
				const keyPath = [...parentPath, assignment.getName().replace(/^["']|["']$/g, "")];
				const value = assignment.getInitializerOrThrow();
				const nested = value.asKind(SyntaxKind.ObjectLiteralExpression);
				if (nested && keyPath.length < MAX_NESTING) props.push(...this.readProps(nested, keyPath, typed));
				else props.push(this.readValue(keyPath, value, line, typed));
				continue;
			}

			// `{ vpc }` is short for `{ vpc: vpc }`.
			const shorthand = member.asKind(SyntaxKind.ShorthandPropertyAssignment);
			if (shorthand) {
				props.push(this.readName([...parentPath, shorthand.getName()], shorthand.getNameNode(), line, typed));
				continue;
			}

			const spread = member.asKind(SyntaxKind.SpreadAssignment);
			props.push({
				keyPath: [...parentPath, spread ? `...${spread.getExpression().getText()}` : member.getKindName()],
				text: member.getText().slice(0, 80),
				editable: false,
				line,
				reason: spread ? "spread of another object" : "unsupported property shape",
			});
		}
		return props;
	}

	private readValue(keyPath: string[], value: Node, line: number, typed: boolean): PropInfo {
		const literal = classify(value, typed);
		if (literal) {
			const anchor = anchorOf(value);
			return { keyPath, text: value.getText(), editable: true, line, anchor, anchorText: value.getText(), ...literal };
		}
		if (value.isKind(SyntaxKind.Identifier) || value.isKind(SyntaxKind.PropertyAccessExpression)) {
			return this.readName(keyPath, value, line, typed);
		}
		return { keyPath, text: oneLine(value.getText()), editable: false, line, reason: whyNotEditable(value) };
	}

	/** A value given by name: follow it to the literal it holds, when there is one. */
	private readName(keyPath: string[], name: Node, line: number, typed: boolean): PropInfo {
		const unresolved = { keyPath, text: oneLine(name.getText()), editable: false, line };
		if (!typed) return { ...unresolved, pending: true, reason: "resolving…" };

		const definition = definitionOf(name);
		if (!definition) return { ...unresolved, reason: "a variable, not a literal" };

		// A constructor parameter or props field: the real value comes from the caller.
		if (
			definition.isKind(SyntaxKind.Parameter) ||
			definition.isKind(SyntaxKind.PropertySignature) ||
			definition.isKind(SyntaxKind.BindingElement)
		) {
			return { ...unresolved, reason: "passed in by the caller; edit it one layer up" };
		}

		const declaration =
			definition.asKind(SyntaxKind.VariableDeclaration) ?? definition.asKind(SyntaxKind.PropertyAssignment);
		const value = declaration?.getInitializer();
		const literal = value && classify(value, true);
		if (!declaration || !value || !literal) return { ...unresolved, reason: "computed in code" };

		this.resolvedFiles.add(value.getSourceFile());
		const anchor = anchorOf(value);
		return {
			keyPath,
			text: name.getText(),
			editable: true,
			line,
			anchor,
			anchorText: value.getText(),
			definedAt: { ...anchor, name: declaration.getName() },
			...literal,
		};
	}
}

/** Turns what was typed in the inspector back into source code for that kind of value. */
export function toSource(raw: string, type: string | undefined, originalText?: string): string {
	if (type === "number" || type?.startsWith("duration:")) {
		// Number("") is 0; an empty field must not quietly become zero.
		const n = raw.trim() === "" ? Number.NaN : Number(raw);
		if (!Number.isFinite(n)) throw new Error(`"${raw}" is not a number`);
		if (type === "number") return String(n);
		// Keep however the original referred to Duration, e.g. `cdk.Duration.days`.
		const callee = originalText?.match(/^([\w.]*Duration\.\w+)\(/)?.[1] ?? `Duration.${type.split(":")[1]}`;
		return `${callee}(${n})`;
	}
	if (type === "boolean") return raw === "true" ? "true" : "false";
	if (type === "enum") return raw;
	// Strings keep their original quote style.
	if (originalText?.startsWith("'")) return `'${raw.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
	return JSON.stringify(raw);
}

/**
 * Is this a value we can safely offer as an input? Literals, `Duration.x(n)`,
 * and named fixed values such as enum members. Anything computed is not.
 */
function classify(value: Node, typed: boolean): Classified | undefined {
	const string = value.asKind(SyntaxKind.StringLiteral) ?? value.asKind(SyntaxKind.NoSubstitutionTemplateLiteral);
	if (string) return { type: "string", value: string.getLiteralText() };
	if (value.isKind(SyntaxKind.NumericLiteral)) return { type: "number", value: value.getText() };
	if (value.isKind(SyntaxKind.PrefixUnaryExpression) && /^-\d/.test(value.getText())) {
		return { type: "number", value: value.getText() };
	}
	if (value.isKind(SyntaxKind.TrueKeyword) || value.isKind(SyntaxKind.FalseKeyword)) {
		return { type: "boolean", value: value.getText() };
	}

	const call = value.asKind(SyntaxKind.CallExpression);
	if (call) {
		const callee = call.getExpression().getText();
		const unit = callee.match(/(?:^|\.)Duration\.(millis|seconds|minutes|hours|days)$/)?.[1];
		const [amount, ...rest] = call.getArguments();
		if (unit && amount?.isKind(SyntaxKind.NumericLiteral) && rest.length === 0) {
			return { type: `duration:${unit}`, value: amount.getText() };
		}
	}

	if (typed && value.isKind(SyntaxKind.PropertyAccessExpression)) {
		const options = fixedChoices(value);
		if (options) return { type: "enum", value: value.getText(), options };
	}
	return undefined;
}

/**
 * The other values `Foo.BAR` could be. CDK has two shapes for this: real enums
 * (`RemovalPolicy.DESTROY`) and classes with `static readonly` instances of
 * themselves (`lambda.Runtime.NODEJS_20_X`). Both are read from the type
 * checker, so every CDK enum works without a hardcoded list.
 */
function fixedChoices(access: Node): string[] | undefined {
	try {
		const property = access.asKindOrThrow(SyntaxKind.PropertyAccessExpression);
		const type = property.getType();
		const owner = property.getExpression().getText();
		const declarations = type.getSymbol()?.getDeclarations() ?? [];

		if (type.isEnumLiteral()) {
			const member = declarations.find((d) => d.isKind(SyntaxKind.EnumMember));
			const enumDeclaration = member?.getParentIfKind(SyntaxKind.EnumDeclaration);
			return enumDeclaration?.getMembers().map((m) => `${owner}.${m.getName()}`);
		}

		if (!declarations.some((d) => d.isKind(SyntaxKind.ClassDeclaration))) return undefined;
		const siblings = property
			.getExpression()
			.getType()
			.getProperties()
			.map((symbol) => symbol.getDeclarations()[0])
			.filter((d): d is PropertyDeclaration => d?.isKind(SyntaxKind.PropertyDeclaration) ?? false)
			.filter((d) => d.isStatic() && d.isReadonly() && d.getType().getText() === type.getText());
		return siblings.length > 1 ? siblings.map((d) => `${owner}.${d.getName()}`) : undefined;
	} catch {
		// No type information for this file. The value just isn't offered as a dropdown.
		return undefined;
	}
}

function definitionOf(name: Node): Node | undefined {
	const identifier =
		name.asKind(SyntaxKind.Identifier) ?? name.asKind(SyntaxKind.PropertyAccessExpression)?.getNameNode();
	try {
		const definitions = identifier?.getDefinitionNodes() ?? [];
		// Several definitions (overloads, unions) means no single place to edit.
		return definitions.length === 1 ? definitions[0] : undefined;
	} catch {
		return undefined;
	}
}

function whyNotEditable(value: Node): string {
	switch (value.getKind()) {
		case SyntaxKind.TemplateExpression:
			return "built from a template string";
		case SyntaxKind.ConditionalExpression:
			return "chosen by a condition";
		case SyntaxKind.ArrayLiteralExpression:
			return "a list";
		case SyntaxKind.NewExpression:
			return "another construct or object";
		case SyntaxKind.CallExpression:
			return "computed by a function call";
		case SyntaxKind.ArrowFunction:
		case SyntaxKind.FunctionExpression:
			return "a function";
		default:
			return "computed in code";
	}
}

function positionOf(file: SourceFile, at: { line: number; column: number }): number {
	return file.compilerNode.getPositionOfLineAndCharacter(at.line - 1, at.column - 1);
}

function anchorOf(node: Node): Anchor {
	const file = node.getSourceFile();
	return { file: file.getFilePath(), ...file.getLineAndColumnAtPos(node.getStart()) };
}

/** Converts a 1-based line and column to an offset in the file as it is on disk (CRLF, BOM and all). */
function offsetInRaw(raw: string, at: { line: number; column: number }): number {
	let offset = raw.charCodeAt(0) === 0xfeff ? 1 : 0;
	for (let line = 1; line < at.line; line++) {
		const newline = raw.indexOf("\n", offset);
		if (newline < 0) return raw.length;
		offset = newline + 1;
	}
	return offset + at.column - 1;
}

function mtimeOf(file: string): number {
	try {
		return fs.statSync(file).mtimeMs;
	} catch {
		return 0;
	}
}

function oneLine(text: string): string {
	const flat = text.replace(/\s+/g, " ");
	return flat.length > 80 ? `${flat.slice(0, 77)}...` : flat;
}
