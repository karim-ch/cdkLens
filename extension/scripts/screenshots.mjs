// Takes pictures of every dashboard page and an inspector preview in a real VS Code,
// in every theme, wide and narrow, to look over after a change to the pages.
//
//   VSCODE_PATH=<VS Code executable> npm run screenshots -- <folder>

import * as fs from "node:fs";
import * as path from "node:path";
import { openVsCode } from "./open-vscode.mjs";

const folder = path.resolve(process.argv[2] ?? "screenshots");
fs.mkdirSync(folder, { recursive: true });

const THEMES = { dark: "Default Dark Modern", light: "Default Light Modern", contrast: "Default High Contrast" };
const SIZES = { wide: [1440, 1000], narrow: [640, 900] };

const vscode = await openVsCode("dashboard", { settings: { "workbench.activityBar.location": "hidden" } });
const { window, webview, resize } = vscode;

try {
	let variant = "";
	const shoot = async (name) => {
		await window.waitForTimeout(500);
		await window.screenshot({ path: path.join(folder, `dashboard-${name}${variant}.png`) });
	};

	await resize(SIZES.wide);
	const page = await webview("#main .cards");
	const press = (name) => page.getByRole("button", { name }).first().click();
	const tab = (name) => page.locator(".tab", { hasText: name }).click();
	const card = (stackPath) => page.locator(`[data-card][data-path="${stackPath}"]`);
	const idle = () => page.locator("button", { hasText: "Check AWS" }).waitFor();

	const shootPages = async () => {
		await tab("Applications");
		await shoot("apps");
		await card("/Prod/Payments").hover();
		await shoot("dependencies");
		await tab("Out of sync");
		await page.locator("table").first().waitFor();
		await shoot("out-of-sync");
		await tab("Deploy events");
		await page.locator("table").first().waitFor();
		await shoot("events");
		for (const stack of ["/Prod/Orders", "/Dev/Payments", "/Dev/Orders", "/Dev/Catalog"]) {
			await tab("Applications");
			await card(stack).click();
			await page.locator("table").first().waitFor();
			await shoot(`stack${stack.replaceAll("/", "-").toLowerCase()}`);
		}
		await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
		await shoot("stack-bottom");
	};

	/** Edits a shared value in the inspector, previews it, and leaves the panel closed. */
	const shootPreview = async (name, resource, prop, value) => {
		await tab("Applications");
		await card("/Prod/Orders").click();
		await page.locator(`[data-act="inspect"][data-path="/Prod/Orders/Api/${resource}/Resource"]`).last().click();
		const inspector = await webview(".layers");
		const input = inspector.locator(".prop", { hasText: prop }).first().locator("input");
		await input.fill(value);
		await input.press("Enter");
		await inspector.locator(".impact .changes").waitFor({ timeout: 120_000 });
		await shoot(name);
		await inspector.getByRole("button", { name: "Prod/Payments" }).click();
		await page.locator("h1", { hasText: "Payments" }).waitFor();
		await inspector.locator(".impact-title").click();
		await window.getByRole("tab", { name: /^cdkLens(,|$)/ }).click({ button: "middle" });
	};

	await shoot("not-connected");
	await card("/Prod/Orders").click();
	await page.locator("table").first().waitFor();
	await shoot("stack-not-connected");
	await tab("Deploy events");
	await shoot("events-not-connected");
	await press("Check AWS");
	await page.getByText("AWS unreachable").waitFor();
	await tab("Applications");
	await shoot("aws-error");
	await press("Check AWS");
	await idle();
	await tab("Applications");
	await card("/Prod/Orders").getByText("Out of sync").waitFor();

	for (const [theme, colorTheme] of Object.entries(THEMES)) {
		vscode.applySettings({ "workbench.colorTheme": colorTheme });
		await window.waitForTimeout(1500);
		for (const [size, pixels] of Object.entries(SIZES)) {
			variant = `-${theme}-${size}`;
			await resize(pixels);
			await shootPages();
			await shootPreview("inspector-preview", "Handler", "memorySize", "1024");
		}
	}
	variant = "";
	await resize(SIZES.wide);
	fs.appendFileSync(
		path.join(vscode.folder, "lib/config.ts"),
		'\nthrow new Error("No memory size for stage <dev>");\n',
	);
	await press("Resynthesize");
	await page.getByText("Synth failed").waitFor({ timeout: 120_000 });
	await shoot("synth-failed");
} finally {
	await vscode.close();
}
