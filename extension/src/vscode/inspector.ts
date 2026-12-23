// The inspector panel: one webview, reused for whichever construct or line of
// code the user picks. It builds the data (see inspector-data.ts), posts it to
// the page, and runs the edits the page asks for.

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { findNode } from "../core/assembly";
import type { AssemblyModel, SourceFrame } from "../core/model";
import { notPutBackMessage } from "../core/pending-edit";
import { toSource } from "../core/source";
import { lineDiff } from "../core/text-diff";
import { traceConstruct } from "../core/trace";
import type { Controller } from "./controller";
import { constructView, frameAt, impactView, type Layer, liveView, siteView } from "./inspector-data";
import type { LiveService } from "./live";
import type { SaveImpact } from "./save-guard";
import { webviewHtml } from "./webview";

type Target =
	| { mode: "construct"; path: string }
	| { mode: "site"; file: string; line: number }
	/** Only showing a result, such as the impact of a save. */
	| { mode: "none" };

type Message = { type: string; [key: string]: unknown };

export class Inspector implements vscode.Disposable {
	private panel?: vscode.WebviewPanel;
	private target?: Target;
	/** The layers currently on screen. Edits refer to them by index. */
	private layers: Layer[] = [];
	/** The last applied edit: the file before it, and the file right after it. */
	private lastApplied?: { file: string; before: string; after: string };
	/** Bumped on every render, so slow work started for an older render can tell it's stale. */
	private renderId = 0;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly controller: Controller,
		private readonly iconServices: string[],
		private readonly live: LiveService,
	) {
		this.disposables.push(
			controller.onDidChangeModel(() => {
				this.forgetAppliedIfChanged();
				if (this.panel) this.render();
			}),
			controller.onDidChangeState((state) => this.post({ type: "state", state })),
			live.onDidChange(() => this.panel && this.render()),
		);
	}

	showConstruct(nodePath: string) {
		this.show({ mode: "construct", path: nodePath });
	}

	showSite(file: string, line: number) {
		this.show({ mode: "site", file, line });
	}

	/** The impact of the user's last save, with no edit attached. */
	showSaveImpact(impact: SaveImpact) {
		this.show(this.target ?? { mode: "none" });
		this.post({
			type: "result",
			result: {
				kind: "save",
				ok: true,
				files: impact.files.map((f) => this.relative(f)),
				diff: impactView(impact.diff, [impact.after, impact.before]),
			},
		});
	}

	dispose() {
		this.panel?.dispose();
		for (const d of this.disposables) d.dispose();
	}

	private show(target: Target) {
		this.target = target;
		if (this.panel) {
			this.panel.reveal(undefined, true);
		} else {
			const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
			this.panel = vscode.window.createWebviewPanel("cdkLens.inspector", "cdkLens", vscode.ViewColumn.Beside, {
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [media],
			});
			this.panel.iconPath = vscode.Uri.joinPath(media, "cdklens.svg");
			this.panel.webview.html = webviewHtml(
				this.panel.webview,
				this.context.extensionUri,
				"inspector",
				this.iconServices,
			);
			this.panel.onDidDispose(() => (this.panel = undefined), null, this.disposables);
			this.panel.webview.onDidReceiveMessage((message: Message) => this.onMessage(message), null, this.disposables);
		}
		this.render();
	}

	/**
	 * Renders twice. First without the type checker, which is instant, then
	 * again with it, which can take seconds the first time CDK's types load. The
	 * second pass fills in enum dropdowns and values defined in other files.
	 */
	private render() {
		const model = this.controller.model;
		const target = this.target;
		if (!model || !this.panel || !target || target.mode === "none") {
			this.post({ type: "empty", state: this.controller.state });
			return;
		}
		const renderId = ++this.renderId;
		const stale = this.controller.state === "stale";

		try {
			const fast = this.buildView(model, target, false);
			const resolving = this.layers.some((layer) => layer.site.props.some((prop) => prop.pending));
			this.post({ type: "view", view: { ...fast, stale, resolving } });
			void this.renderLive(model, renderId);
			if (!resolving) return;

			// Give the webview a moment to paint before the type checker blocks the extension host.
			setTimeout(() => {
				if (renderId !== this.renderId || this.controller.model !== model) return;
				try {
					this.post({ type: "view", view: { ...this.buildView(model, target, true), stale } });
				} catch (err) {
					this.post({ type: "error", message: messageOf(err) });
				}
			}, 60);
		} catch (err) {
			this.post({ type: "error", message: messageOf(err) });
		}
	}

	private buildView(model: AssemblyModel, target: Exclude<Target, { mode: "none" }>, typed: boolean) {
		const relative = (file: string) => this.relative(file);
		if (target.mode === "construct") {
			this.layers = this.readLayers(traceConstruct(model, target.path), typed);
			return constructView(model, target.path, this.layers, relative);
		}
		const frame = frameAt(model, target.file, target.line);
		this.layers = frame ? this.readLayers([frame], typed) : [];
		return siteView(model, target.file, target.line, this.layers, relative);
	}

	private readLayers(frames: SourceFrame[], typed: boolean): Layer[] {
		const source = this.controller.session!.source;
		return frames.map((frame) => {
			try {
				return { frame, site: source.inspectCallSite(frame, typed) };
			} catch (err) {
				// An unreadable file shouldn't hide the rest of the chain.
				return { frame, site: { ...frame, kind: "unknown", callee: "", props: [], snippet: messageOf(err) } };
			}
		});
	}

	/** What is deployed for the construct's stack. Read-only, and only once connected. */
	private async renderLive(model: AssemblyModel, renderId: number) {
		const target = this.target;
		const node = target?.mode === "construct" ? findNode(model.root, target.path) : undefined;
		const stack = node?.stackPath ? model.stacks.get(node.stackPath) : undefined;
		if (!node || !stack) {
			this.post({ type: "live", live: undefined });
			return;
		}
		if (!this.live.connected) {
			this.post({ type: "live", live: { connected: false, profile: this.live.profile } });
			return;
		}

		const header = { connected: true, profile: this.live.profile, stackName: stack.stackName };
		this.post({ type: "live", live: { ...header, loading: true } });
		try {
			const detail = await this.live.detail(model, stack);
			if (!detail || renderId !== this.renderId) return;
			const logGroups = this.live.logGroups(detail, stack, node.path).map((group) => group.name);
			this.post({ type: "live", live: { ...header, ...liveView(model, node.path, detail, logGroups) } });
		} catch (err) {
			if (renderId === this.renderId) this.post({ type: "live", live: { ...header, error: messageOf(err) } });
		}
	}

	private async onMessage(message: Message) {
		const text = (key: string) => String(message[key]);
		const account = message.account ? text("account") : undefined;
		try {
			switch (message.type) {
				case "ready":
					return this.render();
				case "open":
					return await openAt(text("file"), Number(message.line), Number(message.column ?? 1));
				case "inspect":
					return this.showConstruct(text("path"));
				case "stack":
					return void (await vscode.commands.executeCommand("cdkLens.openMap", text("path")));
				case "reveal":
					return void (await vscode.commands.executeCommand("cdkLens.revealInExplorer", text("path")));
				case "refresh":
					return void (await this.controller.refresh());
				case "edit":
					return await this.edit(Number(message.layer), Number(message.prop), text("value"), message.preview === true);
				case "undo":
					return await this.undo();
				case "connectAws":
					return void (await this.live.connect());
				case "liveRefresh":
					this.live.invalidate();
					return this.render();
				case "openUrl":
					return await openWebPage(message.url);
				case "recentLogs": {
					const events = await this.live.recentLogs(text("region"), text("group"), account);
					return this.post({ type: "logs", group: message.group, events });
				}
				case "tailLogs":
					return this.live.tail(text("region"), text("group"), account);
			}
		} catch (err) {
			this.post({ type: "error", message: messageOf(err) });
		}
	}

	private async edit(layerIndex: number, propIndex: number, raw: string, preview: boolean) {
		const session = this.controller.session;
		const prop = this.layers[layerIndex]?.site.props[propIndex];
		if (!session || !prop?.editable || !prop.anchor || prop.anchorText === undefined) {
			throw new Error("This value can no longer be edited. Refresh and try again.");
		}
		const anchor = prop.anchor;
		if (prop.type === "enum" && prop.options && !prop.options.includes(raw)) {
			throw new Error(`"${raw}" is not one of the choices for "${prop.keyPath.join(".")}".`);
		}
		const newSource = toSource(raw, prop.type, prop.anchorText);
		if (newSource === prop.anchorText) throw new Error("That is already the current value.");

		// Writing under an unsaved editor would lose either our edit or the user's.
		const editor = vscode.workspace.textDocuments.find((d) => samePath(d.fileName, anchor.file));
		if (editor?.isDirty) throw new Error(`${path.basename(anchor.file)} has unsaved changes. Save it first.`);

		const verb = preview ? "Previewing" : "Applying";
		this.post({ type: "busy", text: `${verb}: patching source and resynthesizing the whole app` });
		this.controller.markOwnWrite();
		const modelBefore = session.model;
		const outcome = await session.edit(anchor, prop.anchorText, newSource, preview);
		this.controller.markOwnWrite();

		// Typing during the synth leaves an unsaved editor that may hold the value just taken out of the file.
		const dirty = vscode.workspace.textDocuments.some((d) => samePath(d.fileName, anchor.file) && d.isDirty);
		if (outcome.reverted && dirty) {
			void vscode.window.showWarningMessage(
				`cdkLens: ${path.basename(anchor.file)} was edited while the synth ran. Check the unsaved editor for ${newSource} before saving.`,
			);
		}

		if (!preview && outcome.ok) {
			this.lastApplied = { file: outcome.file, before: outcome.sourceBefore, after: outcome.sourceAfter };
			this.controller.modelReplaced();
		}
		this.post({
			type: "result",
			result: {
				preview,
				ok: outcome.ok,
				reverted: outcome.reverted,
				notRestored: outcome.notRestored,
				durationMs: outcome.synth.durationMs,
				file: outcome.file,
				rel: this.relative(outcome.file),
				key: prop.keyPath.join("."),
				from: prop.anchorText,
				to: newSource,
				// Enough for "Apply this change" to replay a preview.
				layer: layerIndex,
				prop: propIndex,
				raw,
				diff: outcome.diff && impactView(outcome.diff, [session.model, modelBefore]),
				sourceDiff: lineDiff(outcome.sourceBefore, outcome.sourceAfter),
				note: outcome.note,
				output: outcome.ok ? undefined : outcome.synth.output.split(/\r?\n/).slice(-40).join("\n"),
				canUndo: !preview && outcome.ok,
			},
		});
	}

	/**
	 * Once the file no longer holds exactly the applied edit (reverted by hand,
	 * or edited further), the result card is history and Undo must not run.
	 */
	private forgetAppliedIfChanged(): boolean {
		if (!this.lastApplied) return false;
		let current: string | undefined;
		try {
			current = fs.readFileSync(this.lastApplied.file, "utf8");
		} catch {}
		if (current === this.lastApplied.after) return false;
		this.lastApplied = undefined;
		this.post({ type: "result-stale" });
		return true;
	}

	private async undo() {
		const session = this.controller.session;
		if (!session || !this.lastApplied) return;
		// Undo writes the whole file back; refuse if that would overwrite later work.
		if (this.forgetAppliedIfChanged()) return;
		this.post({ type: "busy", text: "Undoing: restoring the file and resynthesizing" });
		this.controller.markOwnWrite();
		const { file, before, after } = this.lastApplied;
		const { restored, synth } = await session.undo(file, before, after);
		this.lastApplied = undefined;
		if (!restored) throw new Error(notPutBackMessage(file));
		this.controller.modelReplaced();
		this.post({ type: "undone", ok: synth?.ok });
	}

	private post(message: unknown) {
		void this.panel?.webview.postMessage(message);
	}

	private relative(file: string): string {
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		return root ? path.relative(root, file) : file;
	}
}

/** Opens a link in the browser. The page shows text from AWS, so only https is accepted. */
export async function openWebPage(url: unknown) {
	if (typeof url !== "string" || !url.startsWith("https://")) throw new Error("Only https links can be opened.");
	// VS Code opens a string as it is. A Uri is re-encoded, which breaks the console's "#/...?id=..." links.
	await vscode.env.openExternal(url as unknown as vscode.Uri);
}

export async function openAt(file: string, line: number, column = 1) {
	const document = await vscode.workspace.openTextDocument(file);
	const editor = await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.One });
	const position = new vscode.Position(Math.max(0, line - 1), Math.max(0, column - 1));
	editor.selection = new vscode.Selection(position, position);
	editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

function samePath(a: string, b: string): boolean {
	return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
