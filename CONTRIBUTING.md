# Contributing to cdkLens

Thanks for taking a look. Bug reports, ideas and pull requests are all welcome.

## Before you start

- **Small fixes** can go straight to a pull request.
- **Bigger changes** are worth an issue first, so we can agree on the approach before you spend time on it.
- **Questions** are fine as issues too.

## Setup

You need Node.js 18 or newer.

```sh
git clone https://github.com/karim-ch/cdkLens.git
cd cdkLens/examples/sample-app && npm install
cd ../../extension && npm install
npm test
```

To run the extension, open the repo in VS Code and press F5. A second VS Code window opens with cdkLens loaded on the sample app.

To test it in a real VS Code, which is downloaded unless `VSCODE_PATH` names an installed one:

```sh
cd extension
npm run test:vscode
```

After a change to what the README shows, take its pictures again (the demo needs ffmpeg):

```sh
VSCODE_PATH=<VS Code executable> npm run readme-images
```

The Python tests need Python 3.9 or newer. Without it they skip. To run the end-to-end test on the Python sample app, give it a virtualenv:

```sh
cd examples/sample-app-python
python -m venv .venv
.venv/bin/pip install -r requirements.txt   # Windows: .venv\Scripts\pip
cd ../../extension && npm test
```

[docs/architecture.md](docs/architecture.md) is a short tour of the code.

## Pull requests

- `npm test` and `npm run lint` pass. `npm run format` fixes most lint findings.
- New behavior comes with a test. Most tests run the real engine against a copy of the sample app.
- Code comments explain why, not what, in a line or two.
- One topic per pull request.

## Ground rules

cdkLens doesn't deploy and only calls read APIs on AWS. Changes that add an AWS write, or run `cdk deploy`, need an explicit opt-in from the user and a discussion first.
