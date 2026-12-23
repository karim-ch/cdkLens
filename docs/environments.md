# Environments and AWS profiles

Nothing to set up. Open your app and, if it picks its stage from a context value (`-c env=prod`) or an environment variable, cdkLens finds the stages and shows a switcher: a status bar item, and buttons at the top of the dashboard. It starts on a dev-like environment (`dev`, `develop`, `sandbox`, `test`, `qa`…), never on a prod-like one, and asks nothing.

## How they are detected

From the code and the names of your AWS profiles:

1. **How the app picks its stage.** A context key read with `tryGetContext` / `try_get_context` (also through a constant: `const key = "env"; tryGetContext(key)`), else an environment variable read with `process.env`, `os.environ` or `os.getenv` and named like `STAGE`, `ENV` or `ENVIRONMENT`. When an app reads both (`tryGetContext(key) ?? process.env.X`), cdkLens uses the context key: it is passed as an argument, so nothing in your shell can override it.
2. **Which stages exist**, first match wins:
   - a list of strings with at least two stage words (`dev`, `develop`, `development`, `sandbox`, `test`, `qa`, `int`, `integration`, `staging`, `stage`, `stg`, `uat`, `ppd`, `preprod`, `demo`, `prod`, `prd`, `production`, `live`): an array, a tuple, an `as const` array, a TypeScript union type or a Python list. A list named like an environment, or next to the selector, wins over others.
   - stage words the code compares against (`env === "dev"`, `case "prod":`, `env == "uat"`)
   - stage-like keys of `context` in `cdk.json` (`context.environments.dev`, `context.dev`)
   - the values a failed synth lists ("possible values are dev, ppd, prod")
   - AWS profiles named like a stage
3. **The profile.** An environment gets the AWS profile with exactly its name, if there is one, to read stacks that don't pin an account. Stacks that pin `env.account` keep using the profile of their own account (see [One app, all stages at once](#one-app-all-stages-at-once)).

Each detected environment only sets the selector. Hover the status bar item to see what was detected.

## Add or override

- **Add one.** Click the status bar item, then **Add environment…** and type a name. It is kept for you, per app, and merged into the list.
- **An app cdkLens can't read.** When a synth fails for want of an environment and none was detected, the error offers **Choose environment…**. cdkLens reads the context key or variable name from the error, offers the names it finds in the error and the code, or lets you type one. The choice is remembered.
- **Your own list.** The `cdkLens.environments` setting replaces the detected list. Same shape as the file below.
- **A file for the team.** A `cdklens.config.json` next to `cdk.json` replaces both. It is optional: click the status bar item, then **Share with your team…**, and cdkLens writes it from the current list. Commit it.

```json
{
  "environments": {
    "dev":  { "profile": "dev",  "env": { "STAGE": "dev" } },
    "prod": { "profile": "prod", "args": ["-c", "stage=prod"], "region": "eu-west-1" }
  }
}
```

- `env` and `args` go to synth. `profile` and `region` are used to read AWS, and also passed to synth as `AWS_PROFILE`, `AWS_REGION` and `CDK_DEFAULT_REGION`, like `cdk synth --profile`. Values you set yourself in `env` are kept.
- Order of precedence: `cdklens.config.json`, then the `cdkLens.environments` setting, then detected environments, then one default.
- No selector in the app (every stage is synthesized at once)? There is one environment and no switcher. Nothing changes.
- `cdkLens: Select Environment` on an app with one environment still offers **Set up environments…**, which writes the file from your AWS profiles.

## One app, all stages at once

If your stacks pin their own account (`env: { account: "…" }`), you don't need to switch to read AWS. cdkLens reads each stack with the profile of its account. A profile counts when its config has `sso_account_id`, `aws_account_id` or a `role_arn`, and no other profile points to the same account. To choose yourself, map accounts in the config file:

```json
{
  "accounts": { "123456789012": "prod", "210987654321": "dev" }
}
```

A profile you name in the file always wins for its own account. A profile that was only matched by name (detected environments) never overrides the account mapping. A stack with no matching profile shows which account it targets and what to add.

## SSO

Profiles in `~/.aws/config` with `sso_account_id` work as they are. When a session has expired, the message names the profile: `aws sso login --profile prod`.

cdkLens reads profile names, account ids and regions from `~/.aws/config` and `~/.aws/credentials` (or `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE`). It never reads or stores keys or tokens.
