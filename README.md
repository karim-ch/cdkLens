<p align="center">
  <img src="extension/media/icon.png" width="112" alt="" />
</p>

<h1 align="center">cdkLens</h1>

<p align="center">
  <b>Like Argo CD and OpenLens, but for AWS CDK. Inside VS Code.</b><br />
  See which stacks are in sync, healthy or broken, and what every line of code deploys. It only reads from AWS.
</p>

<p align="center">
  <img src="docs/images/tour.gif" alt="The dashboard with every stack, a stack whose last deploy failed, the stacks that differ from the code, and a preview of what an edit would replace" />
</p>

On Kubernetes, Argo CD shows what is out of sync and OpenLens shows what is unhealthy. cdkLens does both for the stacks of a CDK app. It also knows which line of code created each resource.

One value in a shared construct can update 25 services in 4 environments, or replace a production database. `cdk diff` shows that one stack at a time, after the edit. cdkLens shows **which line** created a resource and **how far an edit reaches** before you make it.

## Install

**VS Code.** Install [cdkLens from the Marketplace](https://marketplace.visualstudio.com/items?itemName=karim-ch.cdklens), or search for *cdkLens* in the Extensions view. Then open a folder with a `cdk.json`: cdkLens synthesizes the app when it opens and after each save.

**Command line.** Download `cdklens-<version>.tgz` from the [latest release](https://github.com/karim-ch/cdkLens/releases/latest). Then, in a folder with a `cdk.json`:

```sh
npm install -g ./cdklens-<version>.tgz
cdklens summary
```

It works on TypeScript and JavaScript apps with nothing to set up, and on [Python apps](docs/python.md) without editing.

## What it does

### See every stack at a glance

**cdkLens: Open Dashboard** shows the whole app in one tab: stacks per stage, services and dependencies. Connect an AWS profile and each stack also shows:

- **Sync:** whether the deployed template matches your code.
- **Health:** failed deploys, firing alarms, and ECS services short of tasks.
- **Drift:** whether CloudFormation last found resources changed outside it, for example in the console.

<img src="docs/images/dashboard.png" alt="The dashboard: the stacks of the app with their sync and health" />

**Out of sync** links each difference to its line of code, with the `cdk deploy` command to copy. You run it yourself.

<img src="docs/images/out-of-sync.png" alt="Out of sync: each change with its source line, and the deploy command to copy" />

**Sync and drift are different.** Sync compares your code with the deployed template. Drift compares that template with the live resources. After an edit in the console, a stack can be in sync and drifted. **Check drift** on a stack page runs CloudFormation drift detection, and shows each changed property, expected and actual, next to its line of code.

<img src="https://raw.githubusercontent.com/karim-ch/cdkLens/main/docs/images/drift.png" alt="A stack in sync with the code, but drifted: the memory and timeout of its function were changed outside CloudFormation" />

A stack page has the last failed deploy with its reason and source line, pending changes, alarms, metrics, logs, and a console link for every resource.

<img src="docs/images/stack.png" alt="A stack page: the last deploy failed, with the reason and the line that created the resource" />

<sub>The pictures show the sample app in this repository. It isn't deployed: the AWS data is made up.</sub>

When an app has dev, staging and prod, cdkLens finds them in the code and adds a switcher. See [Environments and AWS profiles](docs/environments.md).

### Trace every resource to its line

A count above each line says how many resources it creates, and in how many stacks. The explorer lists every stage, stack and construct of the app. Click a count or a construct to see the whole chain: the `new lambda.Function(...)` line, the stack that used the construct, the stage, and the app's entry point. Nested stacks are included.

<img src="docs/images/codelens.png" alt="The construct explorer, and resource counts above the lines of a shared construct" />

### Edit at the right layer

The inspector shows the values set at each layer, and how far an edit there reaches. A construct used in several places is marked **Shared code**.

- Strings, numbers, booleans and durations get a matching field.
- Enums such as `RemovalPolicy.RETAIN` become a dropdown, with the options TypeScript knows.
- `memorySize: SERVICE_MEMORY_MB` is followed to the constant, and the edit lands there.

<img src="docs/images/inspector.png" alt="The inspector next to the code, with a field for each value of the table and the number of stacks an edit reaches" />

### Preview the blast radius

**Preview** makes the edit, synthesizes the app again, compares every stack and puts the file back. You see which stacks and resources change, which ones CloudFormation would **replace**, and the exact source edit. **Apply** keeps it, **Undo** takes it back.

<img src="docs/images/demo.gif" alt="Clicking the count above a table in a shared construct, renaming its sort key, and seeing that 6 tables in 6 stacks would be replaced" />

Edits you type yourself are covered too. After each save, cdkLens warns when the change replaces or deletes resources and marks the line responsible.

### Check a change from a script or an agent

```sh
cdklens summary                                   # stacks, resources, trace coverage
cdklens reach lib/constructs/api-service.ts:46    # what this line creates, and where
cdklens trace /Prod/Payments/Api/Handler          # the chain of lines that built it
cdklens impact lib/constructs/api-service.ts:28 sortKey.name=id --fail-on-replace
```

`impact` is always a preview. `--fail-on-replace` exits with code 2 when the edit would replace a resource, `--json` prints machine-readable output, and `--env <name>` picks an environment.

## Safety

- **Doesn't deploy.** This version only synthesizes. It calls no AWS write API.
- **AWS is optional and read-only.** Nothing is read until you connect. It then calls `GetCallerIdentity`, `DescribeStacks`, `GetTemplate`, `ListStackResources`, `DescribeStackEvents`, `FilterLogEvents`, `DescribeAlarms`, `DescribeServices` and `GetMetricData`. **Check drift** adds `DetectStackDrift`, `DescribeStackDriftDetectionStatus` and `DescribeStackResourceDrifts`; it runs only when you press it and changes no resource. A read-only role is enough: the AWS managed `ReadOnlyAccess` policy covers all of them. With a narrower one, what can't be read is marked Unknown with the reason.
- **Puts your files back.** A preview always restores the file, also after a crash, and never over changes you saved meanwhile. An edit is refused when the source has changed since it was inspected.
- **Leaves `cdk.out` alone.** Its output goes to its own folder.
- **No telemetry.** See [SECURITY.md](SECURITY.md).

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `cdkLens.appPath` | auto-detect | Folder holding `cdk.json`, when the workspace has several. |
| `cdkLens.synth.command` | `npx cdk synth` | The synth command. cdkLens appends its own output folder. |
| `cdkLens.synth.args` | `[]` | Extra synth arguments, such as `["-c", "env=dev"]`. |
| `cdkLens.synth.env` | `{}` | Extra environment variables for synth. |
| `cdkLens.environments` | `{}` | Named environments, when the project has no `cdklens.config.json`. Replaces the detected ones. |
| `cdkLens.refreshOnSave` | `true` | Resynthesize after you save a source file. |
| `cdkLens.codeLens.enabled` | `true` | Show resource counts above construct lines. |
| `cdkLens.saveGuard` | `all` | Check every save: `all`, `replacements` only, or `off`. |
| `cdkLens.aws.profile` | default chain | AWS profile for the read-only live view. |
| `cdkLens.aws.region` | stack region | Region for stacks without an explicit `env`. |

## Compared to

| | Source line per resource | Reach of a line | Visual edit of CDK code | Whole-app diff with replacements | Deployed state linked to code |
| --- | :-: | :-: | :-: | :-: | :-: |
| **cdkLens** | yes | yes | yes | yes, on every save | yes |
| AWS Toolkit CDK Explorer | no | no | no | no | no |
| `cdk diff` | no | no | no | per stack, after you edit | per stack, no source lines |
| Infrastructure Composer | no | no | CloudFormation and SAM only | no | no |

## Limitations

- **Languages.** Java, C# and Go apps are not supported: their stack traces don't point at your source. Python apps can be traced, not edited.
- **Literal values only.** Computed values are shown with the reason they can't be edited. Often the layer above can be.
- **Every preview is a full synth.** Once warm, that is under a second for a small app and 5 to 6 seconds for one with 160 stacks and 3,200 resources, the largest it was tested on.
- **Drift.** CloudFormation doesn't support every resource type, and needs read access to each resource it compares. The stack page says how many were compared. A check can take a few minutes on a large stack.
- **Lookups.** Apps that use `fromLookup` need AWS credentials or a filled `cdk.context.json`, as for `cdk synth`.

## Contributing

Deploying from the dashboard, as Argo CD does, is not in this first version. It could come later, turned on by the user, if people want it. Ideas and pull requests are welcome.

[How cdkLens works](docs/architecture.md) is a short tour of the code, and [CONTRIBUTING.md](CONTRIBUTING.md) has the setup.

## License

[MIT](LICENSE). Both packages include the licences of the open source code they bundle, in `THIRD_PARTY_NOTICES.txt`.

The service icons are [AWS Architecture Icons](https://aws.amazon.com/architecture/icons/) and stay under AWS's terms. cdkLens is an independent project, not affiliated with or endorsed by Amazon Web Services, Argo CD or OpenLens.
