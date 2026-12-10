"""Serves a WSGI web app on the developer's machine for Serverless Framework Dev Mode.

Run from the web app's code root as `python -u python_wsgi_server.py <module>:<callable> <host>
<port>`. It imports the application as Lambda does (the code root first on sys.path) and serves it
with the standard library's wsgiref, one thread per request, until it is stopped. An import error
ends it with its traceback, as uvicorn ends for an ASGI app. Python 3.9 or later, standard library
only.
"""
import importlib
import io
import os
import socketserver
import sys
from wsgiref.simple_server import ServerHandler, WSGIRequestHandler, WSGIServer, make_server


class ThreadingWSGIServer(socketserver.ThreadingMixIn, WSGIServer):
    daemon_threads = True
    allow_reuse_address = True


def read_chunked(stream):
    """The body of a `Transfer-Encoding: chunked` request, with its trailers read and dropped."""
    body = bytearray()
    while True:
        line = stream.readline(65537)
        if not line:
            raise ValueError("chunked body ended early")
        size = int(line.split(b";", 1)[0].strip() or b"0", 16)
        if size == 0:
            while stream.readline(65537) not in (b"\r\n", b"\n", b""):
                pass
            return bytes(body)
        data = stream.read(size)
        if len(data) != size or stream.readline(65537) != b"\r\n":
            raise ValueError("bad chunk")
        body += data


class RequestHandler(WSGIRequestHandler):
    """wsgiref's handler, but it tells the app that requests run on threads (they do) and gives a
    chunked request body to the app with a Content-Length, as Lambda does."""

    def handle(self):
        self.raw_requestline = self.rfile.readline(65537)
        if len(self.raw_requestline) > 65536:
            self.requestline = ""
            self.request_version = ""
            self.command = ""
            self.send_error(414)
            return
        if not self.parse_request():
            return
        environ = self.get_environ()
        stdin = self.rfile
        if "chunked" in self.headers.get("Transfer-Encoding", "").lower():
            try:
                body = read_chunked(self.rfile)
            except ValueError:
                self.send_error(400, "Bad chunked request body")
                return
            stdin = io.BytesIO(body)
            environ["CONTENT_LENGTH"] = str(len(body))
            environ.pop("HTTP_TRANSFER_ENCODING", None)
        handler = ServerHandler(stdin, self.wfile, self.get_stderr(), environ, multithread=True)
        handler.request_handler = self
        handler.run(self.server.get_app())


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
    with make_server(
        host, port, app, server_class=ThreadingWSGIServer, handler_class=RequestHandler
    ) as server:
        print("Serving %s (WSGI, wsgiref) on http://%s:%d" % (target, host, port), flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
