import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

export { serviceOf } from "../core/services";

/** The official AWS architecture icons bundled in media/icons, one per service. */
export class Icons {
	private readonly available = new Set<string>();

	constructor(private readonly mediaDir: string) {
		const dir = path.join(mediaDir, "icons");
		if (!fs.existsSync(dir)) return;
		for (const file of fs.readdirSync(dir)) {
			if (file.endsWith(".svg")) this.available.add(path.basename(file, ".svg"));
		}
	}

	/** A tree item icon: the service's own icon, or a generic codicon. */
	forService(service: string | undefined, fallback: string): vscode.ThemeIcon | vscode.Uri {
		if (service && this.available.has(service))
			return vscode.Uri.file(path.join(this.mediaDir, "icons", `${service}.svg`));
		return new vscode.ThemeIcon(fallback);
	}

	/** Every service with a bundled icon, for the webviews. */
	list(): string[] {
		return [...this.available];
	}
}
