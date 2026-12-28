// Takes every picture the README shows, and records its two demos, in a real VS Code.
//
//   VSCODE_PATH=<VS Code executable> npm run readme-images
//
// Needs ffmpeg for the demos. Each is also saved as an MP4, which git ignores.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { openVsCode } from "./open-vscode.mjs";

const IMAGES = fileURLToPath(new URL("../../docs/images/", import.meta.url));
/** Small windows: GitHub shows a README picture about 830 px wide, and the text has to stay readable. */
const WIDE = [1200, 760];
const DEMO = [1120, 680];
const TABLE_LENS = "6 resources across 6 stacks";

const vscode = await openVsCode("editor", {
	environments: false,
	settings: { "editor.minimap.enabled": false, "editor.fontSize": 13, "workbench.tips.enabled": false },
});
const { window, webview } = vscode;
const pause = (ms) => window.waitForTimeout(ms);

/** Runs a command from the palette, by its full name. */
async function run(command) {
	await window.keyboard.press("F1");
	await window.locator(".quick-input-widget input").first().fill(`>${command}`);
	await window.locator(".quick-input-list .monaco-list-row").first().waitFor();
	await pause(300);
	await window.keyboard.press("Enter");
	await window.locator(".quick-input-widget").waitFor({ state: "hidden" });
}

/** The title only says that this is a development window. */
const TITLE_BAR = 32;
const withoutTitleBar = ([width, height]) => ({ x: 0, y: TITLE_BAR, width, height: height - TITLE_BAR });
const shoot = (name) => window.screenshot({ path: path.join(IMAGES, `${name}.png`), clip: withoutTitleBar(WIDE) });
const tableLens = () => window.locator(".codelens-decoration a", { hasText: TABLE_LENS }).first();
const property = (inspector, name) => inspector.locator(".prop", { hasText: name }).first().locator("input");

// ---- The demo, frame by frame: every step takes its own pictures and says how long they stay ----

let frames = [];
const frameFolder = fs.mkdtempSync(path.join(os.tmpdir(), "cdklens-demo-"));

async function frame(ms) {
	const file = path.join(frameFolder, `${frames.length}.png`);
	await window.screenshot({ path: file, scale: "css", clip: withoutTitleBar(DEMO) });
	frames.push({ file, ms });
}

const pointer = { x: 620, y: 560 };

/** Playwright moves no visible pointer, so the demo draws one. */
async function placePointer(x, y) {
	Object.assign(pointer, { x, y });
	await window.evaluate(
		([left, top]) => {
			let arrow = document.getElementById("demo-pointer");
			if (!arrow) {
				const ns = "http://www.w3.org/2000/svg";
				arrow = document.createElementNS(ns, "svg");
				arrow.id = "demo-pointer";
				arrow.setAttribute("viewBox", "0 0 16 16");
				arrow.style.cssText = "position:fixed;z-index:100000;width:22px;height:22px;pointer-events:none";
				const shape = document.createElementNS(ns, "path");
				shape.setAttribute("d", "M2 1v12l3.4-3 2.1 4.6 2-.9-2-4.5H12z");
				shape.setAttribute("fill", "#fff");
				shape.setAttribute("stroke", "#000");
				arrow.append(shape);
				document.body.append(arrow);
			}
			arrow.style.left = `${left}px`;
			arrow.style.top = `${top}px`;
		},
		[x, y],
	);
}

/** One line of text over the bottom of the window, for the steps of the tour. */
async function caption(text) {
	await window.evaluate((words) => {
		let line = document.getElementById("demo-caption");
		if (!line) {
			line = document.createElement("div");
			line.id = "demo-caption";
			line.style.cssText =
				"position:fixed;z-index:99999;left:50%;bottom:44px;transform:translateX(-50%);padding:10px 22px;" +
				"border-radius:999px;background:#3b5bdb;color:#fff;font:600 19px system-ui;white-space:nowrap;" +
				"box-shadow:0 4px 18px #000a;pointer-events:none";
			document.body.append(line);
		}
		line.textContent = words;
	}, text);
}

/** Glides the pointer to an element, then clicks it. */
async function pointAndClick(locator) {
	await locator.scrollIntoViewIfNeeded();
	const box = await locator.boundingBox();
	const from = { ...pointer };
	const to = { x: box.x + Math.min(box.width / 2, 60), y: box.y + box.height / 2 };
	const STEPS = 10;
	for (let step = 1; step <= STEPS; step++) {
		const eased = (1 - Math.cos((Math.PI * step) / STEPS)) / 2;
		await placePointer(from.x + (to.x - from.x) * eased, from.y + (to.y - from.y) * eased);
		await frame(60);
	}
	await frame(400);
	await locator.click();
}

function writeDemo(name) {
	const target = path.join(IMAGES, name);
	const list = frames.map(({ file, ms }) => `file '${file}'\nduration ${ms / 1000}`);
	// The last file is named twice, or ffmpeg ignores how long it stays.
	list.push(`file '${frames.at(-1).file}'`);
	const script = path.join(frameFolder, "frames.txt");
	fs.writeFileSync(script, list.join("\n"));
	const palette = "split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle";
	const input = ["-f", "concat", "-safe", "0", "-i", script];
	const ffmpeg = (...args) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...input, ...args]);
	ffmpeg("-vf", palette, "-fps_mode", "vfr", `${target}.gif`);
	ffmpeg(
		"-r",
		"30",
		"-c:v",
		"libx264",
		"-crf",
		"20",
		"-pix_fmt",
		"yuv420p",
		"-movflags",
		"+faststart",
		`${target}.mp4`,
	);
	frames = [];
}

try {
	await vscode.resize(WIDE);
	await window.locator(".statusbar-item", { hasText: "92 resources" }).first().waitFor({ timeout: 40_000 });
	// VS Code sometimes shows no CodeLens until the editor is clicked.
	await window.locator(".view-line", { hasText: "constructor(" }).first().click();
	await tableLens().waitFor({ timeout: 20_000 });
	for (const name of ["Catalog", "Api"]) {
		await window.locator(".monaco-list-row", { hasText: name }).first().locator(".monaco-tl-twistie").click();
		await pause(300);
	}
	await window.getByText("Initializing").waitFor({ state: "hidden", timeout: 20_000 });
	await pause(500);
	await shoot("codelens");

	// The inspector next to the code, without the side bar.
	await run("View: Toggle Primary Side Bar Visibility");
	await tableLens().click();
	const inspector = await webview(".layers");
	await pause(800);
	await inspector.getByText("Resolving types").waitFor({ state: "hidden", timeout: 20_000 });
	await shoot("inspector");

	await property(inspector, "sortKey.name").fill("id");
	await property(inspector, "sortKey.name").press("Enter");
	await inspector.locator(".impact .changes").waitFor({ timeout: 20_000 });
	await pause(300);
	await inspector.getByRole("button", { name: "Discard" }).click();
	await window.getByRole("tab", { name: /^cdkLens, Editor/ }).click({ button: "middle" });

	await vscode.resize(DEMO);
	await pause(1000);
	await placePointer(pointer.x, pointer.y);
	await frame(1400);
	await pointAndClick(tableLens());
	const demo = await webview(".layers");
	await demo.getByText("Resolving types").waitFor({ state: "hidden", timeout: 20_000 });
	await pause(300);
	await frame(1600);
	const sortKey = property(demo, "sortKey.name");
	await pointAndClick(sortKey);
	for (const text of ["", "i", "id"]) {
		await sortKey.fill(text);
		await frame(350);
	}
	await sortKey.press("Enter");
	await demo.locator(".impact .changes").waitFor({ timeout: 20_000 });
	await pause(500);
	await frame(4000);
	writeDemo("demo");
	await window.evaluate(() => document.getElementById("demo-pointer").remove());
	await demo.getByRole("button", { name: "Discard" }).click();

	await vscode.resize(WIDE);
	await run("View: Close All Editors");
	await run("cdkLens: Open Dashboard");
	const page = await webview("#main .cards");
	await page.locator('[data-card][data-path="/Prod/Orders"]').getByText("Out of sync").waitFor({ timeout: 20_000 });
	await pause(500);
	await shoot("dashboard");
	await page.locator(".tab", { hasText: "Out of sync" }).click();
	await page.locator("table").first().waitFor();
	await shoot("out-of-sync");
	await page.locator(".tab", { hasText: "Applications" }).click();
	await page.locator('[data-card][data-path="/Dev/Orders"]').click();
	await page.locator("[data-chart] svg").first().waitFor();
	await shoot("stack");
	await page.locator(".tab", { hasText: "Applications" }).click();
	await page.locator('[data-card][data-path="/Prod/Catalog"]').click();
	await page.locator('[data-act="checkDrift"]').click();
	await page.getByText("resources compared").waitFor({ timeout: 20_000 });
	await pause(500);
	await shoot("drift");

	// The tour: the dashboard, a broken stack, what is out of sync, and what an edit would change.
	await page.locator(".tab", { hasText: "Applications" }).click();
	await vscode.resize(DEMO);
	await pause(800);
	Object.assign(pointer, { x: 620, y: 480 });
	await placePointer(pointer.x, pointer.y);
	await caption("Every stack of your CDK app, inside VS Code");
	await frame(2600);
	await pointAndClick(page.locator('[data-card][data-path="/Dev/Orders"]'));
	await page.locator("[data-chart] svg").first().waitFor();
	await caption("What broke, and the line of code behind it");
	await pause(300);
	await frame(3200);
	await pointAndClick(page.locator(".tab", { hasText: "Out of sync" }));
	await page.locator("table").first().waitFor();
	await caption("What is deployed but no longer matches your code");
	await pause(300);
	await frame(3200);
	await pointAndClick(page.locator('[data-act="inspect"]').first());
	const inspected = await webview(".layers");
	await inspected.getByText("Resolving types").waitFor({ state: "hidden", timeout: 20_000 });
	await caption("Try a change...");
	await pause(500);
	await frame(1800);
	const key = property(inspected, "sortKey.name");
	await pointAndClick(key);
	for (const text of ["", "i", "id"]) {
		await key.fill(text);
		await frame(350);
	}
	await key.press("Enter");
	await inspected.locator(".impact .changes").waitFor({ timeout: 20_000 });
	await caption("...and see what it would replace, before you keep it");
	await pause(500);
	await frame(4500);
	writeDemo("tour");
} finally {
	fs.rmSync(frameFolder, { recursive: true, force: true });
	await vscode.close();
}
