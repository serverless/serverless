<!--
title: Web Apps (AWS Lambda Web Functions)
description: 'Deploy Express, Next.js, FastAPI or Flask apps as AWS Lambda Web Functions with webApps: packaging, endpoints, domains, IAM, logs and errors.'
short_title: Web Apps
keywords:
  [
    'Serverless Framework',
    'AWS Lambda Web Functions',
    'webApps',
    'Express on Lambda',
    'Next.js on Lambda',
    'FastAPI on Lambda',
    'Flask on Lambda',
  ]
-->

<!-- DOCS-SITE-LINK:START automatically generated  -->

### [Read this on the main serverless docs site](https://www.serverless.com/framework/docs/providers/aws/guide/web-apps)

<!-- DOCS-SITE-LINK:END -->

# Web Apps (AWS Lambda Web Functions)

A web app is an HTTP server, written with Express, Fastify, Hono, Next.js or plain `node:http`, or a Python ASGI or WSGI application such as FastAPI, Flask or Django, that runs on [AWS Lambda Web Functions](https://docs.aws.amazon.com/lambda/latest/dg/web-functions.html). A Node.js web app starts a server and listens on a port, as on a laptop or in a container; for a [Python web app](#python-web-apps), Lambda runs the server and imports your application object. Neither has a handler to export or an adapter. Lambda gives each web app its own HTTPS endpoint, sends many concurrent requests to each execution environment, and scales the environments with traffic, down to zero.

You define web apps under the top-level `webApps` key in `serverless.yml`, next to `functions` and `sandboxes`. `serverless deploy` packages each one (bundling TypeScript with esbuild, installing Python dependencies), creates the web function and its endpoint, and prints the endpoint URL. A web app can also serve a custom domain through Amazon CloudFront, and several web apps can share one domain by path.

## Web apps or functions?

AWS Lambda runs Event Functions, which you define under `functions`, and Web Functions, which you define under `webApps`. They differ in what your code looks like and how it is billed:

|                          | Functions (`functions`)                                                         | Web apps (`webApps`)                                                                              |
| ------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Your code                | An exported handler, `(event, context)`                                         | An HTTP server that listens on a port                                                             |
| Triggers                 | HTTP (API Gateway, function URL, ALB) and every `events` source                 | HTTP requests to the web app's endpoint                                                           |
| Requests per environment | One at a time, or several on [Managed Instances](./managed-instances.md)        | Many at once: up to 128, 64 by default, adjusted by Lambda                                        |
| Size                     | 128 to 10,240 MB of memory (up to 32,768 on Managed Instances), x86_64 or arm64 | 2 GB of memory and 2 vCPUs, arm64                                                                 |
| Runtimes                 | Many                                                                            | Node.js 24 (`nodejs24.x`) and newer; Python 3.15 (`python3.15`), in preview                       |
| Billing                  | Requests, plus configured memory for each request's duration                    | Requests, plus the CPU time your code uses and the memory each environment consumes while it runs |
| Timeout                  | 6 seconds by default in the Framework, up to 900                                | 30 seconds by default, up to 900                                                                  |

Choose a web app for a standard Node.js web server or Python web application, or for requests that spend most of their time waiting on databases and APIs: one environment serves many of them at once, and you pay for the CPU time your code uses. Choose functions for event processing (queues, streams, schedules, S3 events), for runtimes other than Node.js and Python, and for very short requests at high volume or CPU-heavy work, which per-request pricing favors. For isolated containers per session with suspend and resume, see [Sandboxes](./sandboxes.md).

## Quick start

This quick start deploys a Node.js server; [Python web apps](#python-web-apps) has the same steps for a FastAPI app. Prerequisites: Serverless Framework v4, AWS credentials, and Node.js 24 or later to run the server locally.

1. Create `serverless.yml`:

   ```yaml
   # serverless.yml
   service: my-web-app

   provider:
     name: aws
     region: us-east-1

   webApps:
     api:
       entry: src/server.js
   ```

2. Create `src/server.js`. It listens on `process.env.PORT`, which the Framework sets to the address Lambda expects:

   ```javascript
   import express from 'express'

   const app = express()

   app.get('/', (req, res) => res.json({ message: 'Hello from a web app' }))
   app.get('/health', (req, res) => res.json({ ok: true }))

   app.listen(process.env.PORT ?? 3000)
   ```

3. Install Express with `npm install express`, and set `"type": "module"` in `package.json` for the `import` syntax.

4. Deploy:

   ```bash
   serverless deploy
   ```

   ```text
   Deploying "my-web-app" to stage "dev" (us-east-1)
   ✔ Service deployed to stack my-web-app-dev (52s)
   endpoint: https://abc123example.lambda-web.us-east-1.on.aws
   ```

5. Send a request with `curl`, or with the Framework, which prints the status line, headers and body:

   ```bash
   serverless invoke --web-app api --path /health
   ```

Deploying again without changes prints `No changes to deploy`. A code change creates a new revision behind the same URL. `serverless remove` deletes the web app, its endpoint, log groups and uploaded code.

## Writing the server

This section and [Packaging](#packaging) describe Node.js web apps. Lambda tells your server where to listen in `AWS_LAMBDA_HTTP_ENDPOINT`, as a `host:port` pair. The Framework adds a start file, `__sls_web_bootstrap.mjs`, at the root of each web app's package: it sets `PORT` and `HOSTNAME` from that address and starts your `entry` as the main script, so `process.argv[1]` is the entry and, for CommonJS, `require.main === module` is true. Servers that read `process.env.PORT` (Express, Fastify, Hono's Node server and most others) and Next.js standalone output, which reads `PORT` and `HOSTNAME`, run unchanged. A [prebuilt zip](#prebuilt-zip) gets no start file.

`PORT`, `HOSTNAME` and `AWS_LAMBDA_NODEJS_ENTRYPOINT` are the Framework's, so a web app's `environment` can't set them. Lambda runs the file `AWS_LAMBDA_NODEJS_ENTRYPOINT` names (`index.js` without it, see [Web Function deployment package](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-configuration-deployment-package.html)); the Framework sets it to the start file, or to `entry` for a prebuilt zip.

The platform behaviors to design for ([runtime guide](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-runtimes.html)):

- One process serves many requests at once. Keep per-request state in the request, not in module-level variables.
- The server must start listening within 10 seconds of starting ([environment lifecycle](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-env-lifecycle.html)). Do slow initialization lazily, or after `listen`.
- The endpoint speaks HTTP/1.1 and streams responses. Server-sent events work; WebSocket upgrades don't.
- Lambda adds no CORS headers. Handle CORS in your app, for example with the `cors` package for Express.
- The 2 GB of memory holds the Node.js heap, buffers and all concurrent requests. The default heap is 1,024 MB ([memory guidance](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-runtimes.html#web-functions-runtimes-memory)).

## Packaging

`entry` is the file that starts your server. The Framework packages each web app into its own zip, whatever `package.individually` says, with the same rules as functions.

### TypeScript and esbuild

A TypeScript `entry` (`.ts`, `.mts`, `.cts`, `.tsx`) is bundled with esbuild, like a TypeScript handler, with the service-level `build.esbuild` settings (`external`, `minify`, `format`, `sourcemap` and the others; see [Building](./building.md)). A JavaScript `entry` is bundled too when the web app sets `build: esbuild` or the service sets `build.esbuild`. `build: false` skips esbuild for one web app.

```yaml
webApps:
  api:
    entry: src/server.ts
```

With the default esbuild settings, the AWS SDK clients (`@aws-sdk/*`) a web app imports are bundled into it. The Lambda Web Functions runtimes don't include the AWS SDK, so a client that is not bundled is installed into the artifact's `node_modules` from `dependencies` in your `package.json`, like any other dependency. That is the case with `packages: external`, and when a `build.esbuild.external` entry such as `'@aws-sdk/*'` matches the client:

```yaml
build:
  esbuild:
    packages: external
```

To have a client bundled instead, remove or narrow the `external` entry so that it no longer matches the client. With `bundle: false`, dependencies are installed only when `packages: external` or an `external` list is set ([Dependencies without bundling](./building.md#dependencies-without-bundling)).

Functions and web apps of a service share one generated `package.json` and one `node_modules`, and the `build.esbuild` settings apply to the whole service. For functions, the Framework leaves the `@aws-sdk/*` packages out of `node_modules` by default, because the Node.js runtime of a function provides the SDK. In a service with a web app, that default applies as long as the build bundles every package under `dependencies` in your `package.json`, as the default settings do: no `@aws-sdk/*` package is installed, the web app artifact holds the bundle with the SDK clients the web app imports, and functions load the runtime's SDK.

The default does not apply when the build leaves a package from `dependencies` unbundled: with `packages: external`, with `bundle: false`, or when a `build.esbuild.external` entry matches a package that `dependencies` lists. That package can be any package, not only an SDK client, because an unbundled package can load an SDK client at runtime. The `@aws-sdk/*` packages that `dependencies` lists are then installed like any other dependency, and only your own `build.esbuild.exclude` entries leave packages out. The installed packages are in the function artifacts of the service too. Functions keep the SDK external in their own bundles, and a function loads the installed copy when one is present.

A `build.esbuild.exclude` entry decides what is installed into `node_modules`, not what esbuild bundles. `exclude: ['@aws-sdk/*']` removes the SDK clients from `node_modules`; to keep one, negate it after that entry (`'!@aws-sdk/client-dynamodb'`). A negation on its own matches every other package, so always write it after `'@aws-sdk/*'`.

Set `exclude: ['@aws-sdk/*']` when a web app leaves other packages unbundled and loads no SDK client from `node_modules`. Functions then load the runtime's SDK, which can be an earlier version than the one in your `package.json`. When a web app loads an SDK client from `node_modules`, leave that client installed: without it, every request gets HTTP `502` with `Runtime.ImportCodeError` ([Requests return `502` after a successful deploy](#requests-return-502-after-a-successful-deploy)).

### JavaScript without bundling

A JavaScript `entry` that isn't bundled is zipped with the service directory, as an unbundled function is: production dependencies from `node_modules` are included and devDependencies left out. Service-level `package.patterns` apply first, then the web app's own:

```yaml
webApps:
  api:
    entry: src/server.js
    package:
      patterns:
        - '!tests/**'
```

### Prebuilt output

A server another tool has built, such as Next.js standalone output, is selected with `package.patterns` and shipped as it is with `build: false`, which also keeps a service-level `build.esbuild` from bundling it again:

```yaml
webApps:
  site:
    entry: .next/standalone/server.js
    build: false
    package:
      patterns:
        - '!**'
        - '.next/standalone/**'
```

### Prebuilt zip

`package.artifact` deploys a zip you built, exactly as supplied. `entry` is the start file's path inside the zip, checked when you package:

```yaml
webApps:
  api:
    entry: dist/index.js
    package:
      artifact: build/api.zip
```

With no start file added, `PORT` and `HOSTNAME` aren't set; read the address from `AWS_LAMBDA_HTTP_ENDPOINT`:

```javascript
const [host, port] = (
  process.env.AWS_LAMBDA_HTTP_ENDPOINT ?? 'localhost:3000'
).split(':')
app.listen(Number(port), host)
```

`artifact` can also be an S3 URI such as `s3://my-bucket/builds/api.zip`. The Framework downloads it when you package, which needs `s3:GetObject` on the object, and then handles it like a local zip.

### Native modules

Web apps run on Linux on arm64 (Graviton). Node.js dependencies with native code, such as `sharp` or `bcrypt`, must be installed or built for `linux-arm64`: in an arm64 Linux container or CI runner, or with your package manager's platform options.

### Source maps

Web apps that esbuild builds get mapped stack traces when `build.esbuild.sourcemap` is unset or `true`, or is an object with `setNodeOptions: true`: the cases in which functions get `NODE_OPTIONS=--enable-source-maps`. The start file turns them on instead of `NODE_OPTIONS`, whose value would replace the runtime's default heap settings. They are off with `sourcemap: false`, a `sourcemap` object without `setNodeOptions: true`, an esbuild `configFile` that returns `sourcemap: false`, and web apps esbuild doesn't build.

## Next.js

Next.js runs as a web app from its [standalone output](https://nextjs.org/docs/app/api-reference/config/next-config-js/output), the self-contained server `next build` writes with `output: 'standalone'`. The start file sets the `PORT` and `HOSTNAME` that its `server.js` reads, so the build needs no Lambda-specific code. In `next.config.mjs`:

```javascript
import { fileURLToPath } from 'node:url'

const projectRoot = fileURLToPath(new URL('.', import.meta.url))

const nextConfig = {
  output: 'standalone',
  outputFileTracingRoot: projectRoot,
  turbopack: {
    root: projectRoot,
  },
}

export default nextConfig
```

`outputFileTracingRoot` and `turbopack.root` keep `server.js` at `.next/standalone/server.js` when a parent directory holds another lockfile. `next build` doesn't copy `.next/static/` and `public/` into the standalone directory, so the build script does, copying `public/` only when the app has one:

```json
{
  "scripts": {
    "build": "next build && cp -r .next/static .next/standalone/.next/ && if [ -d public ]; then cp -r public .next/standalone/; fi"
  }
}
```

The script uses `cp` and the `if` of a POSIX shell. npm runs scripts with `cmd.exe` on Windows, so there set npm's [`script-shell`](https://docs.npmjs.com/cli/v11/using-npm/config#script-shell) to a POSIX shell, such as the `bash.exe` of Git for Windows.

Deploy the standalone directory as [prebuilt output](#prebuilt-output) (`entry: .next/standalone/server.js`, `build: false`, the two patterns), then run `npm run build` and `serverless deploy`. The [Next.js example](https://github.com/serverless/examples/tree/v4/aws-node-nextjs-web-app) is a complete app.

## Python web apps

A Python web app is an ASGI or WSGI application, such as a FastAPI, Starlette, Flask or Django app, that runs on the Lambda Web Functions Python runtime. The `python3.15` runtime is in public preview: AWS doesn't recommend it for production workloads until it is generally available (see [Web Function runtimes](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-runtimes.html) for its current status). An `entry` with a `.py` file makes a web app a Python web app:

```yaml
# serverless.yml
service: my-web-app

provider:
  name: aws
  region: us-east-1

webApps:
  api:
    entry: src/main.py:app # the file, a colon, then the application object
```

`src/main.py` defines the application object and never starts a server:

```python
from fastapi import FastAPI

app = FastAPI()


@app.get("/health")
def health():
    return {"ok": True}
```

With `fastapi` in `requirements.txt` next to `serverless.yml`, `serverless deploy` installs it, deploys the web app on `python3.15` and prints its endpoint. No `custom.pythonRequirements` block is needed. The [FastAPI web app example](https://github.com/serverless/examples/tree/v4/aws-python-fastapi-web-app) is a complete app.

Lambda runs the HTTP server itself and imports your application object from the package; it detects whether the object is an ASGI or a WSGI application ([Building Lambda Web Functions with Python](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-python.html)). The Framework adds no start file to a Python web app and sets `AWS_LAMBDA_PYTHON_ENTRYPOINT` to the object's module path, `src.main:app` for `entry: src/main.py:app`. `PORT` and `HOSTNAME` aren't set on Lambda, and your code doesn't need them. The platform behaviors in [Writing the server](#writing-the-server) apply too: one process serves many concurrent requests, the endpoint speaks HTTP/1.1 without WebSocket upgrades, and Lambda adds no CORS headers.

### The Python `entry`

A Python web app's `entry` is `<path>.py:<name>`: the path of the application's file, a colon, and the name of the application object in it.

- The object's name is required: `entry: src/main.py` stops the deploy with `webApps.api.entry "src/main.py" needs the application object after a colon, for example "src/main.py:app".`
- Each directory, the file name without `.py` and the object's name must be Python identifiers (letters, digits and `_`, not starting with a digit), and the entry has exactly one colon. A leading `./` is dropped and `\` is read as `/`.
- The path is relative to the service directory, or to [`module`](#code-root-and-module) when it is set.

The service directory is the root of the package, and Lambda imports the entry's module from that root. A directory such as `src/` needs no `__init__.py`: it imports as a namespace package. Modules inside `src/` therefore import each other through the package (`from src import db`, or `from . import db`), not as top-level modules: an `import db` in `src/main.py` deploys, and every request then returns `502` (see [Python import errors](#requests-to-a-python-web-app-return-502)). To import the modules of a directory as top-level modules, make that directory the root with `module`.

### Code root and `module`

`module` names a directory that becomes the root of the web app's package, as `module` does for a [Python function](./python.md#install-requirements-per-function). The entry is then relative to that directory, and its dependencies come from the directory's own `requirements.txt`, `pyproject.toml`, `Pipfile` or `uv.lock`:

```yaml
webApps:
  site:
    entry: app.py:app # web/app.py
    module: web # web/ is the package root; web/requirements.txt holds the dependencies
```

With `module: web`, `web/app.py` can `import routes` for `web/routes.py`, and files outside `web/` aren't packaged. `package.patterns` still match paths from the service directory (`'!web/tests/**'`). `module` is a path inside the service directory, and only Python web apps take it: on a Node.js web app it stops the deploy with `webApps.<name>.module applies only to Python web apps (an entry ending in .py).`

### Python runtime

A Python web app runs on `webApps.<name>.runtime`, else on `provider.runtime` when that is `python3.15` or newer, else on `python3.15`. A Node.js `provider.runtime` doesn't change it, and a Python `provider.runtime` doesn't change a Node.js web app, so one service can hold both. A runtime of the other language stops the deploy:

```text
webApps.api.runtime "nodejs24.x" doesn't match entry "src/main.py:app": a .py entry runs on python3.15 or newer.
```

### Python dependencies

On `serverless package` and `serverless deploy`, the Framework installs a Python web app's dependencies into its package, with no `custom.pythonRequirements` block. It reads them from the code root (the service directory, or `module`) with the same precedence as for functions: a Poetry `pyproject.toml`, a `Pipfile`, a `uv.lock`, then `requirements.txt` ([Choose a dependency source](./python.md#choose-a-dependency-source)). The packages land at the root of the web app's zip, next to your code, before the zip is hashed for the deploy.

Web apps run on Linux on arm64, so the Framework downloads wheels for Linux arm64 and the web app's Python version, whatever machine you deploy from:

- pip runs with `--platform manylinux2014_aarch64 --platform manylinux_2_28_aarch64`, `--python-version` of the web app's runtime and `--only-binary=:all:`. Both manylinux tags are needed: newer releases of packages such as numpy publish only `manylinux_2_28` wheels.
- pip only downloads, so any local Python 3 with pip runs it: `custom.pythonRequirements.pythonBin` when set, else the first that runs of the active virtual environment, a `.venv` in the code root, a `.venv` in the service directory, `python3` and `python` (on Windows `python`, then `python3`, then the interpreters pyenv-win selects, then the one `py -3` starts). The runtime's Python version doesn't need to be installed: pip judges environment markers (such as `python_version` or `sys_platform`) for Lambda, Linux arm64 and the runtime's Python, not for your machine.
- With `installer: uv`, uv installs the same target with `--python-platform aarch64-manylinux_2_28` and `--python-version`.
- The install is cached per runtime, architecture and requirements, apart from the functions' installs: a `python3.12` function and a `python3.15` web app with the same `requirements.txt` get separate installs.

The install logs these lines only with `--verbose`:

```text
Installing Python requirements for web app "api" (Linux arm64, python3.15)
Downloading wheels for Linux arm64 and Python 3.15
Injecting Python packages into web app "api"
```

A package that publishes no Linux arm64 wheel for the runtime's Python version, only a source distribution, stops packaging with `WEB_APPS_PYTHON_WHEEL_MISSING` (see [Python packaging errors](#python-packaging-errors)). Use a version that publishes one, [build in Docker](#build-python-dependencies-in-docker), or bring your own dependencies with [`build: false`](#prebuilt-python-code).

To configure the install, use `custom.pythonRequirements` ([Python Requirements Packaging](./python.md)). For web apps, `fileName`, `installer`, `usePoetry`, `usePipenv`, `useUv` and their group options, `pythonBin`, `pipCmdExtraArgs` (after the Framework's own arguments), `slim`, `strip`, `slimPatterns`, `vendor`, `noDeploy`, the cache options and the Docker options apply. `layer` and `zip` don't: a web app takes no layers, so its dependencies always go in its own zip. `custom.pythonRequirements: false` or `enabled: false` turns the install off for web apps too. Python functions and agents keep their own rule: their dependencies are installed only when the block exists, even as `{}`.

The community `serverless-python-requirements` plugin doesn't package web apps. With the plugin in `plugins` and a Python web app in the service, the deploy stops with `WEB_APPS_PYTHON_COMMUNITY_PLUGIN`; remove the plugin, since the built-in packaging reads the same settings.

### Build Python dependencies in Docker

To build packages that publish no Linux arm64 wheel from source, set `dockerizePip`:

```yaml
custom:
  pythonRequirements:
    dockerizePip: true
```

The install then runs in `public.ecr.aws/sam/build-python3.15:latest-arm64` (the web app's runtime) with `docker run --platform linux/arm64`, with the image's own `python` and without `--only-binary`, so pip builds a package from source when the image has the tools it needs. A `dockerImage` or `dockerFile` of your own runs the same way: `docker build --platform linux/arm64` builds the Dockerfile, `docker run --platform linux/arm64` runs the image, and pip runs on `pythonBin` when you set it (else `python`), without `--only-binary`. The image must have a Linux arm64 variant, such as an arm64 or multi-arch image; an image or base image built only for x86_64 stops packaging with `WEB_APPS_PYTHON_DOCKER_IMAGE_NOT_ARM64`. Its Python must also be the web app's runtime version (Python 3.15 for `python3.15`): before pip runs, the same container checks it, and another version stops packaging with `WEB_APPS_PYTHON_DOCKER_PYTHON_MISMATCH`. On an x86_64 machine, Docker needs arm64 emulation: Docker Desktop includes it, and on Linux you install QEMU's binfmt handlers. Without it, packaging stops with `WEB_APPS_PYTHON_DOCKER_ARM64` (see [Python packaging errors](#python-packaging-errors)). `dockerImage`, `dockerFile` and `pythonBin` apply to the whole service, and Python functions install in the same image, without `--platform`. An image used by functions, web apps or agents together must therefore be multi-arch and have a Python that matches every runtime that installs in it; otherwise leave these settings unset, so each install uses the default image for its runtime.

### What a Python web app's package holds

A Python web app is zipped from its code root with the service-level and the web app's `package.patterns`, and without a start file. The Framework leaves out `__pycache__/`, `*.pyc`, `*.pyo`, `.pytest_cache/`, `*.egg-info/`, `venv/`, `.venv/` and `node_modules/`, at any depth; a `package.patterns` entry such as `'node_modules/my-assets/**'` brings files back. The `.py` file `entry` names must be in the package:

```text
webApps.api.entry "src/main.py:app" names src/main.py, which is not among the files packaged for this web app. Check the path and package.patterns.
```

With `module`, the message names the file with the module's path and says `Check the path, module and package.patterns.`

### Prebuilt Python code

`build: false` deploys the code root as it is, for a web app whose dependencies are already in place, for example installed into the code root by your own build. The Framework installs nothing, still zips the files with the rules in [What a Python web app's package holds](#what-a-python-web-apps-package-holds), and keeps `module` as the root. A `build` string stops the deploy: `webApps.api.build "esbuild" bundles JavaScript; a Python web app takes build: false (dependencies already in place) or no build.`

```yaml
webApps:
  api:
    entry: src/main.py:app
    build: false
    dev:
      command: uvicorn src.main:app --port $PORT
```

The dependencies must be Linux arm64 builds for the web app's Python version, at the root of the package. [`serverless dev`](#local-development) doesn't start a `build: false` web app from its `entry`, so give it a `dev.command`.

`package.artifact` deploys a zip you built, as for a Node.js web app ([Prebuilt zip](#prebuilt-zip)). `entry` is then the application file's path inside the zip, followed by the object's name, and the zip holds the dependencies at its root; the Framework installs nothing.

```text
webApps.api.entry "src/main.py:app" names src/main.py, which is not in build/api.zip. Set entry to the path of your application's .py file inside the zip, followed by a colon and the application object, for example "src/main.py:app".
```

### Python environment variables

The Framework sets `AWS_LAMBDA_PYTHON_ENTRYPOINT` on a Python web app from `entry`, so its `environment` can't set it: `webApps.api.environment can't set AWS_LAMBDA_PYTHON_ENTRYPOINT: the Framework sets it from entry.` When `provider.environment` sets it, the web app gets the Framework's value. `PORT`, `HOSTNAME` and `AWS_LAMBDA_NODEJS_ENTRYPOINT` are reserved for Node.js web apps only.

## Endpoint and access

Every web app has one HTTPS endpoint, whose URL `serverless deploy` and `serverless info` print. It is public by default, like a function URL with `url: true`: your app decides who may do what. To require AWS credentials, set `url.authorizer: aws_iam`; callers then sign each request with Signature Version 4 for the `lambda` service, including the `X-Amz-Content-SHA256` header, and need `lambda:InvokeWebFunctionEndpoint` on the web app ([signing requests](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-endpoint-access-control.html#web-functions-endpoint-access-control-signing)). `serverless invoke --web-app` signs for you.

```yaml
webApps:
  admin:
    entry: src/admin.ts
    url:
      authorizer: aws_iam
      maxEnvironments: 50
      rateLimit: 2000
```

`url.maxEnvironments` caps the execution environments and `url.rateLimit` the requests per second; requests above them get HTTP 429. Without `maxEnvironments`, an endpoint scales up to the account's vCPU quota for Web Functions, 2,000 vCPUs per Region by default, shared by all endpoints, at 2 vCPUs per environment ([scaling settings](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-scaling.html#web-functions-scaling-settings)). Behind a [custom domain](#custom-domains), the endpoint accepts only signed requests.

## Custom domains

A web app serves your own hostname through an entry with `webApp` in `provider.domain` or `provider.domains`, the keys that configure [custom domains](./domains.md) for API Gateway:

```yaml
provider:
  name: aws
  domains:
    - name: shop.example.com
      webApp: web # every path no other entry matches
    - name: shop.example.com
      basePath: api # /api and /api/*
      webApp: api

webApps:
  web:
    entry: .next/standalone/server.js
    build: false
    package:
      patterns: ['!**', '.next/standalone/**']
  api:
    entry: src/server.ts
```

For each hostname, the Framework creates an Amazon CloudFront distribution in front of the web apps, and uses an ACM certificate from us-east-1 (CloudFront's certificate Region, whatever Region the service deploys to): an existing one that covers the hostname, such as `*.example.com`, or, when the hostname's zone is in Route 53, one it requests and validates through DNS. It then points A and AAAA alias records in that zone at the distribution. Hostnames are case-insensitive, and the Framework uses the lowercase form.

The first deploy with a new hostname takes several minutes, mostly waiting for the certificate and the distribution. `serverless remove` deletes the distribution and the alias records; the certificate and its validation record stay, as for API Gateway domains, for a later deploy to reuse. Each web app on a domain adds a CloudFront origin access control, of which an account has 100 by default ([CloudFront quotas](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html#limits-web-distributions)).

### Routing by `basePath`

Entries for one hostname route by path to web apps of the same service:

- The entry without `basePath` receives every path no other entry matches; each hostname needs exactly one.
- `basePath: api` receives `/api` and every path under `/api/`. The longest matching `basePath` wins: with `api` and `api/v2`, `/api/v2/orders` reaches the `api/v2` web app.
- The path reaches the web app unchanged, so a request for `/api/users` arrives as `/api/users` and the app defines its routes under `/api`. API Gateway entries strip the base path instead.
- A hostname serves either web apps or API Gateway APIs. A hostname that already exists as an API Gateway custom domain in the account stops the deploy before anything changes.

### What the web app sees behind CloudFront

- Every request reaches the web app: responses aren't cached, all methods are allowed, and headers (other than `Host`), cookies and query strings are forwarded, `Authorization` included. HTTP redirects to HTTPS.
- `Host` is the web app's endpoint domain. The public hostname arrives in `X-Forwarded-Host`, which viewers can't override; build absolute URLs and redirects from it, with a configured base URL for requests that reach the endpoint directly, such as `serverless invoke --web-app`.
- CloudFront signs the requests it forwards, and unsigned requests to the endpoint get HTTP 403. IAM identities in your account allowed to invoke the web app can still call the endpoint directly.
- A web app behind a domain can't set `url.authorizer`; authenticate users in your app.

### Response time limit behind CloudFront

CloudFront waits a limited time for a response to start, and between parts of a streamed response ([response timeout](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/DownloadDistValuesOrigin.html#DownloadDistValuesOriginResponseTimeout)). The Framework sets that wait to the web app's `timeout` plus 5 seconds, so the web app's own timeout answers first, up to CloudFront's maximum of 120 seconds:

- When CloudFront stops waiting, it returns its own `504`, without the `lambda-web-*` headers of a web app's own timeout.
- For `GET` and `HEAD`, CloudFront tries up to 3 times before that `504` ([connection attempts](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/DownloadDistValuesOrigin.html#origin-connection-attempts)); each attempt runs to completion and is billed. Other methods aren't retried.
- A web app with a `timeout` above 115 seconds behind a domain gets a warning at `serverless package` and `serverless deploy`: longer requests work only on its own endpoint.

### Certificate and DNS settings

Set `certificateArn`, `certificateName`, `createRoute53Record`, `createRoute53IPv6Record`, `hostedZoneId`, `hostedZonePrivate`, `splitHorizonDns`, `route53Profile`, `route53Region` and `route53Params` on the hostname's entry without `basePath`; they apply to the whole hostname, and a different value on an entry with `basePath` stops the deploy. Entries with `webApp` take those keys plus `name`, `basePath`, `webApp` and `enabled`; API Gateway keys such as `apiType`, `endpointType`, `securityPolicy` and `autoDomain` aren't accepted on them.

For DNS outside Route 53, set `createRoute53Record: false` and create or import an ACM certificate in us-east-1 that covers the hostname; the deploy finds it by hostname, or takes it from `certificateArn`:

```yaml
provider:
  domains:
    - name: shop.example.com
      webApp: web
      createRoute53Record: false
      certificateArn: arn:aws:acm:us-east-1:123456789012:certificate/12345678-1234-1234-1234-123456789012
```

After the deploy, create a CNAME record for the hostname that points to the distribution's domain name. `serverless info --verbose` prints it as the output `<Hostname>CloudFrontDistributionDomainName`, where `<Hostname>` is the lowercase hostname with `.` written as `Dot` and `-` as `Dash`, starting with a capital: `shop.example.com` gives `ShopDotexampleDotcomCloudFrontDistributionDomainName`. In a Route 53 zone, `createRoute53Record: false` only skips the alias records.

## Provider settings web apps inherit

Web apps take these `provider` settings as functions do, and a value on the web app wins:

- `environment`, `tags` (and `stackTags`), `iam`, `vpc`, `kmsKeyArn`, `logRetentionInDays` and `logDataProtectionPolicy`.
- `logs.lambda.applicationLogLevel` and `systemLogLevel`, whatever `logs.lambda.logFormat` says, because web apps always log JSON.
- `timeout`, when you set it. A service with `provider.timeout: 6` gives its web apps 6 seconds too, so set `timeout` on a web app that needs longer; a `provider.timeout` outside 3 to 900 stops the deploy unless the web app sets its own.
- `runtime`, when it is a runtime of the web app's language: `nodejs24.x` or newer for a Node.js web app, `python3.15` or newer for a [Python web app](#python-runtime). Any other `provider.runtime` stays with the functions, and the web app runs on `nodejs24.x` or `python3.15`. A `provider.runtime` newer than Lambda Web Functions run needs `runtime` on the web app.

Web apps don't take `memorySize` or `architecture`, nor the function-only `provider.logs.lambda.logFormat`, `logGroup` and `logGroupClass`, `provider.tracing.lambda`, `provider.layers`, `provider.runtimeManagement`, `provider.versionFunctions`, or the alarms and dashboards from [`custom.alerts`](./alerts.md).

### VPC

A web app reaches resources in your VPC through a network connector the Framework creates; requests still arrive through the endpoint.

```yaml
webApps:
  api:
    entry: src/server.ts
    vpc:
      subnetIds:
        - subnet-0a1b2c3d4e5f60718
        - subnet-0f1e2d3c4b5a69788
      securityGroupIds:
        - sg-0123456789abcdef0
```

- Web apps without their own `vpc` use `provider.vpc` and share one connector, dual-stack with `provider.vpc.ipv6AllowedForDualStack: true`. A web app with its own `vpc` gets its own connector. A web app can't opt out of an inherited `provider.vpc` except by setting its own.
- Creating a connector takes about 4 minutes, once. Right after that deploy, connections into the VPC can time out for up to about a minute.
- Use subnets in at least two Availability Zones, with a route to a NAT gateway for the internet and for AWS services you don't reach through VPC endpoints ([VPC networking](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-networking.html#web-functions-networking-vpc)), or public subnets with [Elastic IPs](#elastic-ips).

### Environment variables

A web app's environment is `provider.environment` merged with its own `environment`; values are strings or CloudFormation references (`!Ref`, `!GetAtt`, `!ImportValue`, `!Sub`). Names Lambda sets, such as `AWS_REGION` and `AWS_LAMBDA_HTTP_ENDPOINT`, can't be set, nor can the Framework's `PORT`, `HOSTNAME` and `AWS_LAMBDA_NODEJS_ENTRYPOINT` on a Node.js web app, or `AWS_LAMBDA_PYTHON_ENTRYPOINT` on a [Python web app](#python-environment-variables). When `provider.environment` sets one of them, the web app gets the Framework's value, except `PORT` and `HOSTNAME` in a [prebuilt zip](#prebuilt-zip). Each value can be up to 4,096 characters and all together up to 32 KB; the Framework checks literal values when you package.

### IAM

Web apps use the service's execution role, so `provider.iam.role.statements` grant permissions to functions and web apps alike, and the role can write to the web apps' log groups. With `provider.iam.role.mode: perFunction`, each web app gets a role of its own, as each function does.

A web app that needs permissions the rest of the service doesn't sets `iam.role`, as a function does ([Per-Function IAM Roles](./iam.md#per-function-iam-roles)):

```yaml
webApps:
  uploads:
    entry: src/uploads.ts
    iam:
      role:
        statements:
          - Effect: Allow
            Action: [s3:PutObject]
            Resource: arn:aws:s3:::uploads-${sls:stage}/*
```

- With `iam.role.statements` or `managedPolicies`, the web app gets a role named `<service>-<stage>-<name>-<region>-lambdaRole` (or `iam.role.name`), with write access to its log groups, decrypt access to its `kmsKeyArn`, and what you list. `iam.role` also takes `path`, `permissionsBoundary` and `tags`.
- `provider.iam.role.statements` are added with `iam.inheritStatements: true`, and in `perFunction` mode unless `iam.inheritStatements: false`.
- `role` uses an existing role: an ARN, a role name or a CloudFormation reference. It must trust `lambda.amazonaws.com` and allow writing to the web app's two log groups ([execution role](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-permissions.html#web-functions-permissions-execution-role-create)). `role` can't be combined with `iam.role.statements` or `managedPolicies`, and when `provider.iam.role` names an existing role, a web app's `iam` doesn't apply.
- The function-level keys `iamRoleStatements`, `iamRoleStatementsInherit`, `iamRoleStatementsName` and `iamPermissionsBoundary` aren't accepted on web apps; the error names the `iam` key to use. With the `serverless-iam-roles-per-function` plugin loaded, a web app's `iam` stops the command with `webApps.<name>.iam is not applied while the serverless-iam-roles-per-function plugin is loaded`; remove the plugin, since the Framework gives functions and web apps roles of their own without it.

## Elastic IPs

A web app with Elastic IPs sends its outbound internet traffic from public IPv4 addresses that belong to your account, so APIs, databases and partners that allow only listed IP addresses accept its requests, without a NAT gateway. Set `elasticIp: true` in the web app's own `vpc`, with public subnets:

```yaml
webApps:
  api:
    entry: src/server.ts
    vpc:
      subnetIds:
        - subnet-0a1b2c3d4e5f60718 # public subnets: a route to an internet gateway
        - subnet-0f1e2d3c4b5a69788
      securityGroupIds:
        - sg-0123456789abcdef0
      elasticIp: true
```

Lambda gives each network interface of the web app's network connector a service-managed Elastic IP address, and traffic to the internet leaves from those addresses. Traffic to resources in the VPC still uses the interfaces' private addresses. The deploy output lists the addresses under `outbound ips`:

```text
outbound ips:
  api: 198.51.100.24, 203.0.113.75
```

`serverless info` prints the same section, and `serverless info --json` gives it as `info.outboundIps`, one entry per web app or sandbox with Elastic IPs: `{ "name": "api", "type": "webApp", "addresses": ["198.51.100.24", "203.0.113.75"] }`. Allow every listed address; Lambda decides how many network interfaces a connector has. In the AWS console, the addresses are on the EC2 **Elastic IPs** page, tagged with `aws:lambda:networkConnectorId`.

### Requirements for Elastic IPs

- **The web app's own `vpc`.** `elasticIp` goes in `webApps.<name>.vpc`, next to that web app's `subnetIds` and `securityGroupIds`; each web app with Elastic IPs gets a network connector and addresses of its own. `provider.vpc` and a function's `vpc` don't take `elasticIp`.
- **Public subnets.** The VPC needs an attached internet gateway, and each subnet a route (`0.0.0.0/0`) to it. Before it updates the stack, `serverless deploy` checks that the VPC of the listed subnets has an internet gateway, and stops if it doesn't. It doesn't check routes: a subnet without a route to the gateway gets an address, and connections from it time out. When `resources` in the same service creates the VPC and its gateway, the deploy skips that check, and the connector must wait for the gateway: add `DependsOn` with the gateway route's logical ID under `resources.extensions.<Name>WebFunctionNetworkConnector` (`ApiWebFunctionNetworkConnector` for a web app named `api`; see [Override AWS CloudFormation resource](./resources.md#override-aws-cloudformation-resource)). The [Elastic IPs example](https://github.com/serverless/examples/tree/v4/aws-node-web-app-elastic-ip) does this.
- **VPC Block Public Access.** If it is on in the Region, the subnets need a bidirectional exclusion; without one, the deploy succeeds and outbound connections time out ([VPC Block Public Access](https://docs.aws.amazon.com/vpc/latest/userguide/security-vpc-bpa.html)).
- **IPv6.** Elastic IPs are IPv4. With `ipv6AllowedForDualStack: true`, IPv6 traffic leaves through the subnets' IPv6 routes, such as an egress-only internet gateway.

Functions can't use public subnets for internet access, because their network interfaces get only private addresses. A service with both keeps `provider.vpc` on private subnets with a NAT gateway for its functions, and gives the web app its own `vpc` on public subnets:

```yaml
provider:
  name: aws
  vpc: # functions: private subnets with a NAT gateway
    subnetIds:
      - subnet-0aaaaaaaaaaaaaaa1
      - subnet-0aaaaaaaaaaaaaaa2
    securityGroupIds:
      - sg-0123456789abcdef0

webApps:
  api:
    entry: src/server.ts
    vpc: # the web app: public subnets with Elastic IPs
      subnetIds:
        - subnet-0bbbbbbbbbbbbbbb1
        - subnet-0bbbbbbbbbbbbbbb2
      securityGroupIds:
        - sg-0123456789abcdef0
      elasticIp: true
```

### When the addresses change

An address stays the same for the life of its network interface. A deploy that changes the web app's `vpc` (subnets, security groups, `ipv6AllowedForDualStack` or `elasticIp`) publishes a new version of its network connector, and the web app moves to it as soon as its new revision is ready. The new version gets new interfaces and new addresses, except where a version that still exists has the same subnets and security groups: those versions share interfaces and addresses. Check `outbound ips` after such a deploy and update the allow lists that name the addresses. To give partners one range that survives these changes, have Lambda take the addresses from your own IPAM pool ([Allocate Elastic IP addresses with IPAM](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-networking.html#web-functions-networking-vpc-ipam)).

Each connector version keeps its interfaces and addresses until it is deleted, and Lambda releases an address a few minutes after no version uses it. After every deploy that updates the stack, the Framework deletes the versions of the web app's connector that no revision of the web app uses. With `--verbose`, it says so:

```text
Pruned network connector version 1 of api; Lambda releases the Elastic IP addresses no other version uses.
```

A version that a revision still uses stays, with a warning that names the revision. `outbound ips` lists the addresses of the connector's latest version, and names the addresses only an earlier version still uses after them: `api: 203.0.113.75 (earlier connector versions still use 198.51.100.24)`, given as `earlierAddresses` in `serverless info --json`. The deploy leaves out the addresses of the versions it deleted, which Lambda releases within minutes; a `serverless info` run in those minutes still names them as earlier. `serverless prune` runs the same cleanup. The Framework never deletes the connector's latest version, and when it can't tell whether a version is in use, it keeps them all and warns.

### Cost of Elastic IPs

Each address is billed per hour as a public IPv4 address while its network interface exists, also when the web app gets no traffic ([Amazon VPC pricing](https://aws.amazon.com/vpc/pricing/)). There is no NAT gateway to pay for. The addresses don't count toward the account's Elastic IP quota, and you can't release them by hand. A deploy that removes `elasticIp` releases them once it has deleted the connector's earlier versions ([Network connector versions](./prune.md#network-connector-versions)), and `serverless remove` releases them.

## Deploying

`serverless deploy` uploads each web app's zip to the [deployment bucket](../../../guides/deployment-bucket.md) under a name derived from its content, only when that content is new, so an unchanged service gets `No changes to deploy`, with or without functions. Any service skips an unchanged deploy only while its stack holds the last deploy: after a deploy that failed or rolled back, the next deploy runs even when nothing changed. These uploads sit outside the per-deploy directories: cleanup of old deployments and `serverless prune` leave them, and `serverless remove` deletes them.

Lambda reads web app code straight from the deployment bucket, which therefore must be versioned and readable by Lambda, as for [`codeStorageMode: reference`](../../../guides/deployment-bucket.md#code-storage-mode-self-managed-lambda-code-storage). The Framework-managed bucket meets that. A bucket named in `provider.deploymentBucket.name` is checked and never modified: the deploy stops when it isn't versioned or has no bucket policy (the message includes the statement to add), and warns when the policy doesn't appear to grant Lambda read access. A deployment bucket in the service's own stack (services first deployed before v4, or `provider.enableLegacyDeploymentBucket`) needs `provider.deploymentBucket.versioning: true`.

Each deploy that changes a web app's code or configuration creates a new revision, and the endpoint moves all traffic to it once it is ready. `serverless rollback --timestamp <timestamp>` restores an earlier deployment with its web app code. `serverless deploy function` deploys functions only; given a web app, it prints `"<name>" is a web app. Deploy it with serverless deploy.`

### Permissions

The identity that runs `serverless deploy` needs these permissions for web apps, beyond what every deploy needs:

- `lambda:CreateWebFunction`, `lambda:GetWebFunction`, `lambda:DeleteWebFunction`, `lambda:ListWebFunctions`, `lambda:CreateWebFunctionRevision`, `lambda:GetWebFunctionRevision`, `lambda:DeleteWebFunctionRevision`, `lambda:ListWebFunctionRevisions`, `lambda:CreateWebFunctionEndpoint`, `lambda:GetWebFunctionEndpoint`, `lambda:UpdateWebFunctionEndpoint`, `lambda:DeleteWebFunctionEndpoint`, `lambda:ListWebFunctionEndpoints`, `lambda:TagResource`, `lambda:UntagResource` and `lambda:ListTags`.
- `iam:PassRole` for the web apps' execution roles.
- On the deployment bucket's objects, `s3:GetObject`, `s3:GetObjectVersion` and `s3:PutObject`. `s3:ListBucket` is optional: without it, the check for an existing zip gets access denied instead of not found, and the deploy uploads the zip either way.
- On the deployment bucket, `s3:GetBucketPolicy` and `s3:PutBucketPolicy` for the Framework-managed bucket, or `s3:GetBucketVersioning` for one you name. With `s3:GetBucketPolicy`, the deploy also checks that the policy lets Lambda read your code.
- With a `package.artifact` S3 URI, `s3:GetObject` on it (and `s3:ListBucket` to get not found rather than access denied for a missing object).
- With `kmsKeyArn`, `kms:CreateGrant`, `kms:Decrypt`, `kms:DescribeKey` and `kms:GenerateDataKey`.
- With a `vpc`, own or inherited, `lambda:CreateNetworkConnector`, `lambda:GetNetworkConnector`, `lambda:UpdateNetworkConnector`, `lambda:DeleteNetworkConnector`, `lambda:ListNetworkConnectors`, `lambda:PassNetworkConnector`, `ec2:DescribeSubnets`, `ec2:DescribeSecurityGroups` and `iam:CreateServiceLinkedRole`. After the deploy, deleting old versions of the network connector also needs `lambda:ListNetworkConnectorVersions` and `cloudformation:DescribeStackResource`; without them, the Framework keeps every version.
- With [Elastic IPs](#elastic-ips), `ec2:DescribeInternetGateways` for the internet gateway check and `ec2:DescribeAddresses` to list the addresses, and `ec2:DescribeNetworkInterfaces` to tell the latest connector version's addresses from earlier ones. Without them, the deploy skips the check, the list, or that split. The connector's operator role, which the Framework creates, allocates the addresses, so the deploying identity needs no `ec2:AllocateAddress`.
- With a [custom domain](#custom-domains): the CloudFront distribution and origin access control actions CloudFormation needs (`cloudfront:CreateDistribution`, `GetDistribution`, `UpdateDistribution`, `DeleteDistribution`, `TagResource`, `CreateOriginAccessControl`, `GetOriginAccessControl`, `UpdateOriginAccessControl`, `DeleteOriginAccessControl`); `lambda:PutResourcePolicy`, `lambda:GetResourcePolicy` and `lambda:DeleteResourcePolicy`; `acm:ListCertificates`, `acm:DescribeCertificate` and `acm:RequestCertificate` in us-east-1; `route53:ListHostedZones` and `route53:ChangeResourceRecordSets`; and `apigateway:GET`.

Before it deploys, `serverless deploy` (and `serverless rollback --timestamp`) restores web apps a [Dev Mode](./dev-mode.md#stopping-and-restoring-web-apps) session left on its own revisions. Without `lambda:ListWebFunctionEndpoints` and `lambda:GetWebFunctionRevision`, it skips that check, with the warning `Dev Mode check of web apps skipped: …` where a session ran.

`serverless remove` also needs `cloudformation:DescribeStackResource` on the stack and `logs:DeleteLogGroup` on each web app's two log groups. After deleting the stack, it deletes those log groups again, because Lambda can recreate one, without retention, from late log lines; a log group the stack doesn't hold is left alone. Without either permission, `remove` completes with a warning per log group.

## Invoking a web app

`serverless invoke --web-app` sends one HTTP request to the web app's endpoint and prints the response. Requests to an `aws_iam` web app, or one behind a custom domain, are signed with your AWS credentials:

```bash
serverless invoke --web-app api --path /health
```

```text
HTTP 200 OK
content-length: 11
content-type: application/json; charset=utf-8
lambda-web-request-id: DFWK6UW3VJPQRADPSKLN2OULWA
x-powered-by: Express

{"ok":true}
```

| Flag                     | Default      | Description                                                             |
| ------------------------ | ------------ | ----------------------------------------------------------------------- |
| `--web-app <name>`       | **required** | The web app's name under `webApps`.                                     |
| `--path <path>`          | `/`          | Request path, with a query string if needed.                            |
| `--method <method>`      | `GET`        | HTTP method.                                                            |
| `--header 'Name: value'` | none         | A request header; repeat the flag for more headers.                     |
| `--data '<body>'`        | none         | Request body; not sent with `GET` or `HEAD`, so set `--method` with it. |
| `--log`                  | off          | Print the request's log lines after the response.                       |

```bash
serverless invoke --web-app api --path /orders --method POST --header 'Content-Type: application/json' --data '{"sku":"A-1"}'
```

- The status line and headers go to standard error and the body to standard output as it arrives, so piping to `jq` or a file passes the body alone. A redirect is printed, not followed.
- A status of 400 or above prints the response, then exits with code 1 and `✖ Web app "api" returned HTTP 404.`, so the command works as a CI health check.
- Without a `Content-Type` header, `--data` is sent as `text/plain`, which JSON body parsers such as `express.json()` skip.
- `--header` takes one printable-ASCII `Name: value` line. The Framework sets `Host` on every request, and `Authorization`, `X-Amz-Date`, `X-Amz-Security-Token` and `X-Amz-Content-Sha256` on a signed one, so `--header` can't set those: `✖ --header cannot set Authorization: the Framework sets it to sign the request.`
- Options for functions, agents or sandboxes, such as `--qualifier`, `--raw` or `--port`, stop the command: `✖ --qualifier is not available with --web-app.`
- `--log` waits for the request's log lines, usually about 10 seconds, and prints the `console.*` lines written while handling it. Lines from startup code, timers or `process.stdout.write` carry no request ID and appear only in `serverless logs --web-app`. After 30 seconds without lines, the command succeeds and prints `No log lines for this request arrived within 30 seconds.`

The caller needs `cloudformation:DescribeStacks` on the stack, `lambda:InvokeWebFunctionEndpoint` for a signed request, and for `--log`, `logs:FilterLogEvents` on the `.local` log group (see [Logs](#logs)).

## Logs

Lambda writes your server's standard output and standard error to CloudWatch Logs with its own system lines; `console.*` output is JSON with the request ID. In a Python web app, records written with the `logging` module carry the request ID, while `print()` lines don't, so `serverless invoke --web-app --log` shows only `logging` records and `serverless logs --web-app` shows both. Each web app has two log groups, created by the deploy with the web app's retention and deleted by `serverless remove` ([log groups](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-logging.html#web-functions-logging-log-groups)):

- `/aws/lambda/web/<function-name>.local`, where lines arrive first, within seconds.
- `/aws/lambda/web/<function-name>`, which collects them a little later.

`<function-name>` is `<service>-<stage>-<name>` unless the web app sets `name`.

```bash
serverless logs --web-app api --tail
serverless logs --web-app api --startTime 1h --filter ERROR
```

```text
{"timestamp":"2026-10-15T08:03:43.526Z","level":"INFO","message":"listening on 0.0.0.0:3000","region":"us-east-1"}
{"timestamp":"2026-10-15T08:12:09.756Z","level":"INFO","message":"GET / served v1","requestId":"OJAKUSPFGG6SUUVAQAPSSH5IX4","endpointName":"main","region":"us-east-1"}
```

`serverless logs --web-app` reads the `.local` log group with the options of `serverless logs --function`: `--startTime`, `--filter`, `--tail` and `--interval`. Before the web app has logged anything, it stops with `No logs yet for web app "api". Send it a request, then run this command again.` The caller needs `logs:DescribeLogStreams` and `logs:FilterLogEvents` on `arn:aws:logs:<region>:<account-id>:log-group:/aws/lambda/web/<function-name>.local:*`; a grant on the other log group doesn't cover it.

`logs.applicationLogLevel` filters what your code writes with `console.*` (`trace`, `debug`, `info`, `warn`, `error`, `fatal`), and `logs.systemLogLevel` sets which of Lambda's lines are written (`debug`, `info`, `warn`), case-insensitive. A level the web app doesn't set comes from `provider.logs.lambda`; without either, it is `info` ([log levels](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-logging.html#web-functions-logging-format-levels)):

```yaml
provider:
  name: aws
  logs:
    lambda:
      applicationLogLevel: warn # functions and web apps

webApps:
  api:
    entry: src/server.ts
    logs:
      applicationLogLevel: debug # this web app
```

`logDataProtectionPolicy` masks sensitive data, such as email addresses, in both log groups; a web app without one takes `provider.logDataProtectionPolicy`, as for functions ([Log Group Resources](./functions.md#log-group-resources); policy format in [data protection](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/mask-sensitive-log-data-start.html)). The Framework's commands print the masked lines; the original text needs `logs:Unmask`, in the CloudWatch console or API.

## Local development

`serverless dev` runs your web apps on your machine against the deployed stage, with no redeploy. Each web app's server gets the deployed environment and the execution role's credentials, requests to its real URL (and a custom domain in front of it) reach that server, and a local URL on `localhost` serves it with your framework's hot reload. Stopping the session puts the deployed code back.

```bash
serverless dev --stage alice
```

A web app whose `entry` is a source file runs from source and restarts on save. A [Python web app](#python-web-apps) runs with a Python 3.9 or later from your machine (the active virtual environment, a `.venv` in the code root, then in the service directory, or `python3` on `PATH`; on Windows also the interpreters pyenv-win selects and the `py` launcher's), from its code root: an ASGI app with `python -m uvicorn`, so uvicorn must be installed there, and a WSGI app with a small server from Python's standard library that the Framework provides ([How the local server starts](./dev-mode.md#how-the-local-server-starts)). One whose `entry` is a build output, or with `build: false`, names its local command in `dev.command`:

```yaml
webApps:
  site:
    entry: .next/standalone/server.js
    dev:
      command: next dev --hostname 127.0.0.1
```

`--local-only <web app>` keeps a web app's real URL on the deployed code. Its server gets the execution role's credentials only when your own AWS credentials may call `lambda:InvokeWebFunctionEndpoint` on the web app's Dev Mode endpoint `sls-dev-local`; without that permission, the server runs without role credentials, so its AWS SDK calls have none, and the web app's row carries the note `no_role_credentials` (see [`--local-only` in the Dev Mode guide](./dev-mode.md#--local-only)). The request path, permissions, limits and costs are in [Web Apps in the Dev Mode guide](./dev-mode.md#web-apps), and the options in the [`serverless dev` reference](../cli-reference/dev.md). The agents and sandboxes modes of `serverless dev` leave web apps out and say so. You can also run the server as any Node.js server (`node src/server.js`, `npx tsx watch src/server.ts`, `next dev`) or Python app (`uvicorn src.main:app --reload`, `flask --app web/app run`), with your own credentials and environment and the fallback port in your code.

`serverless agent inspect --web-apps` describes the deployed web functions, revisions and endpoints as JSON for AI coding agents ([agent inspect](../cli-reference/agent-inspect.md)).

## Configuration reference

Web apps are defined under the top-level `webApps` key. Each key is a web app's name: letters, digits, `-` and `_`, ending in a letter or digit. A name can't also be under `functions`, and a web app's Lambda name (its `name`, or the default) can't match a function's, because both deploy as Lambda functions. Only `entry` is required.

| Key                                                                                     | Type                 | Default                                                                                          | Description                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `entry`                                                                                 | string               | **required**                                                                                     | The file that starts your server, relative to the service directory, or its path inside `package.artifact`. No absolute paths or `..` segments. For a Python web app, `<path>.py:<name>`: see [The Python `entry`](#the-python-entry).                            |
| `runtime`                                                                               | string               | `provider.runtime` when of the entry's language and supported, else `nodejs24.x` or `python3.15` | `nodejsNN.x`, Node.js 24 or newer, or for a `.py` entry `python3.NN`, Python 3.15 or newer. A version Lambda doesn't run yet fails at deploy with Lambda's error.                                                                                                 |
| `module`                                                                                | string               | none: the service directory                                                                      | Python web apps only: the directory that becomes the package root. See [Code root and `module`](#code-root-and-module).                                                                                                                                           |
| `name`                                                                                  | string               | `<service>-<stage>-<name>`                                                                       | The web function's name: letters, digits, `-` and `_`, up to 64 characters. A longer default is shortened and ends in a hash.                                                                                                                                     |
| `description`                                                                           | string               | none                                                                                             | Up to 256 characters.                                                                                                                                                                                                                                             |
| `timeout`                                                                               | integer              | `provider.timeout` when set, else 30                                                             | Seconds a request may run, 3 to 900. See [Response time limit behind CloudFront](#response-time-limit-behind-cloudfront).                                                                                                                                         |
| `maxConcurrency`                                                                        | integer              | Lambda's, 64                                                                                     | Most requests one environment serves at once, 1 to 128; Lambda adjusts the actual number below it.                                                                                                                                                                |
| `environment`                                                                           | map                  | `provider.environment`                                                                           | Merged over `provider.environment`; strings or CloudFormation references. See [Environment variables](#environment-variables).                                                                                                                                    |
| `logs.applicationLogLevel`                                                              | string               | `provider.logs.lambda`, else `info`                                                              | `trace`, `debug`, `info`, `warn`, `error` or `fatal`.                                                                                                                                                                                                             |
| `logs.systemLogLevel`                                                                   | string               | `provider.logs.lambda`, else `info`                                                              | `debug`, `info` or `warn`.                                                                                                                                                                                                                                        |
| `logRetentionInDays`                                                                    | number               | `provider.logRetentionInDays`                                                                    | Retention for both log groups.                                                                                                                                                                                                                                    |
| `logDataProtectionPolicy`                                                               | map                  | `provider.logDataProtectionPolicy`                                                               | A CloudWatch Logs data protection policy for both log groups.                                                                                                                                                                                                     |
| `role`                                                                                  | string or reference  | the service's execution role                                                                     | An existing role: ARN, name or CloudFormation reference. See [IAM](#iam).                                                                                                                                                                                         |
| `iam.inheritStatements`                                                                 | boolean              | `false` (`true` in `perFunction` mode)                                                           | Add `provider.iam.role.statements` to the web app's own role.                                                                                                                                                                                                     |
| `iam.role.statements`, `managedPolicies`, `name`, `path`, `permissionsBoundary`, `tags` |                      | none                                                                                             | The web app's own role. See [IAM](#iam).                                                                                                                                                                                                                          |
| `vpc`                                                                                   | map                  | `provider.vpc`                                                                                   | `subnetIds` and `securityGroupIds` for outbound access to your VPC. See [VPC](#vpc).                                                                                                                                                                              |
| `vpc.elasticIp`                                                                         | boolean              | `false`                                                                                          | Outbound internet traffic from Elastic IP addresses; only in the web app's own `vpc`. See [Elastic IPs](#elastic-ips).                                                                                                                                            |
| `kmsKeyArn`                                                                             | string               | `provider.kmsKeyArn`                                                                             | KMS key that encrypts the environment variables.                                                                                                                                                                                                                  |
| `tags`                                                                                  | map                  | `provider.tags`                                                                                  | Merged over `provider.tags`; values can be CloudFormation references.                                                                                                                                                                                             |
| `build`                                                                                 | `false` or string    | esbuild for a TypeScript `entry`                                                                 | `false` skips esbuild; `esbuild` bundles any `entry`. See [Packaging](#packaging). On a Python web app, only `false`, which skips the dependency install: see [Prebuilt Python code](#prebuilt-python-code).                                                      |
| `package.patterns`                                                                      | list of globs        | none                                                                                             | Applied after the service-level `package.patterns`.                                                                                                                                                                                                               |
| `package.artifact`                                                                      | string               | none                                                                                             | A local zip or `s3://` URI to deploy as it is. See [Prebuilt zip](#prebuilt-zip).                                                                                                                                                                                 |
| `dev.command`                                                                           | string               | none: `entry` runs from source                                                                   | The command that runs the server in [`serverless dev`](./dev-mode.md#web-apps), such as `next dev --hostname 127.0.0.1`, `vite --port $PORT` or `uvicorn src.main:app --port $PORT`, run in your shell from the service directory with `PORT` and `HOSTNAME` set. |
| `url`                                                                                   | `true` or map        | `true`                                                                                           | The endpoint; `false` isn't accepted, since every web app has one.                                                                                                                                                                                                |
| `url.authorizer`                                                                        | string               | none (public)                                                                                    | `aws_iam` requires signed requests. Not with a custom domain.                                                                                                                                                                                                     |
| `url.maxEnvironments`                                                                   | integer or reference | none                                                                                             | Most execution environments, 2 to 10000.                                                                                                                                                                                                                          |
| `url.rateLimit`                                                                         | integer or reference | none                                                                                             | Requests per second: `0`, 100 to 1,000 in steps of 100, or 2,000 to 10,000 in steps of 1,000. `0` blocks all traffic with HTTP 503 and `lambda-web-error-type: Platform.EndpointDisabled`.                                                                        |

The [`serverless.yml` reference](./serverless.yml.md#web-apps-lambda-web-functions) lists the same keys in one block.

## Limits and behavior

- **Resources**: per web app, an `AWS::Lambda::WebFunction` (`<Name>WebFunction`), its revision and endpoint (`<Name>WebFunctionRevision`, `<Name>WebFunctionEndpoint`), two log groups, and the stack output `<Name>WebFunctionUrl`. A `vpc` adds a network connector and its operator role (with `elasticIp`, the role also gets permission to allocate and associate the connector's Elastic IP addresses), and a custom domain a CloudFront distribution, an origin access control per web app, alias records and, when requested, an ACM certificate.
- **Size**: each environment has 2 GB of memory and 2 vCPUs, on arm64.
- **Scale**: up to the account's vCPU quota, 2,000 vCPUs per Region by default, shared by all endpoints; up to 128 concurrent requests per environment.
- **Cost**: requests, the CPU time your code uses, and the memory each environment consumes while it runs ([AWS Lambda pricing](https://aws.amazon.com/lambda/pricing/)); environments that serve many waiting requests share that cost. The Framework adds two log groups and S3 storage for each distinct build. A custom domain adds CloudFront charges beyond its free tier ([CloudFront pricing](https://aws.amazon.com/cloudfront/pricing/)).
- **Not for** event processing, runtimes other than Node.js and Python, or WebSocket servers.

## Troubleshooting web apps

### Requests return `502` after a successful deploy

`serverless deploy` finishes when the new revision is in place; it doesn't send a request. A Node.js server that throws while starting deploys successfully, and every request then gets HTTP `502` with `lambda-web-error-type: Application.InitCodeError` (or `Runtime.ExitError` for a CommonJS entry with an `--import` or `--loader` preload in `NODE_OPTIONS`). Check the app and read its logs:

```bash
serverless invoke --web-app api --path /health
serverless logs --web-app api --startTime 10m
```

The `lambda-web-error-type` header names platform errors such as initialization failures, timeouts and throttling ([error types](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-troubleshooting.html#web-functions-troubleshooting-error-types)); a response without it came from your app. To go back to the last working version, run `serverless deploy list` and `serverless rollback --timestamp <timestamp>`. For the error types of a Python web app, see [Requests to a Python web app return `502`](#requests-to-a-python-web-app-return-502).

A Node.js web app that imports a package missing from its artifact also deploys successfully, and every request then gets HTTP `502` with `lambda-web-error-type: Runtime.ImportCodeError`. The log names the package, for example `Cannot find package '@aws-sdk/client-dynamodb'`. An AWS SDK client is missing when it is neither bundled nor installed: it is left out of the bundle (`packages: external`, or a `build.esbuild.external` entry that matches it) and not listed under `dependencies` in your `package.json`, a `build.esbuild.exclude` entry such as `'@aws-sdk/*'` removes it, or `bundle: false` is set without `packages: external`. List the client under `dependencies`, remove the `exclude` entry or negate the client after it (`'!@aws-sdk/client-dynamodb'`), then deploy again ([TypeScript and esbuild](#typescript-and-esbuild)).

### Requests to a Python web app return `502`

The Framework doesn't import a Python web app before deploying it. A web app whose module can't be imported, or whose application object doesn't exist, deploys successfully, and every request then gets HTTP `502` with a `lambda-web-error-type` header. The logs (`serverless logs --web-app api`) show why, and Lambda's `platform.initReport` line has `"status":"failure"`:

| Cause                                                             | `lambda-web-error-type`     | Log lines                                                                                                                            |
| ----------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `entry: src/flat.py:app`, and `src/flat.py` runs `import helpers` | `Runtime.ImportCodeError`   | `ModuleNotFoundError: No module named 'helpers'`, then `RuntimeImportCodeError: cannot import application src.flat:app`              |
| The module raises an exception while it is imported               | `Application.InitCodeError` | `ApplicationInitCodeError: application src.boom:app raised during module initialization`                                             |
| `entry: src/nope.py:app`, with no `src/nope.py` in the package    | `Runtime.ImportCodeError`   | `RuntimeImportCodeError: cannot import application src.nope:app`                                                                     |
| `entry: src/main.py:nope`, with no `nope` in `src/main.py`        | `Runtime.ImportCodeError`   | `AttributeError: module 'src.main' has no attribute 'nope'`, then `RuntimeImportCodeError: cannot resolve application src.main:nope` |

A module that isn't found is often a [flat import inside a directory](#the-python-entry): import it through the package, or make the directory the root with [`module`](#code-root-and-module). A third-party module that isn't found is missing from the dependency file, or the install was turned off. Before deploying, run the app on your machine (`uvicorn src.main:app`, or [`serverless dev`](#local-development)), which reports the same import errors with a traceback.

### Python packaging errors

These errors stop `serverless package` and `serverless deploy` before anything is deployed:

| Code                                     | Message                                                                                                                                                                                                                                                                                                          | Fix                                                                                                                                                                               |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WEB_APPS_PYTHON_ENTRY_INVALID`          | `webApps.<name>.entry "<entry>" needs the application object after a colon, for example "src/main.py:app".` or `webApps.<name>.entry "<entry>" must be <path>.py:<name>, for example "src/main.py:app"; each directory, the file name and the application name must be Python identifiers.`                      | Write `entry` as in [The Python `entry`](#the-python-entry).                                                                                                                      |
| `WEB_APPS_RUNTIME_MISMATCH`              | `webApps.<name>.runtime "nodejs24.x" doesn't match entry "src/main.py:app": a .py entry runs on python3.15 or newer.`                                                                                                                                                                                            | Remove `runtime` or set a runtime of the entry's language.                                                                                                                        |
| `WEB_APPS_MODULE_NOT_PYTHON`             | `webApps.<name>.module applies only to Python web apps (an entry ending in .py).`                                                                                                                                                                                                                                | Remove `module` from the Node.js web app.                                                                                                                                         |
| `WEB_APPS_BUILD_NOT_PYTHON`              | `webApps.<name>.build "esbuild" bundles JavaScript; a Python web app takes build: false (dependencies already in place) or no build.`                                                                                                                                                                            | Remove `build`, or set `build: false`.                                                                                                                                            |
| `WEB_APPS_PYTHON_COMMUNITY_PLUGIN`       | `The serverless-python-requirements plugin doesn't package web apps. Remove it from plugins: the Framework's built-in Python packaging reads the same custom.pythonRequirements settings.`                                                                                                                       | Remove the plugin from `plugins` and `package.json`.                                                                                                                              |
| `WEB_APPS_PYTHON_NOT_FOUND`              | `Web app "<name>" needs a local Python 3 with pip to download its dependencies, and none was found (tried <candidates>). Install Python 3, activate a virtual environment, or set custom.pythonRequirements.pythonBin.`                                                                                          | Install Python 3 with pip, or point `pythonBin` at one.                                                                                                                           |
| `WEB_APPS_PYTHON_WHEEL_MISSING`          | `Web app "<name>" needs <package>, which publishes no wheel for Linux arm64 and Python 3.15 (it may ship source only). Use a version that publishes one, remove it, build in Docker (custom.pythonRequirements.dockerizePip: true), or bring your own dependencies with build: false.`                           | Pin a version with a Linux arm64 wheel for the runtime's Python version, [build in Docker](#build-python-dependencies-in-docker), or use [`build: false`](#prebuilt-python-code). |
| `WEB_APPS_PYTHON_DOCKER_ARM64`           | `Docker can't run the Linux arm64 build image on this x86_64 machine. Turn on arm64 emulation in Docker (Docker Desktop has it; on Linux, install QEMU binfmt handlers), or remove dockerizePip to download arm64 wheels without Docker.`                                                                        | Turn on arm64 emulation, or remove `dockerizePip`.                                                                                                                                |
| `WEB_APPS_PYTHON_DOCKER_IMAGE_NOT_ARM64` | `Web app "<name>" installs its Python packages in Docker image "<image>", which has no linux/arm64 variant. Use an arm64 or multi-arch image (for example public.ecr.aws/sam/build-python3.15:latest-arm64), or remove dockerImage/dockerFile to use the default.`                                               | Use an arm64 or multi-arch `dockerImage`, or a `dockerFile` whose base image has one, or remove `dockerImage` and `dockerFile`.                                                   |
| `WEB_APPS_PYTHON_DOCKER_PYTHON_MISMATCH` | `Web app "<name>" runs on python3.15, but the Docker image "<image>" runs Python <version> (<pythonBin>), so its packages would not load on Lambda. Use an image with Python 3.15, for example public.ecr.aws/sam/build-python3.15:latest-arm64, or set custom.pythonRequirements.pythonBin to its Python 3.15.` | Use a `dockerImage` or `dockerFile` with the runtime's Python, or set `pythonBin` to the image's interpreter for that version.                                                    |

`WEB_APPS_PYTHON_WHEEL_MISSING` comes from pip's `ERROR: Could not find a version that satisfies the requirement <package> (from versions: none)` or uv's `no usable wheels`; when pip can't reach the package index, the raw pip error is shown instead. `WEB_APPS_PYTHON_DOCKER_ARM64` comes from Docker's `exec format error`, from the default image or your own. `WEB_APPS_PYTHON_DOCKER_IMAGE_NOT_ARM64` comes from Docker reporting that the image was found but does not provide the specified platform (linux/arm64), or has no matching manifest for it, and from a `docker build` that warns that the base image was pulled for another platform. `WEB_APPS_PYTHON_DOCKER_PYTHON_MISMATCH` comes from the version check that runs before pip in your own image. With a `dockerFile`, these messages name the image built from it. The deploy reports every configuration problem it finds in one error: with problems of different kinds, its code is `WEB_APPS_VALIDATION_ERROR`.

### `Dynamic require of "tty" is not supported`

Every request gets HTTP `502` with `lambda-web-error-type: Application.InitCodeError`, and the logs show this line with `tty` or another module name. The web app is an ES module bundle with no `require`, and a bundled CommonJS dependency loads that module at run time. A bundle the Framework builds with esbuild defines `require`; a bundle you build yourself ([Prebuilt output](#prebuilt-output)) needs the same banner. See [`require` in ES module bundles](./building.md#require-in-es-module-bundles).

### `nothing was listening on 0.0.0.0:3000 within 9000ms`

Every request gets HTTP `502` with `lambda-web-error-type: Application.TimeoutListenError`, and the logs show this line. Causes:

- The server starts only behind `import.meta.main`, which is `false` because Lambda loads the entry as a module. Start the server unconditionally; `require.main === module` and `process.argv[1]` checks work, except in a prebuilt zip.
- The server listens on `127.0.0.1` or `localhost`. Listen on `process.env.HOSTNAME` (in a prebuilt zip, the host from `AWS_LAMBDA_HTTP_ENDPOINT`), or leave the host out.
- Startup work before `listen` takes longer than about 9 seconds. Do it lazily, or after `listen`.

### `webApps.<name>.entry "..." is not in ...`

```text
webApps.api.entry "dist/index.js" is not in build/api.zip. Set entry to the path of your server's start file inside the zip.
```

With `package.artifact`, `entry` is a path inside the zip. Set it to the start file's path there.

### `webApps.<name> and functions.<name> use the same name...`

A web app and a function have the same key, so both would deploy as the same Lambda function and logical IDs. Rename one of them. A related message, `webApps.<name> and functions.<key> use the same Lambda function name`, means a `name` setting collides; change that `name`.

### `Limit exceeded for resource of type 'AWS::CloudFront::OriginAccessControl'`

The deploy would exceed the account's origin access control quota (100 by default), one per web app on a domain. Request a higher quota through AWS Support ([CloudFront quotas](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html#limits-web-distributions)).

### `webApps.<name>.vpc.elasticIp needs securityGroupIds and subnetIds in webApps.<name>.vpc...`

```text
webApps.api.vpc.elasticIp needs securityGroupIds and subnetIds in webApps.api.vpc: Elastic IPs go on a network connector of the web app's own, not the one it would share through provider.vpc. List public subnets with a route to an internet gateway.
```

The web app's `vpc` sets `elasticIp` without its own subnets and security groups. Add `subnetIds` and `securityGroupIds` of public subnets to the web app's `vpc` ([Elastic IPs](#elastic-ips)).

### `provider.vpc.elasticIp: set elasticIp on the vpc of each web app or sandbox that needs it...`

`elasticIp` is under `provider.vpc` (code `ELASTIC_IP_NOT_ON_PROVIDER_VPC`) or a function's `vpc` (`functions.<name>.vpc.elasticIp: Elastic IPs work only for web apps and sandboxes...`, code `ELASTIC_IP_NOT_FOR_FUNCTIONS`). Move it to the `vpc` of each web app that needs it.

### `...elasticIp needs an internet gateway attached to vpc-...`

```text
webApps.api.vpc.elasticIp needs an internet gateway attached to vpc-0123456789abcdef0, the VPC of its subnets, and a route to it from each subnet. Attach one, or remove elasticIp.
```

The VPC of the listed subnets has no attached internet gateway (code `ELASTIC_IP_NO_INTERNET_GATEWAY`), so Lambda can't create the connector's Elastic IPs. Attach an internet gateway and add a `0.0.0.0/0` route to it in the subnets' route tables, or use other subnets. A deploy that gets past this check because it couldn't run it (no `ec2:DescribeInternetGateways`, or subnets given as references) fails when the connector does, with Lambda's reason after `Lambda reports:` and the same advice.

### Outbound requests time out with Elastic IPs

The deploy succeeded and `outbound ips` lists addresses, but requests to the internet time out. Check that each subnet's route table sends `0.0.0.0/0` to the internet gateway, that the security groups allow the outbound traffic, and that VPC Block Public Access, if on, has a bidirectional exclusion for the subnets.

## Examples

- [Express web app](https://github.com/serverless/examples/tree/v4/aws-node-express-web-app): an Express API with a public endpoint.
- [Next.js web app](https://github.com/serverless/examples/tree/v4/aws-node-nextjs-web-app): a Next.js app deployed from its standalone output.
- [Web apps on a custom domain](https://github.com/serverless/examples/tree/v4/aws-node-web-app-custom-domain): a Next.js frontend and an Express API sharing one domain by `basePath`.
- [FastAPI web app](https://github.com/serverless/examples/tree/v4/aws-python-fastapi-web-app): a FastAPI app on the Python runtime, with its dependencies installed by the Framework.
- [Web app with Elastic IPs](https://github.com/serverless/examples/tree/v4/aws-node-web-app-elastic-ip): a web app in its own VPC whose outbound requests come from fixed Elastic IP addresses.

## Related

- [Custom domains](./domains.md): the `provider.domains` keys.
- [Dev Mode](./dev-mode.md#web-apps): run web apps on your machine.
- [Python Requirements Packaging](./python.md): the `custom.pythonRequirements` settings Python web apps share with functions.
- [`serverless invoke`](../cli-reference/invoke.md) and [`serverless logs`](../cli-reference/logs.md): the `--web-app` options.
- [Sandboxes](./sandboxes.md): isolated container instances.
