import * as vscode from "vscode";
import { normalizeFileKey } from "../core/frames";
import { reachOf } from "../core/trace";
import type { Controller } from "./controller";

/** Above every line that creates resources: how many, and in how many stacks. */
export class ResourceLensProvider implements vscode.CodeLensProvider {
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChangeCodeLenses = this.changed.event;
	/** File -> the lines in it that appear in some resource's creation trace. */
	private linesByFile = new Map<string, number[]>();

	constructor(private readonly controller: Controller) {
		controller.onDidChangeModel(() => {
			this.indexLines();
			this.changed.fire();
		});
		controller.onDidChangeState(() => this.changed.fire());
	}

	provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
		const model = this.controller.model;
		if (!model || !vscode.workspace.getConfiguration("cdkLens").get<boolean>("codeLens.enabled", true)) return [];
		const stale = this.controller.state === "stale" ? " (stale)" : "";

		return (this.linesByFile.get(normalizeFileKey(document.fileName)) ?? [])
			.filter((line) => line >= 1 && line <= document.lineCount)
			.flatMap((line) => {
				const { resources, stacks } = reachOf(model, document.fileName, line);
				if (resources.length === 0) return [];
				const count = `${resources.length} resource${resources.length === 1 ? "" : "s"}`;
				const where = stacks.length > 1 ? ` across ${stacks.length} stacks` : "";
				return new vscode.CodeLens(document.lineAt(line - 1).range, {
					title: `$(telescope)\u00a0${count}${where}${stale}`,
					tooltip: "Inspect what this line creates, and what an edit here would change",
					command: "cdkLens.inspectSite",
					arguments: [document.fileName, line],
				});
			});
	}

	private indexLines() {
		this.linesByFile.clear();
		for (const key of this.controller.model?.frameIndex.keys() ?? []) {
			const separator = key.lastIndexOf(":");
			const file = key.slice(0, separator);
			const line = Number(key.slice(separator + 1));
			this.linesByFile.set(file, [...(this.linesByFile.get(file) ?? []), line]);
		}
	}
}
