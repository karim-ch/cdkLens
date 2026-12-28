# Changelog

## 0.12.0

- Drift, next to sync and health. Each stack shows whether CloudFormation last found changes made outside it, such as an edit in the console, and when. This takes no extra AWS call.
- **Check drift** on a stack page runs CloudFormation drift detection on the stack and its nested stacks, and shows each changed property, expected and actual, with the line that created the resource. It runs only when you press it, and changes no resource.
- The dashboard counts drifted stacks and can filter on them.

## 0.11.1

First public release.

- New icon, readable at small sizes on light and dark.
- Both packages carry the licences of the code they bundle, in `THIRD_PARTY_NOTICES.txt`.
- Shorter README. Environments and Python have their own pages.
- The buttons of a change stay together in a narrow inspector.

## 0.11.0

**Everything is in the editor now.** The browser page is gone, and all it showed is in VS Code.

- New dashboard (`cdkLens: Open Dashboard`): sync and health of every stack, what is out of sync, deploy events, and a page per stack with its last failed deploy, pending changes, alarms, ECS services, metrics, resources and logs. It replaces the app map and the browser lens.
- **Removed:** `cdklens ui` and `cdkLens: Open Lens in Browser`. The other CLI commands are unchanged.
- The inspector shows the same change in many stacks as one row.
- `cdk deploy` commands to copy are quoted, and left out when a name or value can't be passed safely.
- AWS console links from the inspector open the right page.
- Environments are detected in monorepos: cdkLens follows the app's imports into sibling workspace packages, and when the code shows nothing it takes the context key or variable and the names from a failed synth (the CLI then accepts `--env <name>`).
- A preview can't lose your source. Closing the window or pressing Ctrl+C mid-preview puts the file back at once, and an edit left by a process that was killed is taken back on the next start. The CLI notes edits in your state folder (`$XDG_STATE_HOME/cdklens`, else `~/.local/state/cdklens`, `%LOCALAPPDATA%\cdklens` on Windows).
- A file you save while a preview runs keeps your changes: only the previewed value is taken out. When that can't be done safely, the file is left alone and cdkLens names it. Undo follows the same rule.
- cdkLens refuses to edit a file that isn't UTF-8, which it would have altered.
- Deployed text outside ASCII, such as a dash or an accent in an alarm description, no longer shows as a change. CloudFormation returns it as "?".
- A change of deletion policy is named in the list of changes.
- cdkLens says it needs a trusted folder on disk, since it runs your CDK app.

## 0.10.0

- Environments work with no setup. cdkLens detects how the app picks its stage (a context key or an environment variable, also through a constant) and which stages it has (string lists, union types, comparisons, `cdk.json` context, the values a failed synth lists, AWS profiles named like a stage). No `cdklens.config.json` or setting needed.
- Precedence is now config file, then `cdkLens.environments`, then detected environments, then one default. Detected environments say so in the status bar tooltip and on the lens tabs.
- VS Code: an app with detected environments starts on the first dev-like one (never a prod-like one) without asking, and shows the status bar switcher. The picker adds **Add environment…** (kept per user and app) and **Share with your team…** (writes `cdklens.config.json` from the current list).
- VS Code: a synth that fails for want of an environment offers **Choose environment…**: it reads the context key or variable from the error, offers the names it finds, and remembers the choice.
- A profile with exactly the environment's name reads stacks that pin no account. It is not passed to synth and never overrides the per-account mapping.
- CLI: `--env <name>` for `ui`, `summary`, `trace`, `reach` and `impact` (an unknown name lists the valid ones). `--env KEY=VALUE` still sets a variable for synth. `ui` shows a tab per detected environment. `--profile` and `--region` now apply to every command's synth, not only `ui`.
- The stage selector follows a constant that holds the key, and tests and declaration files are no longer scanned.

## 0.9.0

- Nested stacks are supported. Their resources, at any depth, are in the summary, trace, reach, impact, explorer, app map and inspector, attached to the stack that deploys them.
- Preview and the save guard compare nested templates, so an edit inside a `NestedStack` shows its resource changes and replacements instead of "no change".
- Live view: nested stacks are read through the ARN of the parent's `AWS::CloudFormation::Stack` resource. Sync, resource status, alarms, ECS services, metrics and log groups cover nested resources. Stack deploy failures inside nested stacks are still not listed.

## 0.8.0

- Python CDK apps trace to the Python line that created each resource, with the same summary, trace, reach, lens and sidebar. Needs aws-cdk-lib 2.262.0 or newer with jsii 1.138.0 or newer; older versions get a message that names the version found.
- Python synth runs in a warm interpreter (about 0.2s per resynth on the sample app, down from about 6s) and falls back to a fresh process if it fails.
- Python values are read-only for now: the inspector and the lens show the line and say editing in Python is not supported yet.
- The stage selector scans `.py` files (`try_get_context`, `os.environ`, `os.getenv`), and CodeLens and save-to-refresh cover Python files.
- Java, C# and Go apps still get one clear message, now saying cdkLens works with TypeScript, JavaScript and Python.

## 0.7.1

- Apps whose stack class sits in the entry file (projen, small apps) keep the line that creates the stack in every trace. It was dropped when the top-level call was anonymous.
- Older aws-cdk-lib (before creation stacks moved to their own metadata entry) now traces: direct synth sets `CDK_DEBUG`, and the trace is read from the logical ID entry.
- A synth where nothing traces says which aws-cdk-lib version the app uses.
- A preview that changes nothing warns when the edited file has a compiled copy (a workspace package used from `dist`), since the app may not run the source.
- A synth that fails on AWS lookups without credentials says so, and "no AWS credentials found" replaces the SDK wording.
- CLI: shows how the app was synthesized, says which app it picked when several sit below the folder, explains a construct path rewritten by Git Bash, and `impact` prints the new source text.

## 0.7.0

- Environments in VS Code. A status bar switcher (`cdkLens: Select Environment`) appears when there are two or more. The sidebar and the browser lens follow the same choice. Switching resynthesizes and resets the live view.
- Environments can come from the new `cdkLens.environments` setting when the project has no `cdklens.config.json`.
- `cdkLens: Select Environment` also offers "Set up environments…": pick AWS profiles, and cdkLens writes `cdklens.config.json` with a guessed stage selector (a context key or an environment variable). A synth error that asks for an environment offers the same. The lens links to the README when there is only one environment.
- Stacks are read with the credentials of their own account. cdkLens maps accounts to profiles from `~/.aws/config` (`sso_account_id`, `aws_account_id`, `role_arn`) and from a new `"accounts"` section in `cdklens.config.json`. One app with Dev and Prod stages needs no switching.
- An environment's profile and region are passed to synth as `AWS_PROFILE`, `AWS_REGION` and `CDK_DEFAULT_REGION`, unless `env` sets them.
- Expired SSO sessions name the profile to sign in to. Stacks with no profile for their account say what to add.

## 0.6.0

- Warm synth now covers the app commands `cdk init` and projen write: `npx tsc && npx tsx …` (the type-check step is skipped when `tsconfig.json` has `noEmit`), and `ts-node` with `--prefer-ts-exts`, `-P` or `--transpile-only`. A fresh `cdk init` app went from about 7s to about 2s for the first synth, and well under a second after that.
- Python, Java, C# and Go apps get one clear sentence saying cdkLens is for TypeScript and JavaScript, instead of a raw synth error. VS Code shows it once, not on every save.
- An app with no resources yet says so, instead of "0 resources · 100% traced".

## 0.5.0

- Faster synths. Apps started with `tsx` or `node` now synthesize in a process that stays up, so aws-cdk-lib loads once instead of on every preview and save. On a 136-stack app, a resynth went from about 10.5s to about 5.5s. The output is byte-identical to a fresh process, and a fresh process is still used if the warm one fails.
- Deployed templates are downloaded once per stack version and kept between runs. A deploy, rollback or re-create of a stack fetches it again. During a deploy it is always fetched.

## 0.4.3

- After an applied edit is reverted or edited by hand, the inspector marks its result as no longer in the file instead of still showing it as applied.
- Undo only restores the file while it still holds exactly the applied edit. It used to write back the whole file, which could overwrite later work.

## 0.4.2

- Limited AWS permissions no longer blank a whole stack. Each read stands alone: sync stays correct when, say, ECS is refused, and health turns Unknown only when something it needed couldn't be read. A firing alarm still shows as Degraded.
- Every Unknown comes with the reason, such as "no permission for ecs:DescribeServices", on the card and on the stack page.
- A region that can't be listed marks only its own stacks, not the whole environment.
- Stack pages and the VS Code inspector show what they couldn't read instead of failing.
- Deploy events name the real reason a stack was skipped.

## 0.4.1

- The Drift page is now called Out of sync. It compares the deployed template with the code, which is not what CloudFormation calls drift.
- A new AWS sign-in is picked up without restarting the lens.
- An empty number field is refused instead of being written as 0. Enum values must be one of the real choices.
- Dependency updates for two security advisories.
- Contributing guide, security policy, and issue templates.

## 0.4.0

- The lens and the code side are one place now. Every change, resource and event in `cdklens ui` links to a code page with the construct's creation chain and its written values.
- Preview an edit from the browser: typed fields for strings, numbers, booleans, enums and durations, then a whole-app diff with each change linked to its line. The file is always restored.
- Identical changes across stacks, as from a shared construct, show as one row with the stacks listed.

## 0.3.0

- `cdklens ui`: a local web app over the whole CDK app, in the spirit of Argo CD and OpenLens. Also available in VS Code as *cdkLens: Open Lens in Browser*.
- Sync and health for every stack. Sync compares the deployed template with the code. Health comes from the stack status, CloudWatch alarms and ECS task counts.
- Drift page: every out-of-sync stack, each change linked to its source line, with the `cdk deploy` command that would sync it. cdkLens never runs it.
- Deploy events across the app, pinned to the line that created each resource.
- Stack pages with alarms, ECS services, CloudWatch metrics, resources, console links and logs.
- Environments: `cdklens.config.json` names environments with their own synth settings and AWS profile. Switch between them in one click.
- AWS calls back off on throttling, so whole-app sweeps hold up on large apps.

## 0.2.0

- Save guard: every save is compared with the previous synth. Replacements and deletions raise a warning, and the lines responsible are marked in the editor.
- Live in AWS, read-only and opt-in: deploy status, what a deploy would change, the last failure mapped to source, deployed resources with console links, and logs with live tail.
- The app map shows a deploy-status badge on every stack.
- Faster synth: the app runs directly with asset bundling off, and falls back to the CDK CLI when it has to.
- Several CDK apps in one workspace no longer block startup, and synth errors show the app's own message.
- Edits keep line endings and encodings byte-for-byte.

## 0.1.0

First public release.

- Construct explorer built from your app's own synth output, with stages, stacks and constructs.
- Every resource traced to the exact source line that created it, through shared constructs and helper layers.
- CodeLens above every line that creates resources, showing how many and in how many stacks.
- Inspector with typed controls for literals, enums, `Duration`s and values defined in another file.
- Preview and apply edits: resynthesize, diff every stack, flag replacements, restore or undo.
- App map: stacks per stage, service mix, dependencies.
- `cdklens` CLI with `summary`, `trace`, `reach` and `impact`, plus `--json` and `--fail-on-replace`.
