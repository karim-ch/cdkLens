# Python apps

Python CDK apps trace, with the same engine. Editing is not there yet.

## What works

- Trace every resource to the Python line that created it, through your own constructs and stages (`summary`, `trace`, `reach file.py:line`, the dashboard, the sidebar, CodeLens).
- Stage and environment detection from `try_get_context`, `os.environ[...]`, `os.environ.get` and `os.getenv`.
- Warm synth: the app's interpreter stays up with aws-cdk-lib loaded, and your own modules are reloaded for each synth. Apps started with `python`, `python3`, `py`, a virtualenv's python, `uv run`, `poetry run` or `pipenv run` and a `.py` entry file qualify. Anything else synthesizes in a fresh process.

## What doesn't yet

- Editing values and previews. The inspector shows the line and says "Editing values in Python is not supported yet". `impact` doesn't apply.
- Frames have no column, so constructs made on the same line are told apart by their construct ID.

## Requirements

aws-cdk-lib 2.262.0 or newer with jsii 1.138.0 or newer. Older releases don't write Python frames into the creation stack, and cdkLens says so, with the version it found. cdkLens sets `JSII_HOST_STACK_TRACES=1` and puts the app's `.venv` or `venv` first on PATH, so activate nothing and install nothing extra.

## Timing

On the Python sample app (Windows, Python 3.12, aws-cdk-lib 2.273): about 6 to 7 seconds for a fresh synth, 5.5 seconds for the first warm synth (it loads aws-cdk-lib), then about 0.2 seconds for every one after. A first-ever import of aws-cdk-lib on a cold disk cache can take 20 to 30 seconds.
