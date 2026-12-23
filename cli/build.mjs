// Bundles the CLI from the shared sources in ../extension.
import { copyFileSync } from "node:fs";
import { build } from "../extension/node_modules/esbuild/lib/main.js";
import { writeNotices } from "../extension/scripts/notices.mjs";

const { metafile } = await build({
	// The synth worker runs in its own process, so it ships as its own file.
	entryPoints: { cli: "../extension/src/cli.ts", "synth-worker": "../extension/src/core/synth-worker.ts" },
	bundle: true,
	platform: "node",
	target: "node18",
	format: "cjs",
	outdir: "dist",
	minify: true,
	metafile: true,
	logLevel: "info",
});
// The Python synth worker is a script run by the app's interpreter, so it ships as is.
copyFileSync("../extension/src/core/synth-worker.py", "dist/synth-worker.py");
// The spec library reads db.json.gz from "<bundle dir>/..".
copyFileSync("../extension/node_modules/@aws-cdk/aws-service-spec/db.json.gz", "db.json.gz");
copyFileSync("../LICENSE", "LICENSE");
writeNotices(metafile, "THIRD_PARTY_NOTICES.txt", { dataPackages: ["@aws-cdk/aws-service-spec"] });
