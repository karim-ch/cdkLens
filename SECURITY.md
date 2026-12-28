# Security

## Reporting a vulnerability

Please don't open a public issue. Use **Report a vulnerability** on the repository's Security tab, which reaches the maintainer privately.

Include what you found, how to reproduce it, and what an attacker could do with it. You'll get a reply within a week.

## What cdkLens does with your code and your AWS account

- **It runs your CDK app** to synthesize it, as `cdk synth` would. Only open apps you trust, as with any CDK tool.
- **It writes to your source only when you ask.** Previews put the file back byte for byte, also after a crash, on the next start. Applying an edit in VS Code writes the file, and undo restores it. Neither writes over changes saved in the meantime.
- **AWS access is read-only.** The calls are listed in the README. A read-only IAM role is enough. Drift detection starts only when you ask for it, and changes no resource.
- **Nothing leaves your machine** except the AWS calls you'd make yourself. There is no telemetry.

## Supported versions

Fixes go into the latest release.
