// Bundles the extension into one file and ships the CloudFormation spec next to it.
import { copyFileSync } from "node:fs";
import { build } from "esbuild";
import { writeNotices } from "./notices.mjs";

const { metafile } = await build({
	// The synth worker runs in its own process, so it ships as its own file.
	entryPoints: { extension: "src/extension.ts", "synth-worker": "src/core/synth-worker.ts" },
	bundle: true,
	platform: "node",
	target: "node18",
	format: "cjs",
	outdir: "dist",
	external: ["vscode"],
	minify: true,
	sourcemap: false,
	metafile: true,
	logLevel: "info",
});

// The Python synth worker is a script run by the app's interpreter, so it ships as is.
copyFileSync("src/core/synth-worker.py", "dist/synth-worker.py");

// The spec library reads db.json.gz from "<its dir>/..", which is the extension root once bundled.
copyFileSync("node_modules/@aws-cdk/aws-service-spec/db.json.gz", "db.json.gz");

writeNotices(metafile, "THIRD_PARTY_NOTICES.txt", { dataPackages: ["@aws-cdk/aws-service-spec"], icons: true });
