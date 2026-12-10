import platform

import numpy
from flask import Flask, jsonify, request

# A flat import: web/ is the zip root
from routes import greeting

app = Flask(__name__)


@app.route("/", defaults={"path": ""})
@app.route("/<path:path>")
def serve(path):
    return jsonify(
        app="site",
        runtime="python",
        greeting=greeting(),
        path=request.path,
        numpy=numpy.__version__,
        sum=int(numpy.arange(10).sum()),
        python=platform.python_version(),
    )
