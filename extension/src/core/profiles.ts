// The AWS profiles on this machine and which account each one points to, so a
// stack can be read with the credentials for its own account. Only names,
// account ids and regions are kept. Keys and tokens are never read out.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Environment } from "./environments";

export interface AwsProfile {
	name: string;
	account?: string;
	region?: string;
}

/** The only keys read from a profile section; everything else is dropped on parse. */
const KEPT_KEYS = ["sso_account_id", "aws_account_id", "role_arn", "region"];

/** Profiles from the AWS config and credentials files (paths default to the AWS CLI's). */
export function awsProfiles(
	configFile = defaultConfigFile(),
	credentialsFile = defaultCredentialsFile(),
): AwsProfile[] {
	const profiles = new Map<string, AwsProfile>();
	const add = (name: string, keys: Record<string, string>) => {
		const known = profiles.get(name);
		profiles.set(name, {
			name,
			account: known?.account ?? accountOf(keys),
			region: known?.region ?? keys.region,
		});
	};
	for (const [section, keys] of parseSections(configFile)) {
		const name = section === "default" ? "default" : section.match(/^profile\s+(.+)$/)?.[1];
		if (name) add(name, keys);
	}
	for (const [section, keys] of parseSections(credentialsFile)) add(section, keys);
	return [...profiles.values()];
}

/**
 * Account -> profile for one environment, lowest priority first: accounts that
 * exactly one profile points to, then the config's "accounts", then the
 * environment's own profile for its own account (unless it only fills in for
 * stacks without an account).
 */
export function accountProfilesFor(
	environment: Pick<Environment, "profile" | "liveOnlyProfile">,
	explicit: Record<string, string>,
	profiles: AwsProfile[],
): Record<string, string> {
	const byAccount = new Map<string, string[]>();
	for (const { name, account } of profiles) {
		if (account) byAccount.set(account, [...(byAccount.get(account) ?? []), name]);
	}
	const map: Record<string, string> = {};
	for (const [account, names] of byAccount) if (names.length === 1) map[account] = names[0];
	Object.assign(map, explicit);
	const own = profiles.find((p) => p.name === environment.profile)?.account;
	if (own && environment.profile && !environment.liveOnlyProfile) map[own] = environment.profile;
	return map;
}

function accountOf(keys: Record<string, string>): string | undefined {
	const fromRole = keys.role_arn?.match(/^arn:[^:]*:iam::(\d{12}):/)?.[1];
	return keys.sso_account_id || keys.aws_account_id || fromRole || undefined;
}

function defaultConfigFile(): string {
	return process.env.AWS_CONFIG_FILE || path.join(os.homedir(), ".aws", "config");
}

function defaultCredentialsFile(): string {
	return process.env.AWS_SHARED_CREDENTIALS_FILE || path.join(os.homedir(), ".aws", "credentials");
}

/** Section name -> the kept keys of that section. A missing or unreadable file has no sections. */
function parseSections(file: string): Map<string, Record<string, string>> {
	const sections = new Map<string, Record<string, string>>();
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return sections;
	}
	let current: Record<string, string> | undefined;
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#") || line.startsWith(";")) continue;
		const header = line.match(/^\[(.+)\]$/);
		if (header) {
			const name = header[1].trim();
			// "sso-session" and "services" sections are not profiles.
			current = /^(sso-session|services)\s/.test(name) ? undefined : {};
			if (current) sections.set(name, current);
			continue;
		}
		const pair = line.match(/^([\w.-]+)\s*=\s*(.*)$/);
		if (current && pair && KEPT_KEYS.includes(pair[1])) current[pair[1]] = pair[2].trim();
	}
	return sections;
}
