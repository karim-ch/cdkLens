// Builds the marketplace README from the repo README, with absolute image links.
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const repo = pkg.repository.url.replace(/^git\+/, "").replace(/\.git$/, "");
const raw = `${repo.replace("https://github.com/", "https://raw.githubusercontent.com/")}/main/`;

const readme = readFileSync("../README.md", "utf8")
	.replace(/(src|href)="(?!https?:)([^"]+)"/g, (_, attr, p) => `${attr}="${raw}${p}"`)
	.replace(/\]\((?!https?:|#)([^)]+)\)/g, (_, p) => `](${repo}/blob/main/${p})`);
writeFileSync("README.md", readme);
copyFileSync("../LICENSE", "LICENSE");
copyFileSync("../CHANGELOG.md", "CHANGELOG.md");
