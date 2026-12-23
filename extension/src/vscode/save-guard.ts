import * as vscode from "vscode";
import { normalizeFileKey } from "../core/frames";
import { describeMark, type LineMark, markLines, type SaveImpact } from "../core/save-impact";

export type { SaveImpact };

/**
 * After a save that changes resources, marks the lines responsible in the
 * editor. Replacements and deletions also get a warning notification; plain
 * updates only a short status bar message, so normal editing stays quiet.
 */
export class SaveGuard implements vscode.Disposable {
	private marks: LineMark[] = [];
	private readonly risky = vscode.window.createTextEditorDecorationType({
		after: { margin: "0 0 0 2em", color: new vscode.ThemeColor("editorError.foreground"), fontStyle: "italic" },
		backgroundColor: new vscode.ThemeColor("diffEditor.removedLineBackground"),
		isWholeLine: true,
		overviewRulerColor: new vscode.ThemeColor("editorError.foreground"),
		overviewRulerLane: vscode.OverviewRulerLane.Right,
	});
	private readonly harmless = vscode.window.createTextEditorDecorationType({
		after: { margin: "0 0 0 2em", color: new vscode.ThemeColor("editorCodeLens.foreground"), fontStyle: "italic" },
		overviewRulerColor: new vscode.ThemeColor("editorInfo.foreground"),
		overviewRulerLane: vscode.OverviewRulerLane.Right,
	});
	private readonly disposables: vscode.Disposable[] = [this.risky, this.harmless];

	constructor(private readonly showImpact: (impact: SaveImpact) => void) {
		this.disposables.push(vscode.window.onDidChangeVisibleTextEditors(() => this.paint()));
	}

	report(impact: SaveImpact) {
		const level = vscode.workspace.getConfiguration("cdkLens").get<string>("saveGuard", "all");
		if (level === "off") return;
		this.marks = markLines(impact);
		this.paint();

		const { totals, stacks } = impact.diff;
		const deletes = stacks.flatMap((s) => s.resources).filter((r) => r.action === "DELETE").length;
		const resources = `${totals.resources} resource${totals.resources === 1 ? "" : "s"}`;
		const scope = `${resources} in ${totals.stacks} stack${totals.stacks === 1 ? "" : "s"}`;

		if (totals.replacements > 0 || deletes > 0) {
			const what = [totals.replacements > 0 && `replaces ${totals.replacements}`, deletes > 0 && `deletes ${deletes}`]
				.filter(Boolean)
				.join(" and ");
			void vscode.window
				.showWarningMessage(`cdkLens: your last save ${what} of ${scope}.`, "Show Impact", "Dismiss")
				.then((choice) => {
					if (choice === "Show Impact") this.showImpact(impact);
					if (choice === "Dismiss") this.clear();
				});
		} else if (level === "all") {
			vscode.window.setStatusBarMessage(`$(telescope) cdkLens: last save changes ${scope}`, 8000);
		}
	}

	clear() {
		this.marks = [];
		this.paint();
	}

	dispose() {
		for (const d of this.disposables) d.dispose();
	}

	private paint() {
		const isRisky = (mark: LineMark) => mark.replacements + mark.deletes > 0;
		for (const editor of vscode.window.visibleTextEditors) {
			const file = normalizeFileKey(editor.document.fileName);
			const here = this.marks.filter((m) => normalizeFileKey(m.file) === file && m.line <= editor.document.lineCount);
			const decoration = (mark: LineMark): vscode.DecorationOptions => {
				const stacks = [...mark.stacks].map((s) => `\`${s}\``).join(", ");
				return {
					range: editor.document.lineAt(mark.line - 1).range,
					hoverMessage: new vscode.MarkdownString(
						`**cdkLens: last save**\n\n${describeMark(mark)}\n\nStacks: ${stacks}`,
					),
					renderOptions: { after: { contentText: `${isRisky(mark) ? "⚠" : "●"} ${describeMark(mark)}` } },
				};
			};
			editor.setDecorations(this.risky, here.filter(isRisky).map(decoration));
			editor.setDecorations(this.harmless, here.filter((m) => !isRisky(m)).map(decoration));
		}
	}
}
