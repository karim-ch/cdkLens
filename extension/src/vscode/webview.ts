import * as crypto from "node:crypto";
import * as vscode from "vscode";

/** Shell for a webview page: base styles, `<page>.css`, common.js and the page's scripts in order, strict CSP. */
export function webviewHtml(
	webview: vscode.Webview,
	extensionUri: vscode.Uri,
	page: string,
	iconServices: string[],
	scripts = [`${page}.js`],
): string {
	const media = vscode.Uri.joinPath(extensionUri, "media");
	const uri = (...p: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(media, ...p)).toString();
	const nonce = crypto.randomBytes(16).toString("base64");
	const icons = Object.fromEntries(iconServices.map((s) => [s, uri("icons", `${s}.svg`)]));
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<link rel="stylesheet" href="${uri("base.css")}" />
<link rel="stylesheet" href="${uri(`${page}.css`)}" />
<title>cdkLens</title>
</head>
<body>
<div id="app" class="app"></div>
<script nonce="${nonce}">window.CDKLENS_ICONS = ${JSON.stringify(icons)};</script>
${["common.js", ...scripts].map((file) => `<script nonce="${nonce}" src="${uri(file)}"></script>`).join("\n")}
</body>
</html>`;
}
