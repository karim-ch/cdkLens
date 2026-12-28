// Runs inside VS Code. Plain steps in order, since they share one window.

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { TestApi } from "../extension";
import { installDemoAws } from "./demo-aws";

const TIMEOUT_MS = 30_000;

async function until<T>(what: string, check: () => T | Promise<T>): Promise<NonNullable<T>> {
	const deadline = Date.now() + TIMEOUT_MS;
	while (Date.now() < deadline) {
		const value = await check();
		if (value) return value as NonNullable<T>;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`Timed out waiting for ${what}`);
}

const tabs = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs.map((tab) => tab.label));

export async function run() {
	const root = vscode.workspace.workspaceFolders?.[0].uri.fsPath as string;
	const construct = path.join(root, "lib", "constructs", "api-service.ts");
	const demo = installDemoAws();
	let api: TestApi;
	let lastId = 0;
	/** Asks the dashboard what its page would ask, and fails on an error. */
	const ask = async <T>(method: string, params?: unknown): Promise<T> => {
		const answer = await api.dashboard.answer({ type: "request", id: ++lastId, method, params });
		assert.equal(answer?.id, lastId);
		if (answer?.error) throw new Error(answer.error);
		return answer?.result as T;
	};
	const checked = () => api.live.connected && !api.live.check.progress && api.live.check.statuses.size === 6;

	const steps: [string, () => Promise<void>][] = [
		[
			"activates and synthesizes the app",
			async () => {
				const extension = vscode.extensions.getExtension<TestApi>("karim-ch.cdklens");
				assert.ok(extension, "the extension is not installed in this window");
				api = await extension.activate();
				await until("the first synth", () => api.controller.state === "ready");
				assert.equal(api.controller.model?.stacks.size, 6);
				assert.equal(api.controller.model?.resources.size, 92);
			},
		],
		[
			"registers every command in package.json",
			async () => {
				const declared = vscode.extensions
					.getExtension("karim-ch.cdklens")
					?.packageJSON.contributes.commands.map((c: { command: string }) => c.command) as string[];
				const registered = new Set(await vscode.commands.getCommands(true));
				assert.deepEqual(
					declared.filter((command) => !registered.has(command)),
					[],
				);
			},
		],
		[
			"shows CodeLens counts above the lines that create resources",
			async () => {
				await vscode.window.showTextDocument(vscode.Uri.file(construct));
				const lenses = await until("CodeLens", async () => {
					const found = await vscode.commands.executeCommand<vscode.CodeLens[]>(
						"vscode.executeCodeLensProvider",
						vscode.Uri.file(construct),
						50,
					);
					return found?.length ? found : undefined;
				});
				assert.ok(
					lenses.some((lens) => /6 stacks/.test(lens.command?.title ?? "")),
					lenses.map((lens) => lens.command?.title).join(" | "),
				);
			},
		],
		[
			"opens the inspector and the dashboard, whose page loads",
			async () => {
				await vscode.commands.executeCommand("cdkLens.inspect", "/Dev/Orders");
				await until("the inspector", () => tabs().includes("cdkLens"));
				await vscode.commands.executeCommand("cdkLens.openMap");
				await until("the dashboard", () => tabs().includes("cdkLens: Dashboard"));
				// The page's script ran and asked for its state.
				await until("the page", () => api.dashboard.ready);
			},
		],
		[
			"shows the code side without asking AWS anything",
			async () => {
				const stack = await ask<{ resources: { source?: { file: string } }[] }>("stack", { path: "/Dev/Orders" });
				assert.ok(stack.resources.length > 10);
				assert.match(stack.resources[0].source?.file ?? "", /^lib\//);
				await assert.rejects(ask("liveStack", { path: "/Dev/Orders" }), /Not connected/);
				assert.equal(api.live.connected, false);
				assert.deepEqual(demo.calls, {});
			},
		],
		[
			"refuses unknown requests, stacks, constructs, environments, log groups and links",
			async () => {
				assert.equal(await api.dashboard.answer("nonsense"), undefined);
				assert.equal(await api.dashboard.answer({ type: "other", id: 1 }), undefined);
				await assert.rejects(ask("deploy"), /Unknown request/);
				await assert.rejects(ask("constructor"), /Unknown request/);
				await assert.rejects(ask("stack", { path: "/Nope" }), /No such stack/);
				await assert.rejects(ask("stack", "not an object"), /No such stack/);
				await assert.rejects(ask("inspect", { path: "/Nope" }), /No such construct/);
				await assert.rejects(ask("openSource", { path: { file: "/etc/passwd" } }), /No such construct/);
				await assert.rejects(ask("selectEnvironment", { name: "nope" }), /No such environment/);
				await assert.rejects(ask("openConsole", { url: "file:///etc/passwd" }), /Only https/);
				await assert.rejects(ask("openConsole", { url: ["https://x"] }), /Only https/);
			},
		],
		[
			"opens the line that created a construct, in this editor",
			async () => {
				await ask("openSource", { path: "/Dev/Orders" });
				assert.equal(path.basename(vscode.window.activeTextEditor?.document.fileName ?? ""), "shop-stage.ts");
			},
		],
		[
			"says why AWS can't be read, then checks every stack once signed in",
			async () => {
				await vscode.commands.executeCommand("cdkLens.openMap");
				demo.signInError = "Token is expired";
				await ask("checkAws");
				assert.equal(api.live.connected, false);
				assert.match(api.live.error ?? "", /Token is expired\. Run: aws sso login/);

				demo.signInError = undefined;
				await ask("checkAws");
				await until("the check", checked);
				assert.equal(api.live.error, undefined);
				const outOfSync = await ask<{ stackPath: string }[]>("outOfSync");
				assert.deepEqual(outOfSync.map((s) => s.stackPath).sort(), ["/Prod/Orders", "/Prod/Payments"]);

				const live = await ask<{ logGroups: string[] }>("liveStack", { path: "/Prod/Orders" });
				assert.ok((await ask<unknown[]>("metrics", { path: "/Prod/Orders" })).length > 0);
				assert.ok((await ask<unknown[]>("logs", { path: "/Prod/Orders", group: live.logGroups[0] })).length > 0);
				await assert.rejects(ask("logs", { path: "/Prod/Orders", group: "/aws/other" }), /doesn't belong/);
				assert.ok((await ask<{ events: unknown[] }>("events", { hours: "soon" })).events.length > 0);
			},
		],
		[
			"checks a stack for drift only when asked, and pins it to the code",
			async () => {
				const stack = { path: "/Prod/Catalog" };
				assert.equal(await ask("drift", stack), undefined);
				assert.equal(demo.calls.startDriftDetection, undefined);
				await ask("checkDrift", stack);
				await until("the drift check", () => api.live.drift.running.length === 0);
				const { resources } = await ask<{ resources: { source?: { file: string } }[] }>("drift", stack);
				assert.ok(resources.length > 0);
				assert.match(resources[0].source?.file ?? "", /^lib\//);
				await assert.rejects(ask("checkDrift", { path: "/Nope" }), /No such stack/);
			},
		],
		[
			"switches environment, forgets the old answers and checks the new one",
			async () => {
				await ask("selectEnvironment", { name: "prod" });
				assert.equal(api.environments.selected.name, "prod");
				assert.equal(api.live.check.statuses.size, 0);
				await until("the prod synth", () => api.controller.state === "ready" && api.controller.model);
				await until("the prod check", checked);
				assert.equal(api.live.profile, "demo-prod");
				const { deployCommand } = await ask<{ deployCommand: { text: string } }>("stack", { path: "/Prod/Orders" });
				assert.match(
					deployCommand.text,
					/SHOP\W+prod'?;? npx cdk deploy Prod\/Orders --exclusively --profile demo-prod$/,
				);
			},
		],
		[
			"doesn't check a new synth while the dashboard is hidden, and does once it shows",
			async () => {
				await vscode.window.showTextDocument(vscode.Uri.file(construct), { viewColumn: vscode.ViewColumn.One });
				const before = demo.calls.deployedTemplate;
				await vscode.commands.executeCommand("cdkLens.refresh");
				await new Promise((resolve) => setTimeout(resolve, 500));
				assert.equal(demo.calls.deployedTemplate, before);
				await vscode.commands.executeCommand("cdkLens.openMap");
				await until("the check", () => demo.calls.deployedTemplate > before && checked());
			},
		],
		[
			"resynthesizes after a save and reports what changed",
			async () => {
				const config = path.join(root, "lib", "config.ts");
				const document = await vscode.workspace.openTextDocument(config);
				const at = document.getText().match(/SERVICE_MEMORY_MB = (\d+)/);
				assert.ok(at?.index !== undefined);
				const start = document.positionAt(at.index + at[0].length - at[1].length);
				const edit = new vscode.WorkspaceEdit();
				edit.replace(document.uri, new vscode.Range(start, start.translate(0, at[1].length)), "1024");
				let changed: number | undefined;
				const listener = api.controller.onDidSaveImpact((impact) => {
					changed = impact.diff.totals.resources;
				});
				await vscode.workspace.applyEdit(edit);
				await document.save();
				await until("the save's impact", () => changed);
				listener.dispose();
				assert.equal(changed, 6);
				assert.match(fs.readFileSync(config, "utf8"), /SERVICE_MEMORY_MB = 1024/);
			},
		],
		[
			"takes back an edit that a window which died left in the source",
			async () => {
				const file = path.join(root, "lib", "shop-stage.ts");
				const before = fs.readFileSync(file, "utf8");
				const after = `${before}// left behind\n`;
				const { appDir, journalDir } = api.controller.session?.opts ?? {};
				assert.ok(appDir && journalDir);
				fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });
				// No process has this pid: it is above what any system hands out.
				const entry = { app: appDir, file, before, after, pid: 2 ** 30, time: Date.now() };
				fs.writeFileSync(path.join(journalDir, "1-test.json"), JSON.stringify(entry));
				fs.writeFileSync(file, after);
				await api.controller.selectApp();
				assert.equal(fs.readFileSync(file, "utf8"), before);
				assert.deepEqual(fs.readdirSync(journalDir), []);
			},
		],
	];

	const failed: string[] = [];
	for (const [name, step] of steps) {
		const started = Date.now();
		try {
			await step();
			console.log(`ok   ${name} (${Date.now() - started} ms)`);
		} catch (err) {
			failed.push(name);
			console.error(`FAIL ${name}\n${err instanceof Error ? err.stack : err}`);
		}
	}
	if (failed.length) throw new Error(`${failed.length} of ${steps.length} failed: ${failed.join("; ")}`);
}
