// Starts a real VS Code on the sample app with made-up AWS answers, driven by
// Playwright. Shared by screenshots.mjs and readme-images.mjs.

import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { _electron } from "playwright-core";

const { EXTENSION, makeScratch } = createRequire(import.meta.url)("../dist/test-vscode/scratch.js");

const SETTINGS = {
	"chat.disableAIFeatures": true,
	"telemetry.telemetryLevel": "off",
	"update.mode": "none",
	"window.commandCenter": false,
	"window.title": "cdkLens",
	"workbench.colorTheme": "Default Dark Modern",
	"workbench.layoutControl.enabled": false,
	"workbench.secondarySideBar.defaultVisibility": "hidden",
	"workbench.startupEditor": "none",
};

/** `scene` is what demo.ts sets up; `environments` gives the sample app two to switch between. */
export async function openVsCode(scene, { settings = {}, environments = true } = {}) {
	if (!process.env.VSCODE_PATH) throw new Error("Set VSCODE_PATH to a VS Code executable.");
	const scratch = makeScratch({ environments });
	const applySettings = (more) => {
		fs.mkdirSync(path.dirname(scratch.settingsFile), { recursive: true });
		fs.writeFileSync(scratch.settingsFile, JSON.stringify({ ...SETTINGS, ...settings, ...more }));
	};
	applySettings();

	const env = { ...process.env, ...scratch.env, CDKLENS_SCENE: scene };
	const app = await _electron.launch({
		executablePath: process.env.VSCODE_PATH,
		args: [
			...scratch.args,
			`--extensionDevelopmentPath=${EXTENSION}`,
			`--extensionTestsPath=${path.join(EXTENSION, "dist/test-vscode/demo.js")}`,
		],
		env: Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined)),
	});
	const window = await app.firstWindow();

	/** The webview's own document, two frames deep, found by an element only it has. */
	const webview = async (selector) => {
		const shows = (frame) =>
			frame
				.locator(selector)
				.first()
				.isVisible()
				.catch(() => false);
		for (let i = 0; i < 300; i++) {
			for (const frame of window.frames()) if (await shows(frame)) return frame;
			await window.waitForTimeout(200);
		}
		throw new Error(`No webview shows ${selector}`);
	};
	const resize = (size) =>
		app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), size);
	const close = async () => {
		await app.close();
		scratch.remove();
	};
	return { window, webview, resize, applySettings, close, folder: scratch.app };
}
