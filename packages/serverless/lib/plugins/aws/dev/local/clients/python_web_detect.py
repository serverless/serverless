"""Says what kind of web application a Python web app is, for Serverless Framework Dev Mode.

Run from the web app's code root (its module directory, else the service directory) as
`python python_web_detect.py <module>:<callable>`. It imports the module as Lambda does (the code
root first on sys.path) and prints one line last, on stdout: MARKER followed by JSON,
{"kind": "asgi" | "wsgi", "uvicorn": true | false} or {"error": "<traceback>", "uvicorn": ...}.
Whatever the module prints while it imports comes before that line. It exits 0 either way.

An app is ASGI when it, or its `__call__`, is a coroutine function, or requires three positional
arguments (scope, receive, send); else WSGI (environ, start_response). A class is ASGI when its
instances are awaitable or a coroutine function is its `__call__`, or it is made from the scope
alone. uvicorn says whether `python -m
uvicorn` can run here. Python 3.9 or later, standard library only.
"""
import importlib
import importlib.util
import inspect
import json
import os
import sys
import traceback

MARKER = "__SLS_PYTHON_WEB__ "


def positional_count(function, skip=0, required=False):
    """How many positional arguments `function` takes (after `skip`), or None when unknown.

    With `required`, arguments with a default don't count: `def app(environ, start_response,
    debug=False)` is called with two."""
    try:
        parameters = list(inspect.signature(function).parameters.values())[skip:]
    except (TypeError, ValueError):
        return None
    count = 0
    for parameter in parameters:
        if parameter.kind == parameter.VAR_POSITIONAL:
            return None
        if (
            parameter.kind in (parameter.POSITIONAL_ONLY, parameter.POSITIONAL_OR_KEYWORD)
            and not (required and parameter.default is not parameter.empty)
        ):
            count += 1
    return count


def kind_of(app):
    if inspect.isclass(app):
        if hasattr(app, "__await__") or inspect.iscoroutinefunction(
            getattr(app, "__call__", None)
        ):
            return "asgi"
        return "asgi" if positional_count(app.__init__, skip=1) == 1 else "wsgi"
    if inspect.iscoroutinefunction(app):
        return "asgi"
    call = app if inspect.isfunction(app) or inspect.ismethod(app) else getattr(app, "__call__", None)
    if call is not None and inspect.iscoroutinefunction(call):
        return "asgi"
    return "asgi" if positional_count(app, required=True) == 3 else "wsgi"


def detect(target):
    module_name, _, name = target.partition(":")
    module = importlib.import_module(module_name)
    app = getattr(module, name)
    if not callable(app):
        raise TypeError(
            "%s is not an application: it is %s, which can't be called"
            % (target, type(app).__name__)
        )
    return kind_of(app)


def import_traceback():
    """The traceback of the exception being handled, without this script's or importlib's frames."""
    error_type, error, trace = sys.exc_info()
    shown = traceback.TracebackException(error_type, error, trace)
    hidden = {os.path.abspath(__file__), os.path.abspath(importlib.__file__)}
    shown.stack = traceback.StackSummary.from_list(
        [
            frame
            for frame in shown.stack
            if os.path.abspath(frame.filename) not in hidden
            and not frame.filename.startswith("<frozen importlib")
        ]
    )
    return "".join(shown.format())


def code_root_first():
    """The code root first on sys.path, as Lambda puts the task root; never this script's folder."""
    here = os.path.dirname(os.path.abspath(__file__))
    sys.path[:] = [entry for entry in sys.path if os.path.abspath(entry or ".") != here]
    sys.path.insert(0, os.getcwd())


def main():
    target = sys.argv[1]
    code_root_first()
    try:
        uvicorn = importlib.util.find_spec("uvicorn") is not None
    except Exception:
        uvicorn = False
    try:
        result = {"kind": detect(target)}
    except BaseException:
        result = {"error": import_traceback()}
    result["uvicorn"] = uvicorn
    sys.stdout.write("\n" + MARKER + json.dumps(result) + "\n")
    sys.stdout.flush()
    # A thread the module started must not keep this process running.
    os._exit(0)


if __name__ == "__main__":
    main()
