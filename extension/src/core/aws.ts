// What is actually deployed, read-only. Every AWS call in this file is a
// Describe, Get, List or Filter, plus DetectStackDrift, which AWS counts as a read
// too: cdkLens never changes anything in your account.

import * as fs from "node:fs";
import {
	CloudFormationClient,
	DescribeStackDriftDetectionStatusCommand,
	type DescribeStackDriftDetectionStatusOutput,
	DescribeStackEventsCommand,
	DescribeStackResourceDriftsCommand,
	DescribeStacksCommand,
	DetectStackDriftCommand,
	GetTemplateCommand,
	ListStackResourcesCommand,
	type Stack,
	type StackEvent,
	type StackResourceDrift,
} from "@aws-sdk/client-cloudformation";
import { CloudWatchClient, DescribeAlarmsCommand, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { DescribeServicesCommand, ECSClient } from "@aws-sdk/client-ecs";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { type AssemblyDiff, diffNested, diffOfStack } from "./diff";
import type { AssemblyModel, NestedStackInfo, StackInfo } from "./model";
import { ssoLogin } from "./shell";
import { type StackVersion, TemplateCache } from "./template-cache";

export interface AwsOptions {
	/** A profile from ~/.aws/config. Without one, the default credential chain is used. */
	profile?: string;
	/** Region for stacks that don't pin one in their `env`. */
	region?: string;
	/** Account id -> profile. A stack in one of these accounts is read with that profile's credentials. */
	accountProfiles?: Record<string, string>;
	/** Where deployed templates are kept between runs. Without it, only for the life of this object. */
	templateCacheDir?: string;
}

export interface Identity {
	account: string;
	arn: string;
}

/** "unreadable": the stack's region couldn't be listed with these credentials. */
export type LiveStatus = "deployed" | "failed" | "in-progress" | "not-deployed" | "other-account" | "unreadable";

/** Whether resources were changed outside CloudFormation, as of the last detection. */
export type DriftStatus = "Drifted" | "InSync" | "NotChecked" | "Unknown";

export interface StackDrift {
	status: DriftStatus;
	checkedAt?: string;
}

export interface LiveStackSummary {
	stackPath: string;
	stackName: string;
	region: string;
	/** The account the stack targets. Undefined for environment-agnostic stacks. */
	account?: string;
	status: LiveStatus;
	/** CloudFormation's own status string, e.g. UPDATE_ROLLBACK_COMPLETE. */
	rawStatus?: string;
	lastUpdated?: string;
	stackId?: string;
	/** The last known drift, nested stacks included. Undefined when the stack isn't deployed. */
	drift?: StackDrift;
	error?: string;
}

export interface LiveResource {
	logicalId: string;
	physicalId?: string;
	type: string;
	status?: string;
	constructPath?: string;
	/** Construct path of the nested stack the resource is deployed in. Undefined at the top of the stack. */
	nestedStack?: string;
}

export interface DeployFailure {
	logicalId: string;
	type?: string;
	status: string;
	reason: string;
	time?: string;
	constructPath?: string;
}

export interface LiveStackDetail extends LiveStackSummary {
	resources: LiveResource[];
	/** Only failures from the most recent stack operation. Older ones are history, not news. */
	failures: DeployFailure[];
	/** What deploying the local synth would change. Undefined when the stack isn't deployed. */
	pending?: AssemblyDiff;
	/** Parts that couldn't be read, e.g. "no permission for cloudformation:GetTemplate". */
	warnings: string[];
}

export interface AlarmState {
	name: string;
	state: "OK" | "ALARM" | "INSUFFICIENT_DATA";
	reason?: string;
	since?: string;
}

export interface EcsServiceState {
	arn: string;
	name: string;
	desired: number;
	running: number;
	pending: number;
	/** IN_PROGRESS while a deployment rolls out, then COMPLETED or FAILED. */
	rollout?: string;
}

export interface MetricQuery {
	/** What the chart is called, e.g. "Errors". */
	label: string;
	/** Construct path of the resource the metric belongs to. */
	resource: string;
	namespace: string;
	metric: string;
	dimensions: Record<string, string>;
	stat: "Sum" | "Average" | "Maximum";
	unit?: string;
}

export interface MetricSeries extends MetricQuery {
	points: { time: number; value: number }[];
}

export interface LogEvent {
	time: number;
	message: string;
	stream?: string;
}

function liveStatus(cfnStatus: string | undefined): LiveStatus {
	if (!cfnStatus || cfnStatus === "DELETE_COMPLETE") return "not-deployed";
	if (cfnStatus.endsWith("_FAILED") || cfnStatus.includes("ROLLBACK")) return "failed";
	if (cfnStatus.endsWith("_IN_PROGRESS")) return "in-progress";
	return "deployed";
}

function lastUpdated(stack: Stack | undefined): string | undefined {
	return (stack?.LastUpdatedTime ?? stack?.CreationTime)?.toISOString();
}

/** Several stacks as one: drifted when any is, in sync only when all are. */
export function worstDrift(statuses: (string | undefined)[]): DriftStatus {
	if (statuses.includes("DRIFTED")) return "Drifted";
	if (statuses.some((s) => !s || s === "NOT_CHECKED")) return "NotChecked";
	return statuses.every((s) => s === "IN_SYNC") ? "InSync" : "Unknown";
}

/** What CloudFormation remembers of the last detection on a stack and its nested stacks. */
function lastDrift(stack: Stack | undefined, nested: Stack[] = []): StackDrift | undefined {
	if (!stack || stack.StackStatus === "DELETE_COMPLETE") return undefined;
	const known = [stack, ...nested].map((s) => s.DriftInformation);
	const times = known.map((d) => d?.LastCheckTimestamp?.getTime()).filter((t) => t !== undefined);
	return {
		status: worstDrift(known.map((d) => d?.StackDriftStatus)),
		checkedAt: times.length > 0 ? new Date(Math.min(...times)).toISOString() : undefined,
	};
}

// A whole-app sweep makes many calls; back off on throttling instead of failing.
const RETRY = { maxAttempts: 8, retryMode: "adaptive" } as const;

type ClientFactory<T> = (config: { region: string; credentials: Credentials } & typeof RETRY) => T;

/** Credentials for a profile (or the default chain). A failure carries the profile, to say which one to sign in to. */
function credentialsFor(profile?: string): Credentials {
	const chain = fromNodeProviderChain(profile ? { profile } : {});
	const named = profile ?? process.env.AWS_PROFILE;
	return async (properties) => {
		try {
			return await chain(properties);
		} catch (err) {
			if (named && err instanceof Error) Object.assign(err, { cdklensProfile: named });
			throw err;
		}
	};
}

type Credentials = ReturnType<typeof fromNodeProviderChain>;
/** Clients are kept per profile and region, under the key "<profile>|<region>". */
type Clients<T> = Map<string, T>;

export class AwsLive {
	private readonly credentials = new Map<string, Credentials>();
	private readonly cloudFormation: Clients<CloudFormationClient> = new Map();
	private readonly cloudWatchLogs: Clients<CloudWatchLogsClient> = new Map();
	private readonly cloudWatch: Clients<CloudWatchClient> = new Map();
	private readonly ecs: Clients<ECSClient> = new Map();
	private readonly whoAmI = new Map<string, Promise<Identity>>();
	private readonly templates: TemplateCache;

	constructor(private readonly opts: AwsOptions) {
		this.templates = new TemplateCache(opts.templateCacheDir);
	}

	/** The profile that reads a stack in this account: its mapped one, else the main one. */
	profileFor(account?: string): string | undefined {
		return this.mappedProfile(account) ?? this.opts.profile;
	}

	/** Who the credentials of a profile (default: the main one) are. */
	identity(profile = this.opts.profile): Promise<Identity> {
		const key = profile ?? "";
		let who = this.whoAmI.get(key);
		if (!who) {
			const sts = new STSClient({ region: this.defaultRegion(), credentials: this.credentialsOf(profile) });
			who = sts
				.send(new GetCallerIdentityCommand({}))
				.then((r) => ({ account: r.Account ?? "", arn: r.Arn ?? "" }))
				.catch((err) => {
					// Forget a failure, so signing in again (aws sso login) takes effect on the next call.
					this.whoAmI.delete(key);
					throw err;
				})
				.finally(() => sts.destroy());
			this.whoAmI.set(key, who);
		}
		return who;
	}

	/** Deploy status of every stack in the app, using one paginated DescribeStacks per region. */
	async summaries(model: AssemblyModel): Promise<LiveStackSummary[]> {
		// Each account is asked with its own profile, one DescribeStacks listing per profile and region.
		const groups = new Map<string, StackInfo[]>();
		for (const stack of model.stacks.values()) {
			const key = `${this.profileFor(stack.account) ?? ""}|${this.regionOf(stack)}`;
			groups.set(key, [...(groups.get(key) ?? []), stack]);
		}

		const summaries: LiveStackSummary[] = [];
		for (const stacks of groups.values()) {
			const { account } = stacks[0];
			const region = this.regionOf(stacks[0]);
			// One profile or region we can't read shouldn't hide the others.
			let me: Identity | undefined;
			let deployed: Map<string, Stack> | undefined;
			let regionError: string | undefined;
			try {
				me = await this.identity(this.profileFor(account));
				deployed = await this.listDeployedStacks(region, account);
			} catch (err) {
				regionError = `Can't list stacks in ${region}: ${explainAwsError(err)}`;
			}
			const nestedOf = new Map<string, Stack[]>();
			for (const child of deployed?.values() ?? []) {
				if (child.RootId) nestedOf.set(child.RootId, [...(nestedOf.get(child.RootId) ?? []), child]);
			}
			for (const stack of stacks) {
				const base = { stackPath: stack.path, stackName: stack.stackName, region, account: stack.account };
				const mismatch = me && accountMismatch(stack, me, this.mappedProfile(stack.account));
				if (mismatch) {
					summaries.push({ ...base, status: "other-account", error: mismatch });
					continue;
				}
				if (!deployed) {
					summaries.push({ ...base, status: "unreadable", error: regionError });
					continue;
				}
				const live = deployed.get(stack.stackName);
				summaries.push({
					...base,
					status: liveStatus(live?.StackStatus),
					rawStatus: live?.StackStatus,
					lastUpdated: lastUpdated(live),
					stackId: live?.StackId,
					drift: lastDrift(live, nestedOf.get(live?.StackId ?? "")),
				});
			}
		}
		return summaries;
	}

	/** One stack in depth: its resources, its latest failures, and what a deploy would change. */
	async detail(model: AssemblyModel, stack: StackInfo): Promise<LiveStackDetail> {
		const region = this.regionOf(stack);
		const base = {
			stackPath: stack.path,
			stackName: stack.stackName,
			region,
			account: stack.account,
			resources: [],
			failures: [],
			warnings: [],
		};

		const me = await this.identity(this.profileFor(stack.account));
		const mismatch = accountMismatch(stack, me, this.mappedProfile(stack.account));
		if (mismatch) return { ...base, status: "other-account", error: mismatch };

		const cfn = this.cloudFormationIn(region, stack.account);
		let live: Stack | undefined;
		try {
			const response = await cfn.send(new DescribeStacksCommand({ StackName: stack.stackName }));
			live = response.Stacks?.[0];
		} catch (err) {
			// CloudFormation reports a missing stack as a validation error, not an empty list.
			if (/does not exist/i.test(String(err))) return { ...base, status: "not-deployed" };
			throw err;
		}

		const constructPathOf = constructPathsIn(model, stack);

		// Each part on its own: a role that can't read events should still see resources and changes.
		const warnings: string[] = [];
		const attempt = <T>(promise: Promise<T>): Promise<T | undefined> =>
			promise.catch((err) => {
				warnings.push(explainAwsError(err));
				return undefined;
			});
		const version = { stackId: live?.StackId, lastUpdated: lastUpdated(live), rawStatus: live?.StackStatus };
		const [resources, failures, deployed] = await Promise.all([
			attempt(this.listWithNested(cfn, model, stack)),
			attempt(this.latestFailures(cfn, stack.stackName, constructPathOf)),
			attempt(this.deployedTemplate(stack, version)),
		]);

		const pending = deployed ? await attempt(pendingChanges(this, model, stack, deployed, resources)) : undefined;

		return {
			...base,
			status: liveStatus(live?.StackStatus),
			rawStatus: live?.StackStatus,
			lastUpdated: lastUpdated(live),
			stackId: live?.StackId,
			resources: resources ?? [],
			failures: failures ?? [],
			pending,
			warnings,
		};
	}

	/** Asks CloudFormation to compare a stack's resources with its template. Changes no resource. Returns the detection's id. */
	async startDriftDetection(stack: StackInfo, stackName: string): Promise<string> {
		const response = await this.cloudFormationIn(this.regionOf(stack), stack.account).send(
			new DetectStackDriftCommand({ StackName: stackName }),
		);
		return response.StackDriftDetectionId ?? "";
	}

	/** How far a detection is. */
	driftDetection(stack: StackInfo, detectionId: string): Promise<DescribeStackDriftDetectionStatusOutput> {
		return this.cloudFormationIn(this.regionOf(stack), stack.account).send(
			new DescribeStackDriftDetectionStatusCommand({ StackDriftDetectionId: detectionId }),
		);
	}

	/** What the last detection found, for every resource it can compare. */
	async resourceDrifts(stack: StackInfo, stackName: string): Promise<StackResourceDrift[]> {
		const cfn = this.cloudFormationIn(this.regionOf(stack), stack.account);
		const drifts: StackResourceDrift[] = [];
		let nextToken: string | undefined;
		do {
			const page = await cfn.send(
				new DescribeStackResourceDriftsCommand({ StackName: stackName, NextToken: nextToken, MaxResults: 100 }),
			);
			drifts.push(...(page.StackResourceDrifts ?? []));
			nextToken = page.NextToken;
		} while (nextToken);
		return drifts;
	}

	/** Recent events from one log group, oldest first. Defaults to the last hour. */
	async recentLogs(
		region: string,
		logGroupName: string,
		opts: { since?: number; limit?: number; account?: string } = {},
	) {
		const response = await this.cloudWatchLogsIn(region, opts.account).send(
			new FilterLogEventsCommand({
				logGroupName,
				startTime: opts.since ?? Date.now() - 60 * 60 * 1000,
				limit: opts.limit ?? 100,
			}),
		);
		return (response.events ?? []).map(
			(e): LogEvent => ({ time: e.timestamp ?? 0, message: (e.message ?? "").trimEnd(), stream: e.logStreamName }),
		);
	}

	/**
	 * The template CloudFormation is running for a stack, or undefined when it isn't deployed.
	 * With the stack's version from DescribeStacks, it is downloaded only once per version.
	 */
	deployedTemplate(stack: StackInfo, version?: StackVersion): Promise<unknown> {
		return this.templates.get(version, () => this.downloadTemplate(stack));
	}

	private async downloadTemplate(stack: StackInfo): Promise<unknown> {
		try {
			const response = await this.cloudFormationIn(this.regionOf(stack), stack.account).send(
				new GetTemplateCommand({ StackName: stack.stackName, TemplateStage: "Original" }),
			);
			return parseJson(response.TemplateBody);
		} catch (err) {
			if (/does not exist/i.test(String(err))) return undefined;
			throw err;
		}
	}

	/** Every resource of a deployed stack, with physical ids and the construct each belongs to. */
	resourcesOf(model: AssemblyModel, stack: StackInfo): Promise<LiveResource[]> {
		return this.listWithNested(this.cloudFormationIn(this.regionOf(stack), stack.account), model, stack);
	}

	/** The template deployed for a nested stack, by the ARN its parent's resource reports. Undefined when gone. */
	async deployedNestedTemplate(stack: StackInfo, stackArn: string): Promise<unknown> {
		const nested = { ...stack, stackName: stackArn };
		try {
			const response = await this.cloudFormationIn(this.regionOf(stack), stack.account).send(
				new DescribeStacksCommand({ StackName: stackArn }),
			);
			const live = response.Stacks?.[0];
			const version = { stackId: live?.StackId, lastUpdated: lastUpdated(live), rawStatus: live?.StackStatus };
			return await this.deployedTemplate(nested, version);
		} catch (err) {
			if (/does not exist/i.test(String(err))) return undefined;
			throw err;
		}
	}

	/** Stack events newer than `since` (epoch ms), newest first. Reads at most a few pages. */
	async eventsSince(stack: StackInfo, since: number): Promise<StackEvent[]> {
		const cfn = this.cloudFormationIn(this.regionOf(stack), stack.account);
		const events: StackEvent[] = [];
		let nextToken: string | undefined;
		for (let page = 0; page < 3; page++) {
			const response = await cfn.send(
				new DescribeStackEventsCommand({ StackName: stack.stackName, NextToken: nextToken }),
			);
			const page_ = response.StackEvents ?? [];
			const fresh = page_.filter((e) => (e.Timestamp?.getTime() ?? 0) > since);
			events.push(...fresh);
			if (fresh.length < page_.length || !response.NextToken) break;
			nextToken = response.NextToken;
		}
		return events;
	}

	/** Current state of CloudWatch alarms, by name. */
	async alarmStates(region: string, names: string[], account?: string): Promise<AlarmState[]> {
		const states: AlarmState[] = [];
		// DescribeAlarms takes at most 100 names per call.
		for (let i = 0; i < names.length; i += 100) {
			const response = await this.cloudWatchIn(region, account).send(
				new DescribeAlarmsCommand({
					AlarmNames: names.slice(i, i + 100),
					AlarmTypes: ["MetricAlarm", "CompositeAlarm"],
				}),
			);
			for (const alarm of [...(response.MetricAlarms ?? []), ...(response.CompositeAlarms ?? [])]) {
				states.push({
					name: alarm.AlarmName ?? "",
					state: (alarm.StateValue as AlarmState["state"]) ?? "INSUFFICIENT_DATA",
					reason: alarm.StateReason,
					since: alarm.StateUpdatedTimestamp?.toISOString(),
				});
			}
		}
		return states;
	}

	/** Desired and running task counts for ECS services, by service ARN. */
	async ecsServices(region: string, serviceArns: string[], account?: string): Promise<EcsServiceState[]> {
		// DescribeServices works one cluster at a time, ten services per call.
		const byCluster = new Map<string, string[]>();
		for (const arn of serviceArns) {
			const cluster = arn.match(/:service\/([^/]+)\//)?.[1];
			if (cluster) byCluster.set(cluster, [...(byCluster.get(cluster) ?? []), arn]);
		}
		const services: EcsServiceState[] = [];
		for (const [cluster, arns] of byCluster) {
			for (let i = 0; i < arns.length; i += 10) {
				const response = await this.ecsIn(region, account).send(
					new DescribeServicesCommand({ cluster, services: arns.slice(i, i + 10) }),
				);
				for (const service of response.services ?? []) {
					const primary = service.deployments?.find((d) => d.status === "PRIMARY");
					services.push({
						arn: service.serviceArn ?? "",
						name: service.serviceName ?? "",
						desired: service.desiredCount ?? 0,
						running: service.runningCount ?? 0,
						pending: service.pendingCount ?? 0,
						rollout: primary?.rolloutState,
					});
				}
			}
		}
		return services;
	}

	/** CloudWatch series for the last few hours, one point per five minutes. */
	async metricSeries(region: string, queries: MetricQuery[], hours = 3, account?: string): Promise<MetricSeries[]> {
		const end = new Date();
		const start = new Date(end.getTime() - hours * 3600 * 1000);
		const series = queries.map((query): MetricSeries => ({ ...query, points: [] }));
		// GetMetricData takes at most 500 queries per call. Query ids must start with a letter.
		for (let offset = 0; offset < queries.length; offset += 500) {
			const batch = queries.slice(offset, offset + 500);
			let nextToken: string | undefined;
			do {
				const response = await this.cloudWatchIn(region, account).send(
					new GetMetricDataCommand({
						StartTime: start,
						EndTime: end,
						NextToken: nextToken,
						ScanBy: "TimestampAscending",
						MetricDataQueries: batch.map((query, i) => ({
							Id: `q${offset + i}`,
							MetricStat: {
								Metric: {
									Namespace: query.namespace,
									MetricName: query.metric,
									Dimensions: Object.entries(query.dimensions).map(([Name, Value]) => ({ Name, Value })),
								},
								Period: 300,
								Stat: query.stat,
							},
						})),
					}),
				);
				for (const result of response.MetricDataResults ?? []) {
					const target = series[Number(result.Id?.slice(1))];
					(result.Timestamps ?? []).forEach((time, i) => {
						target?.points.push({ time: time.getTime(), value: result.Values?.[i] ?? 0 });
					});
				}
				nextToken = response.NextToken;
			} while (nextToken);
		}
		return series;
	}

	dispose() {
		for (const clients of [this.cloudFormation, this.cloudWatchLogs, this.cloudWatch, this.ecs]) {
			for (const client of clients.values()) client.destroy();
		}
	}

	private defaultRegion(): string {
		return this.opts.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "us-east-1";
	}

	private regionOf(stack: StackInfo): string {
		return stack.region ?? this.defaultRegion();
	}

	/** The profile mapped to this account, when there is one. */
	private mappedProfile(account?: string): string | undefined {
		return account ? this.opts.accountProfiles?.[account] : undefined;
	}

	private credentialsOf(profile?: string): Credentials {
		let credentials = this.credentials.get(profile ?? "");
		if (!credentials) {
			credentials = credentialsFor(profile);
			this.credentials.set(profile ?? "", credentials);
		}
		return credentials;
	}

	private clientFor<T>(clients: Clients<T>, region: string, account: string | undefined, make: ClientFactory<T>): T {
		const profile = this.profileFor(account);
		const key = `${profile ?? ""}|${region}`;
		let client = clients.get(key);
		if (!client) {
			client = make({ region, credentials: this.credentialsOf(profile), ...RETRY });
			clients.set(key, client);
		}
		return client;
	}

	private cloudFormationIn(region: string, account?: string): CloudFormationClient {
		return this.clientFor(this.cloudFormation, region, account, (config) => new CloudFormationClient(config));
	}

	private cloudWatchIn(region: string, account?: string): CloudWatchClient {
		return this.clientFor(this.cloudWatch, region, account, (config) => new CloudWatchClient(config));
	}

	private ecsIn(region: string, account?: string): ECSClient {
		return this.clientFor(this.ecs, region, account, (config) => new ECSClient(config));
	}

	private cloudWatchLogsIn(region: string, account?: string): CloudWatchLogsClient {
		return this.clientFor(this.cloudWatchLogs, region, account, (config) => new CloudWatchLogsClient(config));
	}

	private async listDeployedStacks(region: string, account?: string): Promise<Map<string, Stack>> {
		const byName = new Map<string, Stack>();
		let nextToken: string | undefined;
		do {
			const page = await this.cloudFormationIn(region, account).send(
				new DescribeStacksCommand({ NextToken: nextToken }),
			);
			for (const stack of page.Stacks ?? []) if (stack.StackName) byName.set(stack.StackName, stack);
			nextToken = page.NextToken;
		} while (nextToken);
		return byName;
	}

	/** Resources of the stack and of every nested stack in it, each read from its own deployed stack. */
	private async listWithNested(
		cfn: CloudFormationClient,
		model: AssemblyModel,
		stack: StackInfo,
		stackName = stack.stackName,
		nestedStack?: string,
	): Promise<LiveResource[]> {
		const own = await this.listResources(cfn, stackName, constructPathsIn(model, stack, nestedStack), nestedStack);
		const inside = stack.nested.filter((n) => n.parent === nestedStack);
		const deeper = await Promise.all(
			inside.map((n) => {
				const arn = nestedStackArn(own, n);
				return arn ? this.listWithNested(cfn, model, stack, arn, n.path) : [];
			}),
		);
		return [...own, ...deeper.flat()];
	}

	private async listResources(
		cfn: CloudFormationClient,
		stackName: string,
		constructPathOf: Map<string, string>,
		nestedStack?: string,
	) {
		const resources: LiveResource[] = [];
		let nextToken: string | undefined;
		do {
			const page = await cfn.send(new ListStackResourcesCommand({ StackName: stackName, NextToken: nextToken }));
			for (const summary of page.StackResourceSummaries ?? []) {
				const logicalId = summary.LogicalResourceId ?? "";
				resources.push({
					logicalId,
					physicalId: summary.PhysicalResourceId,
					type: summary.ResourceType ?? "",
					status: summary.ResourceStatus,
					constructPath: constructPathOf.get(logicalId),
					nestedStack,
				});
			}
			nextToken = page.NextToken;
		} while (nextToken);
		return resources;
	}

	private async latestFailures(cfn: CloudFormationClient, stackName: string, constructPathOf: Map<string, string>) {
		const startsAnOperation = (e: StackEvent) =>
			e.ResourceType === "AWS::CloudFormation::Stack" &&
			e.LogicalResourceId === stackName &&
			/^(CREATE|UPDATE|DELETE|IMPORT)_IN_PROGRESS$/.test(e.ResourceStatus ?? "");

		// Events come newest first. Read back until the start of the latest operation,
		// capped at a few pages so a stack with years of history stays cheap.
		const events: StackEvent[] = [];
		let nextToken: string | undefined;
		for (let page = 0; page < 5; page++) {
			const response = await cfn.send(new DescribeStackEventsCommand({ StackName: stackName, NextToken: nextToken }));
			events.push(...(response.StackEvents ?? []));
			if (events.some(startsAnOperation) || !response.NextToken) break;
			nextToken = response.NextToken;
		}

		const start = events.findIndex(startsAnOperation);
		const latestOperation = start >= 0 ? events.slice(0, start + 1) : events;
		return latestOperation
			.filter((e) => e.ResourceStatus?.endsWith("_FAILED") && e.LogicalResourceId !== stackName)
			.map(
				(e): DeployFailure => ({
					logicalId: e.LogicalResourceId ?? "",
					type: e.ResourceType,
					status: e.ResourceStatus ?? "",
					reason: e.ResourceStatusReason ?? "",
					time: e.Timestamp?.toISOString(),
					constructPath: constructPathOf.get(e.LogicalResourceId ?? ""),
				}),
			)
			.reverse();
	}
}

/** Logical id -> construct path, for the stack's own template or for one of its nested stacks. */
export function constructPathsIn(model: AssemblyModel, stack: StackInfo, nestedStack?: string): Map<string, string> {
	const byLogicalId = new Map<string, string>();
	for (const resource of model.resources.values()) {
		if (resource.stackPath === stack.path && resource.nestedStack === nestedStack) {
			byLogicalId.set(resource.logicalId, resource.path);
		}
	}
	return byLogicalId;
}

/** The ARN of a deployed nested stack: the physical id of its resource in the template above it. */
export function nestedStackArn(resources: LiveResource[], nested: NestedStackInfo): string | undefined {
	return resources.find(
		(r) =>
			r.type === "AWS::CloudFormation::Stack" && r.logicalId === nested.logicalId && r.nestedStack === nested.parent,
	)?.physicalId;
}

/**
 * What deploying the local synth would change: the stack's template and every
 * nested stack's, each against what is deployed. `resources` locates the nested stacks.
 */
export async function pendingChanges(
	aws: Pick<AwsLive, "deployedNestedTemplate">,
	model: AssemblyModel,
	stack: StackInfo,
	deployed: unknown,
	resources: LiveResource[] | undefined,
): Promise<AssemblyDiff> {
	// Without the stack's resources the nested stacks can't be found, and "no change" would be a guess.
	if (stack.nested.length > 0 && !resources)
		throw new Error("nested stacks can't be compared without the stack's resources");
	const changes = diffNested(
		comparable(deployed),
		comparable(readTemplate(stack.templateFile)),
		constructPathsIn(model, stack),
	);
	for (const nested of stack.nested) {
		const arn = nestedStackArn(resources ?? [], nested);
		const live = arn && (await aws.deployedNestedTemplate(stack, arn));
		if (!live) continue;
		const paths = constructPathsIn(model, stack, nested.path);
		changes.push(...diffNested(comparable(live), comparable(readTemplate(nested.templateFile)), paths, nested.path));
	}
	return diffOfStack(changes, stack.path, stack.displayName);
}

function readTemplate(file: string): unknown {
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Reads the local template each deployed resource belongs to: the stack's own, or its nested stack's. */
export function localTemplateOf(stack: StackInfo): (resource: LiveResource) => Template {
	const own = readTemplate(stack.templateFile) as Template;
	const nested = new Map(stack.nested.map((n) => [n.path, readTemplate(n.templateFile) as Template]));
	return (resource) => (resource.nestedStack ? nested.get(resource.nestedStack) : undefined) ?? own;
}

/**
 * A short reason for a failed AWS call. Permission errors name the action that
 * was refused, e.g. "no permission for ecs:DescribeServices".
 */
export function explainAwsError(err: unknown): string {
	const message = err instanceof Error ? err.message : String(err);
	const action = message.match(/not authorized to perform:?\s*([\w-]+:[\w*]+)/i)?.[1];
	if (action) return `no permission for ${action}`;
	if (/could not load credentials/i.test(message)) {
		return "no AWS credentials found. Pass --profile <name> (or set AWS_PROFILE), or sign in with aws configure sso";
	}
	// An expired SSO session or token: say which profile to sign in to.
	if (/\bsso\b|expired/i.test(message)) {
		const profile = (err as { cdklensProfile?: string })?.cdklensProfile;
		const login = ssoLogin(profile).text;
		return `${message.replace(/\.$/, "")}.${login ? ` Run: ${login}` : ""}`;
	}
	const name = (err as { name?: string })?.name ?? "";
	if (/AccessDenied|Unauthorized|Forbidden/i.test(name)) return `access denied (${message})`;
	return message;
}

/** `profile` is the one mapped to the stack's account, when there is one. */
function accountMismatch(stack: StackInfo, me: Identity, profile?: string): string | undefined {
	if (!stack.account || stack.account === me.account) return undefined;
	if (profile) return `targets account ${stack.account}; profile ${profile} is for account ${me.account}`;
	return `targets account ${stack.account}; no AWS profile for it. Add one to ~/.aws/config, or map it under "accounts" in cdklens.config.json.`;
}

function parseJson(text: string | undefined): unknown {
	if (!text) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		// Templates deployed as YAML. CDK never produces those, so there is nothing to compare.
		return undefined;
	}
}

/**
 * A template with what always differs between a synth and a deployed stack masked:
 * - asset hashes, because cdkLens synthesizes without bundling assets;
 * - characters outside ASCII, because CloudFormation returns them as "?".
 */
export function comparable(template: unknown): unknown {
	return JSON.parse(JSON.stringify(template), (_key, value) =>
		typeof value === "string" ? value.replace(/[a-f0-9]{64}/g, "<asset>").replace(/[^\p{ASCII}]/gu, "?") : value,
	);
}

type Template = { Resources?: Record<string, { Type?: string; Properties?: Record<string, unknown> }> };

/**
 * Log groups that belong to these resources: explicit log groups, a Lambda
 * function's own group (default or custom), and the awslogs group of each
 * container in an ECS task definition.
 */
export function logGroupsFor(
	resources: LiveResource[],
	localTemplate: Template | ((resource: LiveResource) => Template),
): { name: string; sources: string[] }[] {
	const physicalIdOf = new Map(resources.map((r) => [r.logicalId, r.physicalId]));
	// A template value is either a literal name or a { Ref } to a log group in the same stack.
	const nameOf = (value: unknown): string | undefined => {
		if (typeof value === "string") return value;
		const ref = (value as { Ref?: string } | undefined)?.Ref;
		return ref ? physicalIdOf.get(ref) : undefined;
	};

	const groups = new Map<string, Set<string>>();
	const add = (name: string | undefined, source: string) => {
		if (name) groups.set(name, (groups.get(name) ?? new Set()).add(source));
	};

	for (const resource of resources) {
		if (!resource.physicalId) continue;
		const template = typeof localTemplate === "function" ? localTemplate(resource) : localTemplate;
		const props = template.Resources?.[resource.logicalId]?.Properties ?? {};
		switch (resource.type) {
			case "AWS::Logs::LogGroup":
				add(resource.physicalId, resource.logicalId);
				break;
			case "AWS::Lambda::Function": {
				const custom = nameOf((props.LoggingConfig as { LogGroup?: unknown } | undefined)?.LogGroup);
				add(custom ?? `/aws/lambda/${resource.physicalId}`, resource.logicalId);
				break;
			}
			case "AWS::ECS::TaskDefinition": {
				const containers = (props.ContainerDefinitions ?? []) as {
					LogConfiguration?: { Options?: Record<string, unknown> };
				}[];
				for (const container of containers)
					add(nameOf(container.LogConfiguration?.Options?.["awslogs-group"]), resource.logicalId);
				break;
			}
		}
	}
	return [...groups].map(([name, sources]) => ({ name, sources: [...sources] }));
}

/** The most useful console page for a deployed resource, falling back to the stack's resource list. */
export function consoleUrl(region: string, resource: LiveResource, stackId?: string): string | undefined {
	const console = `https://${region}.console.aws.amazon.com`;
	const id = encodeURIComponent(resource.physicalId ?? "");
	switch (resource.type) {
		case "AWS::Lambda::Function":
			return `${console}/lambda/home?region=${region}#/functions/${id}`;
		case "AWS::DynamoDB::Table":
		case "AWS::DynamoDB::GlobalTable":
			return `${console}/dynamodbv2/home?region=${region}#table?name=${id}`;
		case "AWS::S3::Bucket":
			return `https://s3.console.aws.amazon.com/s3/buckets/${id}?region=${region}`;
		case "AWS::SQS::Queue":
			return `${console}/sqs/v3/home?region=${region}#/queues/${id}`;
		case "AWS::SNS::Topic":
			return `${console}/sns/v3/home?region=${region}#/topic/${id}`;
		case "AWS::Logs::LogGroup":
			// The CloudWatch console expects the group name encoded twice.
			return `${console}/cloudwatch/home?region=${region}#logsV2:log-groups/log-group/${encodeURIComponent(id)}`;
		case "AWS::IAM::Role":
			return `https://console.aws.amazon.com/iam/home#/roles/details/${id}`;
		case "AWS::ECS::Service": {
			const arn = resource.physicalId?.match(/service\/([^/]+)\/(.+)$/);
			if (!arn) return undefined;
			const [, cluster, service] = arn;
			return `${console}/ecs/v2/clusters/${encodeURIComponent(cluster)}/services/${encodeURIComponent(service)}/health?region=${region}`;
		}
		case "AWS::SecretsManager::Secret":
			return `${console}/secretsmanager/secret?name=${id}&region=${region}`;
		case "AWS::CloudWatch::Alarm":
			return `${console}/cloudwatch/home?region=${region}#alarmsV2:alarm/${id}`;
		default:
			if (!stackId) return undefined;
			return `${console}/cloudformation/home?region=${region}#/stacks/resources?stackId=${encodeURIComponent(stackId)}`;
	}
}

export function stackConsoleUrl(region: string, stackId: string): string {
	const console = `https://${region}.console.aws.amazon.com`;
	return `${console}/cloudformation/home?region=${region}#/stacks/stackinfo?stackId=${encodeURIComponent(stackId)}`;
}
