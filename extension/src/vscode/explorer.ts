import * as vscode from "vscode";
import { findNode } from "../core/assembly";
import type { ConstructNode } from "../core/model";
import type { Controller } from "./controller";
import { type Icons, serviceOf } from "./icons";

const HIDDEN = new Set(["CDKMetadata", "Tree", "BootstrapVersion", "CheckBootstrapVersion"]);

/** The child that carries an L2's single resource, if that is all it holds. */
function soleResource(node: ConstructNode): ConstructNode | undefined {
	if (node.kind === "resource") return node;
	if (node.resourceCount !== 1) return undefined;
	const child = node.children.find((c) => c.resourceCount === 1);
	return child && (child.id === "Resource" || child.id === node.id || child.id === "Default")
		? soleResource(child)
		: undefined;
}

/** Primary CloudFormation type of a node, for icons and labels. */
export function primaryType(node: ConstructNode): string | undefined {
	if (node.cfnType) return node.cfnType;
	const own =
		node.children.find((c) => c.id === "Resource" && c.cfnType) ??
		node.children.find((c) => c.id === node.id && c.cfnType) ??
		node.children.find((c) => c.cfnType && c.cfnType !== "AWS::CDK::Metadata");
	return own?.cfnType ?? soleResource(node)?.cfnType;
}

export class ExplorerProvider implements vscode.TreeDataProvider<ConstructNode> {
	private readonly emitter = new vscode.EventEmitter<ConstructNode | undefined>();
	readonly onDidChangeTreeData = this.emitter.event;

	constructor(
		private readonly controller: Controller,
		private readonly icons: Icons,
	) {
		controller.onDidChangeModel(() => this.emitter.fire(undefined));
	}

	private visibleChildren(node: ConstructNode): ConstructNode[] {
		if (soleResource(node) && node.kind !== "stack") return [];
		return node.children
			.filter((c) => c.resourceCount > 0 && !HIDDEN.has(c.id))
			.sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id));
	}

	getChildren(node?: ConstructNode): ConstructNode[] {
		const model = this.controller.model;
		if (!model) return [];
		return this.visibleChildren(node ?? model.root);
	}

	getParent(node: ConstructNode): ConstructNode | undefined {
		const model = this.controller.model;
		if (!model || node.path === "/") return undefined;
		const parentPath = node.path.slice(0, node.path.lastIndexOf("/")) || "/";
		const parent = findNode(model.root, parentPath);
		return parent && parent.path !== "/" ? parent : undefined;
	}

	getTreeItem(node: ConstructNode): vscode.TreeItem {
		const children = this.visibleChildren(node);
		const item = new vscode.TreeItem(
			node.id,
			children.length === 0
				? vscode.TreeItemCollapsibleState.None
				: node.kind === "stage"
					? vscode.TreeItemCollapsibleState.Expanded
					: vscode.TreeItemCollapsibleState.Collapsed,
		);
		item.id = node.path;
		const type = primaryType(node);
		const service = serviceOf(type);
		switch (node.kind) {
			case "stage":
				item.iconPath = new vscode.ThemeIcon("layers");
				item.description = `${node.resourceCount} resources`;
				break;
			case "stack":
			case "nested-stack":
				item.iconPath = new vscode.ThemeIcon(node.kind === "stack" ? "package" : "folder-library");
				item.description = `${node.resourceCount} resources`;
				break;
			default:
				item.iconPath = this.icons.forService(service, children.length > 0 ? "symbol-class" : "symbol-field");
				item.description = soleResource(node) ? type : `${node.resourceCount} resources`;
		}
		item.tooltip = new vscode.MarkdownString(
			[
				`**${node.id}**`,
				node.fqn ? `\`${node.fqn}\`` : "",
				type ? `CloudFormation: \`${type}\`` : "",
				`\`${node.path}\``,
			]
				.filter(Boolean)
				.join("\n\n"),
		);
		item.contextValue = node.kind;
		item.command = { command: "cdkLens.inspect", title: "Inspect", arguments: [node.path] };
		return item;
	}
}

function order(n: ConstructNode): number {
	return n.kind === "stage" ? 0 : n.kind === "stack" ? 1 : 2;
}
