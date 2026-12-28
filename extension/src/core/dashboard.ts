// What the dashboard pages show, as plain data: stacks that are out of sync,
// and one stack from both sides, the code and AWS.

import * as fs from "node:fs";
import * as path from "node:path";
import type { DeployEvent, StackStatus } from "./app-status";
import {
	consoleUrl,
	constructPathsIn,
	type LiveResource,
	type LiveStackDetail,
	localTemplateOf,
	logGroupsFor,
	type StackDrift,
	stackConsoleUrl,
} from "./aws";
import type { AssemblyDiff, ResourceChange } from "./diff";
import type { DriftReport } from "./drift";
import type { Environment } from "./environments";
import type { AssemblyModel, StackInfo } from "./model";
import { serviceOf } from "./services";
import { type ShellCommand, shellCommand, ssoLogin } from "./shell";
import { traceConstruct } from "./trace";

/** The app a page is about. */
export interface AppContext {
	model: AssemblyModel;
	environment: Environment;
	/** Folder that file paths are shown relative to. */
	root: string;
}

/** The line that created a construct, ready to show. */
export function sourceOf({ model, root }: AppContext, constructPath: string | undefined) {
	const [frame] = constructPath ? traceConstruct(model, constructPath) : [];
	return frame && { file: shortFile(root, frame.file), line: frame.line };
}

/**
 * Each stack's status without its list of changes, which only the page about it needs.
 * A detection run from here can be newer than what the last sweep read.
 */
export function statusViews(statuses: Iterable<StackStatus>, reports?: ReadonlyMap<string, DriftReport>) {
	return [...statuses].map(({ pending, ...status }) => ({
		...status,
		drift: driftView(status, reports?.get(status.stackPath)),
		changes: pending?.totals.resources ?? 0,
	}));
}

/** Every stack whose deployed template differs from the code, with what a deploy would change. */
export function outOfSyncView(app: AppContext, statuses: Iterable<StackStatus>) {
	const view = [];
	for (const status of statuses) {
		if (status.sync !== "OutOfSync" || !status.pending) continue;
		const displayName = app.model.stacks.get(status.stackPath)?.displayName ?? status.stackName;
		view.push({
			stackPath: status.stackPath,
			displayName,
			health: status.health,
			lastUpdated: status.lastUpdated,
			deployCommand: deployCommand(app.environment, displayName),
			totals: status.pending.totals,
			changes: changesIn(app, status.pending),
		});
	}
	return view;
}

/** One stack as the code has it. Needs no AWS. */
export function localStackView(app: AppContext, stack: StackInfo) {
	const resources = [...app.model.resources.values()].filter((r) => r.stackPath === stack.path);
	return {
		deployCommand: deployCommand(app.environment, stack.displayName),
		resources: resources.map((resource) => ({
			logicalId: resource.logicalId,
			type: resource.type,
			service: serviceOf(resource.type),
			constructPath: resource.path,
			source: sourceOf(app, resource.path),
		})),
	};
}

/** One stack as AWS has it, every resource, failure and change with the line it comes from. */
export function liveStackView(app: AppContext, stack: StackInfo, detail: LiveStackDetail) {
	return {
		status: detail.status,
		error: detail.error,
		warnings: detail.warnings,
		consoleUrl: detail.stackId && stackConsoleUrl(detail.region, detail.stackId),
		resources: detail.resources.map((resource) => ({
			...resource,
			service: serviceOf(resource.type),
			consoleUrl: consoleUrl(detail.region, resource, detail.stackId),
			source: sourceOf(app, resource.constructPath),
		})),
		failures: detail.failures.map((failure) => ({ ...failure, source: sourceOf(app, failure.constructPath) })),
		changes: detail.pending && changesIn(app, detail.pending),
		logGroups: stackLogGroups(stack, detail.resources),
	};
}

function driftView(status: StackStatus, report: DriftReport | undefined) {
	const swept = status.drift;
	const newest: StackDrift | undefined =
		report && (swept?.checkedAt ?? "") < report.checkedAt
			? { status: report.status, checkedAt: report.checkedAt }
			: swept;
	const { lastUpdated } = status;
	return (
		newest && { ...newest, beforeDeploy: Boolean(newest.checkedAt && lastUpdated && newest.checkedAt < lastUpdated) }
	);
}

/** A template or live value can be a whole policy document. */
const MAX_VALUE = 500;
const shortValue = (value: string | undefined) =>
	value && value.length > MAX_VALUE ? `${value.slice(0, MAX_VALUE)}…` : value;

/** What a detection found, each resource with the line that created it. */
export function driftReportView(app: AppContext, stack: StackInfo, report: DriftReport) {
	const notCompared = new Map<string, number>();
	for (const type of report.notCompared) notCompared.set(type, (notCompared.get(type) ?? 0) + 1);
	return {
		...report,
		notCompared: [...notCompared].map(([type, count]) => ({ type, count })),
		resources: report.resources.map((resource) => {
			const constructPath = constructPathsIn(app.model, stack, resource.nestedStack).get(resource.logicalId);
			return {
				...resource,
				properties: resource.properties.map(({ path, expected, actual }) => ({
					path,
					expected: shortValue(expected),
					actual: shortValue(actual),
				})),
				service: serviceOf(resource.type),
				constructPath,
				source: sourceOf(app, constructPath),
			};
		}),
	};
}

const MAX_EVENTS = 500;

/** The latest deploy events with the line each resource comes from. A busy app has thousands: `total` says how many. */
export function eventsView(app: AppContext, events: DeployEvent[]) {
	const latest = events.slice(0, MAX_EVENTS).map((event) => ({
		...event,
		service: serviceOf(event.type),
		source: sourceOf(app, event.constructPath),
	}));
	return { events: latest, total: events.length };
}

/** The log groups that belong to a stack. No other group may be read through its page. */
export function stackLogGroups(stack: StackInfo, resources: LiveResource[]): string[] {
	return logGroupsFor(resources, localTemplateOf(stack)).map((group) => group.name);
}

function changesIn(app: AppContext, diff: AssemblyDiff) {
	return diff.stacks
		.flatMap((stack) => stack.resources)
		.map((change: ResourceChange) => ({
			...change,
			service: serviceOf(change.resourceType),
			source: sourceOf(app, change.constructPath),
		}));
}

/** The command that would bring one stack in sync. Shown, never run. */
export function deployCommand(environment: Environment, displayName: string, platform?: NodeJS.Platform): ShellCommand {
	const { env, args, profile } = environment;
	const options = ["--exclusively", ...args, ...(profile ? ["--profile", profile] : [])];
	return shellCommand("npx cdk deploy", [displayName, ...options], env, platform);
}

/** The git root above the app, for showing short file paths. Falls back to the app folder. */
export function repoRoot(appDir: string): string {
	for (let dir = path.resolve(appDir); ; dir = path.dirname(dir)) {
		if (fs.existsSync(path.join(dir, ".git"))) return dir;
		if (path.dirname(dir) === dir) return appDir;
	}
}

/** A file inside `root` relative to it, with forward slashes. Any other file stays as it is. */
export function shortFile(root: string, file: string): string {
	const relative = path.relative(root, file);
	const outside = relative.startsWith("..") || path.isAbsolute(relative);
	return (outside ? file : relative).replace(/\\/g, "/");
}

/** How far back the events page looks: what was asked, between an hour and two weeks. A day when it makes no sense. */
export function eventHours(asked: unknown): number {
	const hours = Number(asked);
	return Number.isFinite(hours) ? Math.min(24 * 14, Math.max(1, hours)) : 24;
}

/**
 * The sign-in to try when AWS can't be read. `profiles` starts with the main one; an
 * error can be about another. Text is never taken from the error itself.
 */
export function loginCommand(error: string, profiles: (string | undefined)[]): ShellCommand {
	const commands = profiles.map((profile) => ssoLogin(profile));
	return commands.find(({ text }) => text && error.endsWith(`Run: ${text}`)) ?? commands[0];
}
