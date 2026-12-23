# cdklens CLI

The command-line half of [cdkLens](../README.md). Same engine as the VS Code extension.

```sh
npx cdklens summary
npx cdklens reach lib/constructs/api-service.ts:46
npx cdklens trace /Prod/Payments/Api/Handler
npx cdklens impact lib/constructs/api-service.ts:28 sortKey.name=id --fail-on-replace
```

Add `--json` for machine-readable output, for CI or AI agents. `impact` is always a preview: it edits, resynthesizes, diffs every stack, and restores the file. cdklens doesn't deploy.
