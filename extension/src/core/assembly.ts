// Reads a cloud assembly: the folder `cdk synth` writes. It holds a manifest
// listing every stack (with nested manifests, one per Stage), a CloudFormation
// template and a metadata file per stack, and tree.json with the construct tree.
// With stack traces enabled, the metadata also records where each resource was
// created in your code. That is what makes everything else in cdkLens possible.

import * as fs from "node:fs";
import * as path from "node:path";
import { frameKey, parseCreationStack } from "./frames";
import type { AssemblyModel, CfnResource, ConstructNode, NestedStackInfo, NodeKind, StackInfo } from "./model";

interface ManifestArtifact {
	type: string;
	displayName?: string;
	/** e.g. "aws://123456789012/eu-west-1" */
	environment?: string;
	properties?: { directoryName?: string; templateFile?: string; stackName?: string; file?: string };
	dependencies?: string[];
	metadata?: Record<string, MetadataEntry[]>;
}

interface MetadataEntry {
	type: string;
	data?: unknown;
	/** Older aws-cdk-lib (debug mode only) keeps the creation stack here, on the logical ID entry. */
	trace?: unknown;
}

interface TreeNode {
	id: string;
	path: string;
	children?: Record<string, TreeNode>;
	attributes?: Record<string, unknown>;
	constructInfo?: { fqn?: string };
}

/** Loads a synthesized cloud assembly into one navigable model. */
export function loadAssembly(outdir: string): AssemblyModel {
	const stacks = new Map<string, StackInfo>();
	const resources = new Map<string, CfnResource>();
	readManifest(outdir, stacks, resources);

	const treeFile = path.join(outdir, "tree.json");
	const tree = fs.existsSync(treeFile) ? readJson<{ tree: TreeNode }>(treeFile).tree : { id: "App", path: "" };
	const root = buildTree(tree, stacks);

	// "file:line" -> every resource whose creation passed through that line.
	const frameIndex = new Map<string, string[]>();
	for (const resource of resources.values()) {
		const lines = new Set(resource.frames.map((f) => frameKey(f.file, f.line)));
		for (const line of lines) appendTo(frameIndex, line, resource.path);
	}
	return { outdir, root, stacks, resources, frameIndex };
}

export function findNode(root: ConstructNode, nodePath: string): ConstructNode | undefined {
	if (root.path === nodePath) return root;
	const child = root.children.find((c) => nodePath === c.path || nodePath.startsWith(`${c.path}/`));
	return child && findNode(child, nodePath);
}

const resourcesByAncestor = new WeakMap<AssemblyModel, Map<string, CfnResource[]>>();

/** Every CloudFormation resource at or below `nodePath`. Indexed once per model. */
export function resourcesUnder(model: AssemblyModel, nodePath: string): CfnResource[] {
	let index = resourcesByAncestor.get(model);
	if (!index) {
		index = new Map();
		for (const resource of model.resources.values()) {
			const segments = resource.path.split("/");
			for (let depth = 1; depth <= segments.length; depth++) {
				appendTo(index, segments.slice(0, depth).join("/") || "/", resource);
			}
		}
		resourcesByAncestor.set(model, index);
	}
	return index.get(nodePath) ?? [];
}

function readManifest(dir: string, stacks: Map<string, StackInfo>, resources: Map<string, CfnResource>) {
	const manifest = readJson<{ artifacts?: Record<string, ManifestArtifact> }>(path.join(dir, "manifest.json"));
	const assetFiles = assetFilesOf(dir, manifest.artifacts ?? {});
	const stackPathOfArtifact = new Map<string, string>();
	const stacksHere: StackInfo[] = [];

	for (const [artifactId, artifact] of Object.entries(manifest.artifacts ?? {})) {
		// A Stage gets its own nested assembly.
		if (artifact.type === "cdk:cloud-assembly" && artifact.properties?.directoryName) {
			readManifest(path.join(dir, artifact.properties.directoryName), stacks, resources);
			continue;
		}
		if (artifact.type !== "aws:cloudformation:stack" || !artifact.properties?.templateFile) continue;

		const stack: StackInfo = {
			path: `/${artifact.displayName ?? artifactId}`,
			artifactId,
			displayName: artifact.displayName ?? artifactId,
			templateFile: path.join(dir, artifact.properties.templateFile),
			stackName: artifact.properties.stackName ?? artifactId,
			...parseEnvironment(artifact.environment),
			dependencies: artifact.dependencies ?? [],
			nested: [],
		};
		stacks.set(stack.path, stack);
		stacksHere.push(stack);
		stackPathOfArtifact.set(artifactId, stack.path);
		readStackResources(dir, artifactId, artifact, stack, assetFiles, resources);
	}

	// Dependencies are listed by artifact id and include asset manifests; keep the stacks.
	for (const stack of stacksHere) {
		stack.dependencies = stack.dependencies.flatMap((id) => stackPathOfArtifact.get(id) ?? []);
	}
}

type Template = {
	Resources?: Record<
		string,
		{ Type?: string; Properties?: Record<string, unknown>; Metadata?: Record<string, unknown> }
	>;
};

/** Asset hash -> file in the assembly, from the asset manifests. Nested templates are file assets. */
function assetFilesOf(dir: string, artifacts: Record<string, ManifestArtifact>): Map<string, string> {
	const files = new Map<string, string>();
	for (const artifact of Object.values(artifacts)) {
		const file = artifact.type === "cdk:asset-manifest" ? artifact.properties?.file : undefined;
		if (!file || !fs.existsSync(path.join(dir, file))) continue;
		const assets = readJson<{ files?: Record<string, { source?: { path?: string } }> }>(path.join(dir, file));
		for (const [hash, asset] of Object.entries(assets.files ?? {})) {
			if (asset.source?.path) files.set(hash, asset.source.path);
		}
	}
	return files;
}

function readStackResources(
	dir: string,
	artifactId: string,
	artifact: ManifestArtifact,
	stack: StackInfo,
	assetFiles: Map<string, string>,
	resources: Map<string, CfnResource>,
) {
	const template = readJson<Template>(stack.templateFile);
	// Recent CLIs write metadata to a sidecar file instead of the manifest.
	const sidecar = path.join(dir, `${artifactId}.metadata.json`);
	const metadata = fs.existsSync(sidecar)
		? readJson<Record<string, MetadataEntry[]>>(sidecar)
		: (artifact.metadata ?? {});

	// Nested stacks' resources are in this metadata too, with logical ids from their own templates.
	const nestedTemplates = new Map<string, Template>();
	stack.nested = findNestedStacks(dir, template, metadata, assetFiles, nestedTemplates);
	const innermostFirst = [...stack.nested].sort((a, b) => b.path.length - a.path.length);

	for (const [constructPath, entries] of Object.entries(metadata)) {
		const logicalEntry = entries.find((e) => e.type === "aws:cdk:logicalId");
		const logicalId = logicalEntry?.data;
		if (typeof logicalId !== "string") continue;
		const nested = innermostFirst.find((n) => constructPath.startsWith(`${n.path}/`));
		const type = (nested ? nestedTemplates.get(nested.path) : template)?.Resources?.[logicalId]?.Type;
		// CDK's version-reporting resource says nothing about your infrastructure.
		if (!type || type === "AWS::CDK::Metadata") continue;
		const creationStack = entries.find((e) => e.type === "aws:cdk:creationStack")?.data ?? logicalEntry?.trace;
		resources.set(constructPath, {
			path: constructPath,
			logicalId,
			type,
			stackPath: stack.path,
			nestedStack: nested?.path,
			frames: Array.isArray(creationStack) ? parseCreationStack(creationStack) : [],
		});
	}
}

/**
 * Nested stacks of `template`, and theirs in turn. A nested stack is an
 * AWS::CloudFormation::Stack resource whose template is a file asset of the
 * assembly, named by its Metadata or by the hash in its TemplateURL. Fills `templates` with each one's parsed template.
 */
function findNestedStacks(
	dir: string,
	template: Template,
	metadata: Record<string, MetadataEntry[]>,
	assetFiles: Map<string, string>,
	templates: Map<string, Template>,
	parent?: NestedStackInfo,
): NestedStackInfo[] {
	const found: NestedStackInfo[] = [];
	for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
		if (resource.Type !== "AWS::CloudFormation::Stack") continue;
		const hash = JSON.stringify(resource.Properties?.TemplateURL ?? "").match(/[a-f0-9]{64}/)?.[0];
		const file = resource.Metadata?.["aws:asset:path"] ?? (hash && assetFiles.get(hash));
		if (typeof file !== "string") continue;
		const templateFile = path.join(dir, file);
		const resourcePath = constructPathOfLogicalId(metadata, logicalId, parent?.path);
		// The resource is "<Nested>.NestedStack/<Nested>.NestedStackResource"; the stack itself is "<Nested>".
		const nestedPath = resourcePath?.replace(/\/([^/]+)\.NestedStack\/\1\.NestedStackResource$/, "/$1");
		if (!nestedPath || nestedPath === resourcePath || !fs.existsSync(templateFile)) continue;

		const info: NestedStackInfo = { path: nestedPath, logicalId, parent: parent?.path, templateFile };
		const nestedTemplate = readJson<Template>(templateFile);
		templates.set(nestedPath, nestedTemplate);
		found.push(info, ...findNestedStacks(dir, nestedTemplate, metadata, assetFiles, templates, info));
	}
	return found;
}

/** Construct path that owns a logical id, inside `within` when given. */
function constructPathOfLogicalId(
	metadata: Record<string, MetadataEntry[]>,
	logicalId: string,
	within?: string,
): string | undefined {
	return Object.keys(metadata).find(
		(constructPath) =>
			(!within || constructPath.startsWith(`${within}/`)) &&
			metadata[constructPath].some((e) => e.type === "aws:cdk:logicalId" && e.data === logicalId),
	);
}

function buildTree(node: TreeNode, stacks: Map<string, StackInfo>, enclosingStack?: string): ConstructNode {
	const nodePath = node.path ? `/${node.path}` : "/";
	const cfnType = node.attributes?.["aws:cdk:cloudformation:type"] as string | undefined;

	let kind: NodeKind = nodePath === "/" ? "app" : cfnType ? "resource" : kindOf(node.constructInfo?.fqn);
	// A custom Stack subclass can report a different fqn. The manifest knows better.
	if (kind === "construct" && stacks.has(nodePath)) kind = "stack";

	const stackPath = kind === "stack" ? nodePath : enclosingStack;
	const children = Object.values(node.children ?? {}).map((child) => buildTree(child, stacks, stackPath));
	const isRealResource = cfnType !== undefined && cfnType !== "AWS::CDK::Metadata";

	return {
		id: node.id,
		path: nodePath,
		fqn: node.constructInfo?.fqn,
		cfnType,
		cfnProps: cfnType ? (node.attributes?.["aws:cdk:cloudformation:props"] as Record<string, unknown>) : undefined,
		children,
		resourceCount: (isRealResource ? 1 : 0) + children.reduce((sum, child) => sum + child.resourceCount, 0),
		kind,
		stackPath,
	};
}

function kindOf(fqn: string | undefined): NodeKind {
	if (fqn === "aws-cdk-lib.Stage") return "stage";
	if (fqn === "aws-cdk-lib.Stack") return "stack";
	if (fqn === "aws-cdk-lib.NestedStack") return "nested-stack";
	return "construct";
}

/** Splits "aws://123456789012/eu-west-1", ignoring CDK's "unknown-account" placeholders. */
function parseEnvironment(environment: string | undefined): { account?: string; region?: string } {
	const match = environment?.match(/^aws:\/\/([^/]+)\/(.+)$/);
	if (!match) return {};
	const known = (value: string) => (value.startsWith("unknown-") ? undefined : value);
	return { account: known(match[1]), region: known(match[2]) };
}

function readJson<T>(file: string): T {
	return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

function appendTo<K, V>(map: Map<K, V[]>, key: K, value: V) {
	const list = map.get(key);
	if (list) list.push(value);
	else map.set(key, [value]);
}
