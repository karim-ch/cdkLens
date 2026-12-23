import * as vscode from "vscode";
import { findNode } from "./core/assembly";
import { AwsLive } from "./core/aws";
import type { AssemblyModel, ConstructNode } from "./core/model";
import { traceConstruct } from "./core/trace";
import { ResourceLensProvider } from "./vscode/codelens";
import { Controller } from "./vscode/controller";
import { Dashboard } from "./vscode/dashboard";
import { Environments } from "./vscode/environments";
import { ExplorerProvider } from "./vscode/explorer";
import { Icons } from "./vscode/icons";
import { Inspector, openAt } from "./vscode/inspector";
import { LiveService } from "./vscode/live";
import { SaveGuard } from "./vscode/save-guard";

/** What the integration tests look at. Only returned when VS Code runs them. */
export interface TestApi {
	controller: Controller;
	environments: Environments;
	live: LiveService;
	dashboard: Dashboard;
}

export async function activate(context: vscode.ExtensionContext): Promise<TestApi | undefined> {
	const icons = new Icons(vscode.Uri.joinPath(context.extensionUri, "media").fsPath);
	const environments = new Environments(context);
	const controller = new Controller(context, environments);
	const live = new LiveService(
		context,
		controller,
		environments,
		(profile, region, accountProfiles) =>
			new AwsLive({ profile, region, accountProfiles, templateCacheDir: templateCacheIn(context) }),
	);
	const inspector = new Inspector(context, controller, icons.list(), live);
	const dashboard = new Dashboard(context, controller, environments, icons.list(), live);
	const saveGuard = new SaveGuard((impact) => inspector.showSaveImpact(impact));
	const tree = vscode.window.createTreeView("cdkLens.explorer", {
		treeDataProvider: new ExplorerProvider(controller, icons),
		showCollapseAll: true,
	});

	controller.onDidSaveImpact((impact) => saveGuard.report(impact));
	const describeTree = () => {
		const model = controller.model;
		tree.description = model ? `${model.stacks.size} stacks · ${model.resources.size} resources` : "";
	};
	controller.onDidChangeModel(describeTree);

	const command = (id: string, run: (...args: never[]) => unknown) =>
		vscode.commands.registerCommand(`cdkLens.${id}`, run);

	context.subscriptions.push(
		environments,
		controller,
		live,
		inspector,
		dashboard,
		saveGuard,
		tree,
		vscode.languages.registerCodeLensProvider(
			[{ language: "typescript" }, { language: "javascript" }, { language: "typescriptreact" }, { language: "python" }],
			new ResourceLensProvider(controller),
		),

		command("refresh", () => controller.refresh()),
		command("selectApp", () => controller.selectApp(true)),
		// The inspector passes a stack path; menus may pass something else, which is ignored.
		command("openMap", (stackPath?: unknown) => dashboard.show(stackPath)),
		command("showOutput", () => controller.output.show()),
		command("findConstruct", () => findConstruct(controller.model, inspector)),
		command("clearSaveMarks", () => saveGuard.clear()),
		command("connectAws", () => live.connect()),
		command("disconnectAws", () => live.disconnect()),
		command("stopTailing", () => live.stopTails()),
		command("selectEnvironment", () => environments.choose()),

		// Tree items pass the node; the webviews pass a path.
		command("inspect", (target?: string | ConstructNode) => {
			const nodePath = typeof target === "string" ? target : target?.path;
			if (nodePath) inspector.showConstruct(nodePath);
		}),
		command("inspectSite", (file: string, line: number) => inspector.showSite(file, line)),
		command("goToSource", async (node?: ConstructNode) => {
			const model = controller.model;
			if (!model || !node) return;
			const [creation] = traceConstruct(model, node.path);
			if (creation) await openAt(creation.file, creation.line, creation.column);
			else void vscode.window.showInformationMessage("cdkLens: this construct was created entirely inside a library.");
		}),
		command("revealInExplorer", async (nodePath: string) => {
			const node = controller.model && findNode(controller.model.root, nodePath);
			if (node) await tree.reveal(node, { select: true, focus: true, expand: true });
		}),
	);

	describeTree();
	await controller.selectApp();
	return context.extensionMode === vscode.ExtensionMode.Test
		? { controller, environments, live, dashboard }
		: undefined;
}

export function deactivate() {}

/** Quick pick over every construct in the app, searchable by name or path. */
async function findConstruct(model: AssemblyModel | undefined, inspector: Inspector) {
	if (!model) return;
	const items: (vscode.QuickPickItem & { path: string })[] = [];
	const collect = (node: ConstructNode) => {
		for (const child of node.children) {
			if (child.resourceCount === 0 || child.id === "CDKMetadata") continue;
			if (child.kind !== "resource") {
				const description = child.cfnType ?? `${child.resourceCount} resources`;
				items.push({ label: child.id, description, detail: child.path, path: child.path });
			}
			collect(child);
		}
	};
	collect(model.root);
	const picked = await vscode.window.showQuickPick(items, {
		matchOnDetail: true,
		placeHolder: "Find a construct by name or path",
	});
	if (picked) inspector.showConstruct(picked.path);
}

function templateCacheIn(context: vscode.ExtensionContext): string {
	return vscode.Uri.joinPath(context.globalStorageUri, "templates").fsPath;
}
