// Starts a real VS Code, with a throwaway profile, on a copy of the sample app
// and runs suite.ts inside it. Set VSCODE_PATH to use an installed VS Code;
// without it, one is downloaded.

import * as path from "node:path";
import { runTests } from "@vscode/test-electron";
import { EXTENSION, makeScratch } from "./scratch";

async function main() {
	const scratch = makeScratch();
	try {
		await runTests({
			vscodeExecutablePath: process.env.VSCODE_PATH || undefined,
			extensionDevelopmentPath: EXTENSION,
			extensionTestsPath: path.join(__dirname, "suite.js"),
			extensionTestsEnv: scratch.env,
			launchArgs: scratch.args,
		});
	} finally {
		scratch.remove();
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
