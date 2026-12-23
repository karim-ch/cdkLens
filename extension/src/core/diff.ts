// Compares CloudFormation templates and reports what would change, per resource.
// Whether a change replaces the resource is never guessed here: it comes from
// @aws-cdk/cloudformation-diff, the same library and resource spec `cdk diff` uses.

import * as fs from "node:fs";
import { fullDiff, type ResourceDifference, ResourceImpact } from "@aws-cdk/cloudformation-diff";
import type { AssemblyModel, StackInfo } from "./model";

export type ChangeAction = "CREATE" | "UPDATE" | "DELETE";

export interface ResourceChange {
	logicalId: string;
	resourceType: string;
	action: ChangeAction;
	/** CloudFormation will, or may, delete the resource and create a new one. */
	replacement: boolean;
	/** Construct path of the nested stack the resource is in. Undefined at the top of the stack. */
	nestedStack?: string;
	/** The construct that owns the resource, when it can be traced. */
	constructPath?: string;
	/** Top-level properties that change, and attributes beside them such as DeletionPolicy. */
	properties: string[];
}

export interface StackChange {
	stackPath: string;
	displayName: string;
	status: "added" | "removed" | "changed";
	resources: ResourceChange[];
}

export interface AssemblyDiff {
	stacks: StackChange[];
	totals: { stacks: number; resources: number; replacements: number };
}

type Template = Parameters<typeof fullDiff>[0];

/** Every stack of two synths, compared. Stacks whose templates are byte-identical are skipped. */
export function diffAssemblies(before: AssemblyModel, after: AssemblyModel): AssemblyDiff {
	const stackPaths = new Set([...before.stacks.keys(), ...after.stacks.keys()]);
	const stacks: StackChange[] = [];

	for (const stackPath of stackPaths) {
		const old = before.stacks.get(stackPath);
		const current = after.stacks.get(stackPath);
		const oldPaths = constructPaths(before, stackPath);
		const newPaths = constructPaths(after, stackPath);

		let changed = false;
		const resources: ResourceChange[] = [];
		for (const nestedStack of nestedPaths(old, current)) {
			const oldText = readText(templateOf(old, nestedStack));
			const newText = readText(templateOf(current, nestedStack));
			if (oldText === newText) continue;
			changed = true;
			resources.push(
				...resourceChanges(
					parse(oldText),
					parse(newText),
					(id) => newPaths.get(key(nestedStack, id)) ?? oldPaths.get(key(nestedStack, id)),
					nestedStack,
				),
			);
		}
		if (!changed) continue;

		// A template can change without any resource changing: outputs, parameters, metadata.
		if (resources.length === 0 && old && current) continue;
		stacks.push({
			stackPath,
			displayName: (current ?? old)?.displayName ?? stackPath,
			status: !old ? "added" : !current ? "removed" : "changed",
			resources,
		});
	}
	return summarize(stacks);
}

/** One stack, two templates. Used to compare what is deployed with what is local. */
export function diffTemplates(
	before: unknown,
	after: unknown,
	stackPath: string,
	displayName: string,
	constructPathOf: Map<string, string>,
): AssemblyDiff {
	return summarize(changedStack(diffNested(before, after, constructPathOf), stackPath, displayName));
}

/** One template of a stack (the stack's own, or a nested one) compared with its deployed twin. */
export function diffNested(
	before: unknown,
	after: unknown,
	constructPathOf: Map<string, string>,
	nestedStack?: string,
): ResourceChange[] {
	return resourceChanges(before as Template, after as Template, (id) => constructPathOf.get(id), nestedStack);
}

/** Changes from several templates of one stack, as one diff. */
export function diffOfStack(resources: ResourceChange[], stackPath: string, displayName: string): AssemblyDiff {
	return summarize(changedStack(resources, stackPath, displayName));
}

function changedStack(resources: ResourceChange[], stackPath: string, displayName: string): StackChange[] {
	return resources.length > 0 ? [{ stackPath, displayName, status: "changed", resources }] : [];
}

function resourceChanges(
	before: Template,
	after: Template,
	constructPathOf: (logicalId: string) => string | undefined,
	nestedStack?: string,
): ResourceChange[] {
	const changes: ResourceChange[] = [];
	fullDiff(before, after).resources.forEachDifference((logicalId: string, change: ResourceDifference) => {
		if (!change.isAddition && !change.isRemoval && !change.isUpdate) return;
		if (change.isUpdate && onlyMetadataChanged(change)) return;
		const resourceType = change.newResourceType ?? change.oldResourceType ?? "unknown";
		// CDK's version-reporting resource depends on how synth ran, not on your code.
		if (resourceType === "AWS::CDK::Metadata") return;

		changes.push({
			logicalId,
			resourceType,
			action: change.isAddition ? "CREATE" : change.isRemoval ? "DELETE" : "UPDATE",
			replacement:
				change.changeImpact === ResourceImpact.WILL_REPLACE || change.changeImpact === ResourceImpact.MAY_REPLACE,
			nestedStack,
			constructPath: constructPathOf(logicalId),
			properties: change.isUpdate ? changedKeys(change) : [],
		});
	});
	return changes;
}

function changedKeys(change: ResourceDifference): string[] {
	const attributes = Object.keys(change.otherChanges).filter((name) => name !== "Metadata");
	return [...Object.keys(change.propertyUpdates), ...attributes];
}

/** Asset paths live in resource Metadata and differ between output folders. Not a real change. */
function onlyMetadataChanged(change: ResourceDifference): boolean {
	const others = Object.keys(change.otherChanges);
	return Object.keys(change.propertyUpdates).length === 0 && others.every((key) => key === "Metadata");
}

function summarize(stacks: StackChange[]): AssemblyDiff {
	stacks.sort((a, b) => a.displayName.localeCompare(b.displayName));
	const resources = stacks.flatMap((s) => s.resources);
	return {
		stacks,
		totals: {
			stacks: stacks.length,
			resources: resources.length,
			replacements: resources.filter((r) => r.replacement).length,
		},
	};
}

/** Logical id -> construct path for one stack, keyed per nested stack: "<nested path>|<logical id>". */
function constructPaths(model: AssemblyModel, stackPath: string): Map<string, string> {
	const byLogicalId = new Map<string, string>();
	for (const resource of model.resources.values()) {
		if (resource.stackPath === stackPath) byLogicalId.set(key(resource.nestedStack, resource.logicalId), resource.path);
	}
	return byLogicalId;
}

const key = (nestedStack: string | undefined, logicalId: string) => `${nestedStack ?? ""}|${logicalId}`;

/** The stack's own template (undefined) and every nested one, in either synth. */
function nestedPaths(...stacks: (StackInfo | undefined)[]): (string | undefined)[] {
	return [undefined, ...new Set(stacks.flatMap((stack) => stack?.nested.map((n) => n.path) ?? []))];
}

function templateOf(stack: StackInfo | undefined, nestedStack: string | undefined): string | undefined {
	return nestedStack ? stack?.nested.find((n) => n.path === nestedStack)?.templateFile : stack?.templateFile;
}

function readText(file: string | undefined): string {
	return file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

function parse(text: string): Template {
	return text ? JSON.parse(text) : {};
}
