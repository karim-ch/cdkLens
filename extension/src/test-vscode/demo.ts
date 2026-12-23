// Runs inside VS Code for the scripts that take pictures: the extension on
// made-up AWS answers, until the window is closed. CDKLENS_SCENE says what is open.

import * as path from "node:path";
import * as vscode from "vscode";
import type { TestApi } from "../extension";
import { installDemoAws } from "./demo-aws";

export async function run() {
	const demo = installDemoAws();
	const api: TestApi = await vscode.extensions.getExtension("karim-ch.cdklens")?.activate();
	if (process.env.CDKLENS_SCENE === "editor") await openEditor(api);
	else await openDashboard(api, demo);
	await new Promise(() => {});
}

/** The shared construct with its CodeLens, next to the explorer, signed in to AWS. */
async function openEditor(api: TestApi) {
	const root = vscode.workspace.workspaceFolders?.[0].uri.fsPath as string;
	const file = vscode.Uri.file(path.join(root, "lib", "constructs", "api-service.ts"));
	// The explorer first: VS Code asks for no CodeLens when the focus leaves a file it just opened.
	await vscode.commands.executeCommand("cdkLens.explorer.focus");
	const editor = await vscode.window.showTextDocument(file, { preview: false });
	const line = editor.document.positionAt(editor.document.getText().indexOf("constructor(")).line;
	editor.selection = new vscode.Selection(line, 0, line, 0);
	editor.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.AtTop);
	await api.live.connect({ quiet: true });
}

/** The dashboard alone. The first sign-in fails, to show that too. */
async function openDashboard(api: TestApi, demo: ReturnType<typeof installDemoAws>) {
	demo.signInError = "Token is expired";
	api.live.onDidChange(() => {
		if (api.live.error) demo.signInError = undefined;
	});
	await vscode.commands.executeCommand("workbench.action.closeSidebar");
	await vscode.commands.executeCommand("cdkLens.openMap");
}
