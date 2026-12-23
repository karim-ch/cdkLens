// Commands to copy into a terminal. cdkLens never runs them, but the user will,
// and stack names and environment values come from the repository: they must
// reach the program as plain text, never as something the shell runs.

export interface ShellCommand {
	/** Missing when no safe command can be given; `note` then says why. */
	text?: string;
	note?: string;
}

/** Line breaks would run the rest as a command of its own; the others can hide text from the reader. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/** On Windows npx is a batch file, so arguments pass through cmd, where no quoting makes these safe. */
const CMD_SPECIAL = /["&|<>^%!]/;
/** Arguments that mean the same with and without quotes in every shell. */
const PLAIN = /^[\w/-][\w/=-]*$/;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `program` as it is, with quoted arguments and variables: for PowerShell on Windows, a POSIX shell elsewhere. */
export function shellCommand(
	program: string,
	args: string[],
	env: Record<string, string> = {},
	platform: NodeJS.Platform = process.platform,
): ShellCommand {
	const windows = platform === "win32";
	if ([...args, ...Object.keys(env), ...Object.values(env)].some((value) => INVISIBLE.test(value))) {
		return { note: "No command to copy: a name or value in it has a line break or another invisible character." };
	}
	if (windows && args.some((value) => CMD_SPECIAL.test(value))) {
		return {
			note: `No command to copy: a name or value in it has one of " & | < > ^ % !, which Windows can't pass safely.`,
		};
	}

	const quote = windows ? quotePowerShell : quotePosix;
	const variables = Object.entries(env).filter(([name]) => VARIABLE_NAME.test(name));
	const prefix = variables.map(([name, value]) =>
		windows ? `$env:${name} = ${quote(value)};` : `${name}=${quote(value)}`,
	);
	const leftOut = Object.keys(env).filter((name) => !VARIABLE_NAME.test(name));
	return {
		text: [...prefix, program, ...args.map((arg) => (PLAIN.test(arg) ? arg : quote(arg)))].join(" "),
		note: leftOut.length > 0 ? `Left out, not valid as a variable name: ${leftOut.join(", ")}` : undefined,
	};
}

/** The sign-in for an expired SSO session. */
export function ssoLogin(profile: string | undefined, platform?: NodeJS.Platform): ShellCommand {
	return shellCommand("aws sso login", profile ? ["--profile", profile] : [], {}, platform);
}

function quotePosix(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** PowerShell also ends a string at a typographic single quote; doubling any of them keeps it as text. */
function quotePowerShell(value: string): string {
	return `'${value.replace(/['‘’‚‛]/g, "$&$&")}'`;
}
