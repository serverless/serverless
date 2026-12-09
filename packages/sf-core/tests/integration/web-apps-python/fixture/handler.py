from importlib import metadata


def handler(event, context):
    # Reads the installed version without importing the package, so a wheel
    # built for another platform doesn't matter here.
    try:
        fastapi = metadata.version("fastapi")
    except metadata.PackageNotFoundError:
        fastapi = None
    return {"fastapi": fastapi}
