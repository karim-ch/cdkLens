"""Runs a CDK app again and again in one Python process, so aws-cdk-lib and the
jsii runtime load once instead of on every synth. Started by PythonWorker
(warm-python.ts) with the app's own interpreter. Jobs come in on stdin and
replies go out on stdout, one JSON object per line. Standard library only."""

import contextlib
import gc
import importlib
import io
import json
import linecache
import os
import runpy
import sys
import sysconfig
import traceback

# The real stdout carries the protocol. Whatever else writes to fd 1 goes to stderr.
protocol = os.fdopen(os.dup(1), "w", encoding="utf-8")
os.dup2(2, 1)

# Read by the jsii host when it starts, which happens once. They go in as App props instead.
CDK_RUN_SETTINGS = ("CDK_OUTDIR", "CDK_CONTEXT_JSON", "CONTEXT_OVERFLOW_LOCATION_ENV")

baseline_env = {key: value for key, value in os.environ.items() if key not in CDK_RUN_SETTINGS}
settings = {"outdir": None, "context": {}}
patched = False


def main():
    for line in sys.stdin:
        job = json.loads(line)
        ok, output = run(job)
        protocol.write(json.dumps({"id": job["id"], "ok": ok, "output": output}) + "\n")
        protocol.flush()


def run(job):
    output = io.StringIO()
    ok = True
    with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
        try:
            apply_env(job["env"])
            patch_app()
            forget_user_modules()
            execute(job["entry"])
        except SystemExit as exit:
            ok = exit.code in (None, 0)
        except BaseException as error:
            ok = False
            print_error(error, job["entry"])
    return ok, output.getvalue()


def apply_env(env):
    for key in list(os.environ):
        if key not in baseline_env:
            del os.environ[key]
    os.environ.update(baseline_env)
    os.environ.update({key: value for key, value in env.items() if key not in CDK_RUN_SETTINGS})
    settings["outdir"] = env.get("CDK_OUTDIR")
    settings["context"] = context_of(env)


def context_of(env):
    if env.get("CONTEXT_OVERFLOW_LOCATION_ENV"):
        with open(env["CONTEXT_OVERFLOW_LOCATION_ENV"], encoding="utf-8") as file:
            return json.load(file)
    return json.loads(env.get("CDK_CONTEXT_JSON") or "{}")


def patch_app():
    """Gives every App this run's output folder and context, which the jsii host can't read from the environment."""
    global patched
    if patched:
        return
    try:
        import aws_cdk
    except ImportError:
        return  # The app's own import fails with a better message.
    original = aws_cdk.App.__init__

    def init(self, *args, **kwargs):
        if settings["outdir"]:
            kwargs["outdir"] = settings["outdir"]
        kwargs["context"] = {**(kwargs.get("context") or {}), **settings["context"]}
        original(self, *args, **kwargs)

    aws_cdk.App.__init__ = init
    patched = True


def library_roots():
    paths = sysconfig.get_paths()
    roots = {paths[name] for name in ("stdlib", "platstdlib", "purelib", "platlib")}
    return tuple(os.path.normcase(os.path.abspath(root)) + os.sep for root in roots)


LIBRARY_ROOTS = library_roots()
WORKER = os.path.normcase(os.path.abspath(__file__))


def is_user_code(module):
    file = getattr(module, "__file__", None)
    if not file or not file.endswith(".py"):
        return False
    file = os.path.normcase(os.path.abspath(file))
    in_library = file.startswith(LIBRARY_ROOTS) or "site-packages" in file or "dist-packages" in file
    return not in_library and file != WORKER


def forget_user_modules():
    """Drops the app's own modules so the next import reads them fresh. Libraries stay loaded."""
    for name, module in list(sys.modules.items()):
        if name != "__main__" and is_user_code(module):
            del sys.modules[name]
    importlib.invalidate_caches()
    linecache.clearcache()
    gc.collect()


def execute(entry):
    folder = os.path.dirname(entry)
    if folder in sys.path:
        sys.path.remove(folder)
    sys.path.insert(0, folder)
    sys.argv = [entry]
    runpy.run_path(entry, run_name="__main__")


def print_error(error, entry):
    """The traceback from the app's entry file down, without this worker's own frames."""
    tb = error.__traceback__
    while tb and os.path.normcase(tb.tb_frame.f_code.co_filename) != os.path.normcase(entry):
        tb = tb.tb_next
    traceback.print_exception(type(error), error, tb or error.__traceback__)


if __name__ == "__main__":
    main()
