import logging
import platform

import numpy
from fastapi import FastAPI

app = FastAPI()

# Lambda adds the requestId to `logging` records (not to print() lines), which
# is what `invoke --web-app --log` looks the request's lines up by.
log = logging.getLogger("api")
log.setLevel(logging.INFO)


@app.get("/{path:path}")
def serve(path: str):
    log.info("api served /%s", path)
    return {
        "app": "api",
        "path": f"/{path}",
        "numpy": numpy.__version__,
        # Runs numpy's compiled code, not only its import
        "sum": int(numpy.arange(10).sum()),
        "python": platform.python_version(),
        "machine": platform.machine(),
    }
