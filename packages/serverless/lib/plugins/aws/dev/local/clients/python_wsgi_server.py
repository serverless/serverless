"""Serves a WSGI web app on the developer's machine for Serverless Framework Dev Mode.

Run from the web app's code root as `python -u python_wsgi_server.py <module>:<callable> <host>
<port>`. It imports the application as Lambda does (the code root first on sys.path) and serves it
with the standard library's wsgiref, one thread per request, until it is stopped. An import error
ends it with its traceback, as uvicorn ends for an ASGI app. Python 3.9 or later, standard library
only.
"""
import importlib
import os
import socketserver
import sys
from wsgiref.simple_server import WSGIServer, make_server


class ThreadingWSGIServer(socketserver.ThreadingMixIn, WSGIServer):
    daemon_threads = True
    allow_reuse_address = True


def code_root_first():
    """The code root first on sys.path, as Lambda puts the task root; never this script's folder."""
    here = os.path.dirname(os.path.abspath(__file__))
    sys.path[:] = [entry for entry in sys.path if os.path.abspath(entry or ".") != here]
    sys.path.insert(0, os.getcwd())


def main():
    target, host, port = sys.argv[1], sys.argv[2], int(sys.argv[3])
    code_root_first()
    module_name, _, name = target.partition(":")
    app = getattr(importlib.import_module(module_name), name)
    with make_server(host, port, app, server_class=ThreadingWSGIServer) as server:
        print("Serving %s (WSGI, wsgiref) on http://%s:%d" % (target, host, port), flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
