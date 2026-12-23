import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { shellCommand, ssoLogin } from "../core/shell";

const HOSTILE = [
	"$(touch pwned)",
	"`id`",
	"a\\",
	"it's",
	'say "hi"',
	"; id",
	"=ls",
	"~",
	"*",
	"a b",
	"$HOME",
	"",
	"’;id",
];

describe("shellCommand on Linux and macOS", () => {
	const command = (args: string[], env = {}) => shellCommand("npx cdk deploy", args, env, "linux");

	it("quotes what the shell would act on, and only that", () => {
		assert.equal(command(["Dev/Orders", "stage=dev"]).text, "npx cdk deploy Dev/Orders stage=dev");
		assert.equal(command(["$(id)"]).text, "npx cdk deploy '$(id)'");
		assert.equal(command(["`id`"]).text, "npx cdk deploy '`id`'");
		assert.equal(command(["a\\"]).text, "npx cdk deploy 'a\\'");
		assert.equal(command(["it's"]).text, "npx cdk deploy 'it'\\''s'");
		assert.equal(command([], { STAGE: "$(id)" }).text, "STAGE='$(id)' npx cdk deploy");
	});

	it("gives the program exactly the values, in a real shell", { skip: process.platform === "win32" }, () => {
		const { text } = shellCommand("printf '%s\\n' \"$V\"", HOSTILE, {}, "linux");
		const run = spawnSync("sh", ["-c", text as string], { encoding: "utf8", env: { ...process.env, V: "first" } });
		assert.deepEqual(run.stdout.split("\n").slice(0, -1), ["first", ...HOSTILE]);
	});
});

describe("shellCommand on Windows", () => {
	const command = (args: string[], env = {}) => shellCommand("npx cdk deploy", args, env, "win32");

	it("sets variables and quotes the PowerShell way", () => {
		assert.equal(
			command(["My Stack"], { STAGE: "it's", TIER: "a" }).text,
			"$env:STAGE = 'it''s'; $env:TIER = 'a'; npx cdk deploy 'My Stack'",
		);
		assert.equal(command(["$(id)"]).text, "npx cdk deploy '$(id)'");
		assert.equal(command(["`id`"]).text, "npx cdk deploy '`id`'");
		assert.equal(command(["a\\"]).text, "npx cdk deploy 'a\\'");
		assert.equal(command(["’;id"]).text, "npx cdk deploy '’’;id'");
	});

	it("gives no command when cmd would act on an argument, but takes the same in a variable", () => {
		for (const value of ["a&calc", 'say "hi"', "%PATH%", "a|b"]) {
			const { text, note } = command([value]);
			assert.equal(text, undefined, value);
			assert.match(note ?? "", /No command to copy/);
		}
		assert.equal(command([], { Q: "a&b" }).text, "$env:Q = 'a&b'; npx cdk deploy");
	});
});

describe("shellCommand on both", () => {
	for (const platform of ["linux", "darwin", "win32"] as const) {
		it(`leaves out bad variable names and says so, on ${platform}`, () => {
			const { text, note } = shellCommand("npx", [], { "A;id": "1", "2B": "1", "C-D": "1" }, platform);
			assert.equal(text, "npx");
			assert.equal(note, "Left out, not valid as a variable name: A;id, 2B, C-D");
		});

		it(`gives no command for a line break or an invisible character, on ${platform}`, () => {
			for (const value of ["a\nid", "a\rid", "a\u0000", "a\u001b[2K", "a\u2028id", "a\u202eid"]) {
				for (const { text, note } of [
					shellCommand("npx", [value], {}, platform),
					shellCommand("npx", [], { A: value }, platform),
					shellCommand("npx", [], { [value]: "1" }, platform),
					ssoLogin(value, platform),
				]) {
					assert.equal(text, undefined);
					assert.match(note ?? "", /line break/);
				}
			}
		});
	}
});

describe("ssoLogin", () => {
	it("quotes the profile", () => {
		assert.equal(ssoLogin(undefined, "linux").text, "aws sso login");
		assert.equal(ssoLogin("dev", "linux").text, "aws sso login --profile dev");
		assert.equal(ssoLogin("$(id)", "linux").text, "aws sso login --profile '$(id)'");
		assert.equal(ssoLogin("it's", "win32").text, "aws sso login --profile 'it''s'");
	});
});
