// A throwaway VS Code profile and a copy of the sample app, for the test and the
// screenshots. AWS is answered by demo-aws.ts; should a call slip through, it
// finds no credentials here.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const EXTENSION = path.resolve(__dirname, "..", "..");
const SAMPLE = path.resolve(EXTENSION, "..", "examples", "sample-app");

/** Two, to switch between. The app ignores the variable; only the names matter here. */
const ENVIRONMENTS = { dev: { env: { SHOP: "dev" } }, prod: { env: { SHOP: "prod" }, profile: "demo-prod" } };

/** `environments: false` leaves the sample app as it is in the repo. */
export function makeScratch({ environments = true } = {}) {
	// Short on purpose: macOS limits the length of the socket path VS Code makes in its profile.
	const folder = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "cl-"));
	const app = path.join(folder, "shop");
	fs.cpSync(SAMPLE, app, {
		recursive: true,
		filter: (file) => !["node_modules", "cdk.out"].includes(path.basename(file)),
	});
	fs.symlinkSync(path.join(SAMPLE, "node_modules"), path.join(app, "node_modules"), "junction");
	if (environments) {
		fs.writeFileSync(path.join(app, "cdklens.config.json"), JSON.stringify({ environments: ENVIRONMENTS }));
	}
	const noAws = path.join(folder, "aws");
	fs.writeFileSync(noAws, "");
	const profile = path.join(folder, "u");
	return {
		app,
		settingsFile: path.join(profile, "User", "settings.json"),
		args: [
			app,
			"--disable-workspace-trust",
			"--skip-welcome",
			"--skip-release-notes",
			`--user-data-dir=${profile}`,
			`--extensions-dir=${path.join(folder, "x")}`,
		],
		env: {
			AWS_PROFILE: undefined,
			AWS_ACCESS_KEY_ID: undefined,
			AWS_SECRET_ACCESS_KEY: undefined,
			AWS_CONFIG_FILE: noAws,
			AWS_SHARED_CREDENTIALS_FILE: noAws,
			AWS_EC2_METADATA_DISABLED: "true",
		},
		remove: () => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
	};
}
