# How cdkLens works

A short tour of the code, for anyone curious or thinking of contributing.

## The one idea everything rests on

When CDK synthesizes an app with stack traces enabled, it writes down, for
every CloudFormation resource, the JavaScript stack at the moment that
resource was created. Those stacks pass through your code: the
`new lambda.Function(...)` line, the stack that created the construct around
it, the stage that created the stack, and the entry point.

So a synth already contains a complete map from resources to source lines. It
just isn't exposed anywhere. cdkLens reads it, indexes it by `file:line`, and
builds every feature on top of that index. Nothing is parsed or guessed per
service, and there is no configuration describing your repo.

## A request, end to end

```mermaid
flowchart LR
  A[Your CDK app] -->|synth with stack traces, no bundling| B[Cloud assembly]
  B --> C[tree.json<br/>construct tree]
  B --> D[templates<br/>CloudFormation]
  B --> E[metadata<br/>creation stack traces]
  E --> F[Line index<br/>file:line → resources]
  F --> G[ts-morph<br/>call site + props]
  G -->|edit| H[Resynth to scratch dir]
  H --> I[cloudformation-diff<br/>every stack]
```

Say you change `memorySize` in the inspector and press Preview.

1. **Synth** (`core/synth.ts`). The app has already been synthesized into a
   scratch folder. cdkLens runs the `app` command from `cdk.json` directly,
   with the same context the CDK CLI would pass and asset bundling turned off,
   which is about twice as fast as `cdk synth`. If the app needs context
   lookups, it falls back to the real CLI. When `cdk.json` runs the app with
   `tsx`, `ts-node` or `node`, it runs in a process that stays up between
   synths (`core/warm-synth.ts`, `core/synth-worker.ts`). A Python app does
   the same in its own interpreter (`core/warm-python.ts`, `core/synth-worker.py`),
   started from the app's virtualenv with `JSII_HOST_STACK_TRACES=1` so jsii
   writes Python frames into creation stacks (`core/python.ts`). Only the app's own
   modules are reloaded; aws-cdk-lib stays loaded. If a warm synth fails, a
   fresh process tries again, and warm synth is turned off for that app if
   only the fresh one succeeds.
2. **Load** (`core/assembly.ts`). The cloud assembly is read into one model:
   the construct tree from `tree.json`, every stack from the manifests
   (including one nested manifest per Stage), and every resource with its
   logical ID, type and creation frames. A `NestedStack` has its own template
   file in the assembly, found from the asset manifest (or the resource's
   `aws:asset:path` metadata), at any depth. Its resources are read from that
   template, and belong to the stack that deploys it: `stackPath` is that stack,
   `nestedStack` the nested construct path. The creation stacks are in the
   deployable stack's metadata, so tracing needs nothing more.
3. **Trace** (`core/trace.ts`). The construct's creation chain is the list of
   frames that created it, innermost first. A line's reach is every resource
   whose chain passes through it.
4. **Read the source** (`core/source.ts`). Python frames only show their line
   and are read-only. For each TypeScript frame, ts-morph finds the
   call at that exact line and column and classifies its props: literals,
   `Duration.x(n)`, enum members (choices read from the type checker), values
   defined elsewhere (followed to the const that holds them), and everything
   else with a reason it can't be edited.
5. **Edit** (`core/source.ts`, `core/session.ts`). The new value is spliced
   into the raw file at the node's position, so line endings and every other
   byte stay as they were. The edit is noted in a journal first
   (`core/pending-edit.ts`), then the app is synthesized again into a second
   scratch folder.
6. **Diff** (`core/diff.ts`). Every stack of the two assemblies is compared
   with `@aws-cdk/cloudformation-diff`, the library behind `cdk diff`. Whether
   a change replaces a resource comes from the CloudFormation resource spec
   bundled with it, never from a list in cdkLens. Nested templates are compared
   too, and their changes are listed under the stack that deploys them.
7. **Restore** (`core/pending-edit.ts`). A preview puts the file back
   byte-for-byte, and a synth failure always does. A file saved in the meantime
   keeps those changes: only the edited value is replaced, and when it can't be
   told apart the file is left alone and you are told. An edit left behind by a
   process that died is taken back on the next start, from a journal only you can
   write to. Recovery only writes existing source files inside the app's
   repository (the app folder without one). A file outside it that still holds
   the value is only named.

The save guard is the same diff, run after every save instead of after an
edit made in the inspector (`core/save-impact.ts` decides which line to blame).

The live view (`core/aws.ts`) compares the local template with the deployed
one (downloaded once per stack version, `core/template-cache.ts`), maps CloudFormation's failure events to construct paths, and from there
to source lines, using the same model. It only calls read APIs. A deployed
nested stack is a CloudFormation stack of its own; the physical id of the
parent's `AWS::CloudFormation::Stack` resource is its ARN. Resources and
templates of nested stacks are read through it (same template cache), so sync
and resource status cover them. Deploy failures are still read from the
deployable stack only.

Drift (`core/drift.ts`) is separate from sync: it is what CloudFormation finds
when it compares the deployed template with the live resources. The last known
status comes with the `DescribeStacks` listing the sweep already makes, nested
stacks included. A detection only runs when the user asks. It is started on the
stack and on each nested stack, which CloudFormation leaves out, then polled. It
keeps running across a new synth, since it is about what is deployed. What
CloudFormation couldn't compare is counted, never reported as in sync.

The dashboard (`vscode/dashboard.ts`) is one webview. Its page sends requests,
all answered by one table of handlers that check every field, since the page
shows text from AWS and from the app. The extension pushes a new state when
something moved. `core/dashboard.ts` builds what the pages show as plain data.
`core/app-check.ts` runs the sweep over every stack, a few at a time, with
`core/app-status.ts`: sync is the same template diff, health comes from the stack
status, alarm states and ECS task counts. The sweep only runs while the dashboard
is visible. Commands to copy are quoted in `core/shell.ts`, because names and
values in them come from the repository.

Environments (`core/environments.ts`) come from `cdklens.config.json`, else the
`cdkLens.environments` setting, else the ones detected from the app
(`core/infer-environments.ts`), else one default. The selected one sets synth's
env, args, `AWS_PROFILE` and region.

Detection needs no setup. `core/stage-selector.ts` finds how the app picks its
stage (a context key, else an environment variable; a key held in a constant is
followed; a context key wins when both are read, since an argument can't be
overridden by the shell). `infer-environments.ts` then finds the stage names, in
order: string lists with at least two stage words (arrays, tuples, `as const`,
union types, Python lists; one named like an environment or in the selector's
file wins), stage words the code compares against, stage keys of
`cdk.json` context, the values a failed synth lists, AWS profiles named like a
stage. When the app's own code gives nothing, the same runs again with the
files it imports from workspace packages (`core/app-imports.ts`: from the entry
file, real paths outside `node_modules`, capped), and last with the selector and
names a failed synth states.
Each detected environment sets only the selector. A profile named exactly
like the environment is `liveOnlyProfile`: it reads stacks without a pinned
account, is not passed to synth, and never overrides the per-account map.
`safeDefault` picks the first dev-like name and never a prod-like one. The CLI
uses the same functions; `--env <name>` picks the start. In VS Code, `vscode/environments.ts` owns the
choice (per app, in workspace state, with the names the user added and a
selector chosen after a failed synth) and the status bar item; the controller
resynthesizes and `LiveService` reconnects when it changes. The dashboard's switcher
makes the same choice.

`AwsLive` keeps credentials, clients and identity per profile. A stack whose
account has a profile (`core/profiles.ts`: the config's `"accounts"`, then
accounts one profile points to, then the environment's own) is read with it.
Methods that only take a region also take the stack's account.

## Layout

```
extension/src/
  core/                no VS Code here; the CLI and the tests use it directly
    synth.ts           run the app, fast path and CLI fallback
    warm-synth.ts      keep one process per app with dependencies loaded
    synth-worker.ts    that process: runs the app again for each synth
    warm-python.ts     the same for Python apps, driving synth-worker.py
    python.ts          Python app detection, virtualenvs, aws-cdk-lib version
    assembly.ts        read cdk.out into one model
    frames.ts          parse V8 and Python stack frames
    trace.ts           construct -> lines, line -> resources
    source.ts          read and edit the call at a frame (ts-morph)
    session.ts         one app: synth, edit, preview, undo
    pending-edit.ts    write an edit, take it back, recover after a crash
    diff.ts            whole-app template diffs
    save-impact.ts     which line caused which change after a save
    aws.ts             read-only view of what is deployed
    drift.ts           CloudFormation drift detection, run on request
    template-cache.ts  deployed templates, kept by stack version
    app-status.ts      sync and health per stack, metrics, deploy events
    environments.ts    named environments: file, setting, detected or default
    infer-environments.ts  stage names and environments detected from the app
    profiles.ts        AWS profiles on this machine, and the account -> profile map
    stage-selector.ts  guess how an app picks its stage (context key or variable)
    app-imports.ts     the workspace code an app imports from outside its folder
    app-check.ts       the sweep over every stack, and the last known answers
    app-map.ts         stacks per stage, service mix, dependencies
    dashboard.ts       what the dashboard pages show, as plain data
    change-groups.ts   the same change in many stacks, as one row
    shell.ts           commands to copy, safely quoted
  vscode/              the extension: explorer, CodeLens, inspector, dashboard, save guard
  cli.ts               the cdklens command
extension/media/       the webviews (plain JS, no framework), icons
examples/sample-app/   a small multi-stage app used by the tests and the demo
examples/sample-app-python/   the same idea in Python, for the Python tests
```

The webviews are plain JavaScript. `media/common.js` has a small `html`
tagged template that escapes everything interpolated into it, which keeps the
views readable as markup and safe from injection without a framework.

## Testing

`npm test` in `extension/` builds and runs the suite. Most tests run the real
engine against a copy of the sample app: synth, trace, preview, apply, undo,
replacements, CRLF files, and stale-edit protection. The AWS tests run only
when you point them at an account, since CI has none:

```sh
CDKLENS_AWS_PROFILE=dev CDKLENS_AWS_ASSEMBLY=path/to/cdk.out npm test
```

`npm run test:vscode` starts a real VS Code on a copy of the sample app, with
made-up AWS answers, and goes through activation, CodeLens, the inspector, the
dashboard, environments, the save guard and crash recovery. It downloads VS Code
unless `VSCODE_PATH` names an installed one.
