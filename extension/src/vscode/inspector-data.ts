// Plain data for the inspector webview, built from the model. Nothing here
// talks to VS Code; the panel in inspector.ts posts whatever these return.

import * as path from "node:path";
import { findNode, resourcesUnder } from "../core/assembly";
import { consoleUrl, type LiveStackDetail, stackConsoleUrl } from "../core/aws";
import { groupChanges } from "../core/change-groups";
import type { AssemblyDiff } from "../core/diff";
import { normalizeFileKey } from "../core/frames";
import type { AssemblyModel, SourceFrame } from "../core/model";
import type { CallSite, PropInfo } from "../core/source";
import { constructsAt, reachOf, traceConstruct } from "../core/trace";
import { primaryType } from "./explorer";
import { serviceOf } from "./icons";

/** One step of a construct's creation chain, with what the source says there. */
export interface Layer {
	frame: SourceFrame;
	site: CallSite;
}

/** Shows a path relative to the workspace. */
export type Relative = (file: string) => string;

const MAX_RESOURCES = 150;
const MAX_INSTANCES = 300;
const MAX_LIVE_RESOURCES = 100;

export function constructView(model: AssemblyModel, nodePath: string, layers: Layer[], rel: Relative) {
	const node = findNode(model.root, nodePath);
	if (!node) return { missing: true, path: nodePath, totals: totals(model) };

	const type = primaryType(node);
	const resources = resourcesUnder(model, nodePath);
	return {
		mode: "construct",
		id: node.id,
		path: node.path,
		kind: node.kind,
		fqn: node.fqn,
		type,
		service: serviceOf(type),
		stack: node.stackPath && withoutSlash(node.stackPath),
		resourceCount: node.resourceCount,
		layers: layerViews(model, layers, rel),
		resources: resources.slice(0, MAX_RESOURCES).map((resource) => ({
			path: resource.path,
			rel: resource.path.slice(nodePath.length) || "/",
			logicalId: resource.logicalId,
			type: resource.type,
			service: serviceOf(resource.type),
			props: findNode(model.root, resource.path)?.cfnProps,
		})),
		moreResources: Math.max(0, resources.length - MAX_RESOURCES),
		totals: totals(model),
	};
}

/** A line of code rather than a construct: what it creates, and every instance of it. */
export function siteView(model: AssemblyModel, file: string, line: number, layers: Layer[], rel: Relative) {
	const reach = reachOf(model, file, line);
	const instances = constructsAt(model, file, line);
	const firstInstance = instances[0] && findNode(model.root, instances[0]);
	const type = firstInstance ? primaryType(firstInstance) : reach.resources[0]?.type;
	const [site] = layers;
	return {
		mode: "site",
		id: site?.site.constructId ?? site?.site.callee ?? `${path.basename(file)}:${line}`,
		path: `${rel(file)}:${line}`,
		kind: "site",
		type,
		service: serviceOf(type),
		resourceCount: reach.resources.length,
		layers: layerViews(model, layers, rel),
		instances: instances.slice(0, MAX_INSTANCES).map((instance) => ({
			path: instance,
			stack: withoutSlash(findNode(model.root, instance)?.stackPath ?? ""),
		})),
		moreInstances: Math.max(0, instances.length - MAX_INSTANCES),
		resources: [],
		moreResources: 0,
		totals: totals(model),
	};
}

/** The frame on `file:line`, taken from any resource created through that line. */
export function frameAt(model: AssemblyModel, file: string, line: number): SourceFrame | undefined {
	const key = normalizeFileKey(file);
	for (const resource of reachOf(model, file, line).resources) {
		const frame = resource.frames.find((f) => f.line === line && normalizeFileKey(f.file) === key);
		if (frame) return frame;
	}
	return undefined;
}

function layerViews(model: AssemblyModel, layers: Layer[], rel: Relative) {
	return layers.map(({ frame, site }, index) => {
		const reach = reachOf(model, frame.file, frame.line);
		return {
			index,
			file: site.file,
			rel: rel(site.file),
			line: frame.line,
			column: frame.column,
			kind: site.kind,
			callee: site.callee,
			constructId: site.constructId,
			snippet: site.snippet,
			note: site.note,
			reach: {
				resources: reach.resources.length,
				stacks: reach.stacks.length,
				stackNames: reach.stacks.slice(0, 12).map(withoutSlash),
			},
			props: site.props.map((prop, propIndex) => propView(prop, propIndex, rel)),
		};
	});
}

function propView(prop: PropInfo, index: number, rel: Relative) {
	return {
		index,
		key: prop.keyPath.join("."),
		text: prop.text,
		editable: prop.editable,
		type: prop.type,
		value: prop.value,
		options: prop.options,
		reason: prop.reason,
		line: prop.line,
		definedAt: prop.definedAt && { ...prop.definedAt, rel: rel(prop.definedAt.file) },
	};
}

function diffView(diff: AssemblyDiff) {
	return {
		totals: diff.totals,
		stacks: diff.stacks.map((stack) => ({
			name: stack.displayName,
			status: stack.status,
			resources: stack.resources.map((change) => ({ ...change, service: serviceOf(change.resourceType) })),
		})),
	};
}

/**
 * What an edit or a save changes, with the same change in many stacks as one row.
 * Sources come from the first of `models` that has the construct: a deleted one is only in the older.
 */
export function impactView(diff: AssemblyDiff, models: (AssemblyModel | undefined)[]) {
	const sourceOf = (constructPath: string | undefined) => {
		const model = models.find((m) => m && constructPath && findNode(m.root, constructPath));
		return model && sourceView(model, constructPath);
	};
	return {
		totals: diff.totals,
		groups: groupChanges(diff).map(({ change, where, stacks }) => ({
			where,
			resourceType: change.resourceType,
			service: serviceOf(change.resourceType),
			action: change.replacement ? "replace" : change.action.toLowerCase(),
			properties: change.properties,
			constructPath: change.constructPath,
			source: sourceOf(change.constructPath),
			stacks: stacks.map(({ stackPath, displayName, status }) => ({ path: stackPath, name: displayName, status })),
		})),
	};
}

/** The line that created a construct, for a link. */
function sourceView(model: AssemblyModel, constructPath: string | undefined) {
	const [frame] = constructPath ? traceConstruct(model, constructPath) : [];
	return (
		frame && {
			file: frame.file,
			line: frame.line,
			column: frame.column,
			rel: `${path.basename(frame.file)}:${frame.line}`,
		}
	);
}

/** The live section for one construct: its stack's deploy state, narrowed to what the construct owns. */
export function liveView(model: AssemblyModel, nodePath: string, detail: LiveStackDetail, logGroups: string[]) {
	const inConstruct = (p?: string) => !!p && (p === nodePath || p.startsWith(`${nodePath}/`));
	const pending = detail.pending && diffView(detail.pending);
	const resources = detail.resources.filter((r) => inConstruct(r.constructPath));

	return {
		status: detail.status,
		rawStatus: detail.rawStatus,
		lastUpdated: detail.lastUpdated,
		region: detail.region,
		account: detail.account,
		error: detail.error,
		stackUrl: detail.stackId && stackConsoleUrl(detail.region, detail.stackId),
		failures: detail.failures.map((failure) => ({
			...failure,
			inConstruct: inConstruct(failure.constructPath),
			source: sourceView(model, failure.constructPath),
		})),
		pending: pending && {
			...pending,
			underConstruct: pending.stacks.flatMap((s) => s.resources).filter((r) => inConstruct(r.constructPath)).length,
		},
		resources: resources.slice(0, MAX_LIVE_RESOURCES).map((resource) => ({
			...resource,
			service: serviceOf(resource.type),
			url: consoleUrl(detail.region, resource, detail.stackId),
		})),
		moreResources: Math.max(0, resources.length - MAX_LIVE_RESOURCES),
		logGroups,
		warnings: detail.warnings,
	};
}

function totals(model: AssemblyModel) {
	return { stacks: model.stacks.size, resources: model.resources.size };
}

function withoutSlash(stackPath: string): string {
	return stackPath.replace(/^\//, "");
}
