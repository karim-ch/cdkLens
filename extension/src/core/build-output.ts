// A TypeScript file can be compiled before the app runs it, like a workspace
// package used from its dist folder. Traces still point at the .ts file (source
// maps), but editing it changes nothing until the package is built again.

import * as fs from "node:fs";
import * as path from "node:path";
import { ts } from "ts-morph";

/** The compiled copy of a .ts file that the app may be running instead of it. */
export function compiledCopyOf(file: string): string | undefined {
	if (!/\.tsx?$/.test(file) || file.endsWith(".d.ts")) return undefined;
	const tsconfig = ts.findConfigFile(path.dirname(file), ts.sys.fileExists);
	if (!tsconfig) return undefined;
	const config = ts.readConfigFile(tsconfig, ts.sys.readFile);
	const options = ts.parseJsonConfigFileContent(config.config ?? {}, ts.sys, path.dirname(tsconfig)).options;
	if (options.noEmit) return undefined;

	const js = file.replace(/\.tsx?$/, ".js");
	const compiled = options.outDir
		? path.join(options.outDir, path.relative(options.rootDir ?? path.dirname(tsconfig), js))
		: js;
	return fs.existsSync(compiled) ? compiled : undefined;
}
