// Writes THIRD_PARTY_NOTICES.txt: every package esbuild put in the bundle, under
// its licence text. Fails on a package without a licence, so none ships uncredited.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODULES = fileURLToPath(new URL("../node_modules/", import.meta.url));
const PACKAGE_FOLDER = /^.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+/;
const ICONS = `AWS service icons (media/icons)

From the AWS Architecture Icons, https://aws.amazon.com/architecture/icons/
Copyright Amazon.com, Inc. or its affiliates. They are not covered by the MIT
licence of cdkLens and remain subject to AWS's terms.`;

/** `metafile` is esbuild's; `dataPackages` are the ones shipped as files next to the bundle. */
export function writeNotices(metafile, target, { dataPackages = [], icons = false } = {}) {
	const bundled = Object.keys(metafile.inputs).flatMap((file) => path.resolve(file).match(PACKAGE_FOLDER)?.[0] ?? []);
	const folders = new Set([...bundled, ...dataPackages.map((name) => path.join(MODULES, name))]);

	/** Many packages share a licence text word for word; each text is printed once. */
	const packagesByText = new Map();
	for (const folder of [...folders].sort()) {
		const { name, version, license } = JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8"));
		if (!license) throw new Error(`${name} names no licence.`);
		const texts = readdirSync(folder)
			.filter((file) => /^(licen[cs]e|notice)/i.test(file))
			.map((file) => readFileSync(path.join(folder, file), "utf8").trim());
		const text = texts.join("\n\n") || `Licensed under ${license}. The package carries no licence text of its own.`;
		packagesByText.set(text, [...(packagesByText.get(text) ?? []), `${name} ${version} (${license})`]);
	}

	const sections = [...packagesByText].map(([text, packages]) => `${packages.join("\n")}\n\n${text}`);
	if (icons) sections.unshift(ICONS);
	const divider = `\n\n${"-".repeat(80)}\n\n`;
	writeFileSync(target, `cdkLens includes the following third-party software.${divider}${sections.join(divider)}\n`);
}
