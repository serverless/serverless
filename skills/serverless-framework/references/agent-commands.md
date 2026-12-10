# Commands built for agents

All of these run non-interactively and never prompt;
`serverless dev --approve` is the exception: it asks a person and refuses
without a terminal. `agent setup`, `agent docs` and `agent skills` need no
sign-in and no AWS credentials and run from any directory; `agent inspect`
and `serverless dev` need both.

## `serverless agent setup`

Installs this skill at the user level and, inside a service directory or at
the repository root, the Framework's project skills into the project (each
one loads only when a task involves its feature, including adding it to the
service; committing them is optional and gives them to cloud and CI agents
that start from a fresh clone, and deployments leave them out). Ends with an
`environment:` report — service presence, Serverless authentication, AWS
credentials — where every failing line carries its fix, then a `docs:` line
pointing to this skill. Idempotent: re-run it whenever you are unsure of the
environment.

In a repository with several services, run it once at the repository root
(the folder with `.git`). Claude Code, Codex and Copilot CLI read skills from
every folder between where they start and the repository root, so that one
copy serves every service. Run in a service, setup updates a copy it finds
above the service instead of adding another; with none, it installs at the
repository root, or in the service when the root is not writable, and says
so. Gemini CLI reads only the folder it starts in: start it at the
repository root, or install the agent plugin as a Gemini CLI extension.

## `serverless agent docs [path ...]`

Prints the Serverless Framework documentation that ships with the installed
CLI, so it always matches the version you are running and works offline.

- No arguments: the page index, grouped by section, with the path to pass and
  an approximate size per page.
- One or more paths from the index: the pages, as markdown. Several pages are
  printed under `## <path>` headings.

Prefer this over fetching the website: the website documents the latest
release, not necessarily the one installed.

## `serverless agent skills list` and `serverless agent skills read <name> [file]`

The CLI bundles project skills, one per feature (for example `serverless-sandboxes`,
`serverless-mcp`). `list` shows them with their descriptions; `read` prints a
skill's `SKILL.md`, or one of its reference files, without installing
anything. Use `read` when you need a feature's procedural knowledge in a
project where the skill is not installed. `agent setup` installs the skills;
`serverless agent skills install` installs them the same way, without the
environment report.

## `serverless agent inspect`

Shows what is actually deployed: a cheap index of the stack's resources by
default, or the live AWS configuration of selected resource categories (for
example `--functions`, `--api`, `--events`, `--iam`, `--storage`,
`--observability`, or `--all` for every category). It reports what is
deployed: read it against `serverless.yml` to verify a deploy did what the
config says, and use `serverless diff` for a change-by-change comparison
before deploying. Run it in a service directory, or in a Compose project as
`serverless <service> agent inspect` from the root; it needs sign-in and AWS
credentials.

## `serverless mcp`

An MCP server exposing the deployed service to AI clients: service summary,
stack resources, function/API/queue/table details, log search and tail,
CloudWatch alarms, deployment history, and docs lookup. stdio by default.

Register it in Claude Code:

```bash
claude mcp add serverless -- serverless mcp
```

For other MCP clients, use the equivalent `mcpServers` entry:

```json
{
  "mcpServers": {
    "serverless": { "command": "serverless", "args": ["mcp"] }
  }
}
```

When `serverless` is not on the PATH, use `npx -y serverless mcp` instead
([cli.md](cli.md)).

## `serverless dev`

Dev Mode: real invocations of the deployed stage's functions run the code on
this machine, and each edit applies on the next invocation, without a
redeploy. Agents start it on their own stage with
`serverless dev --detach --json --stage <you>`, follow it with
`serverless dev wait` and end it with `serverless dev stop`; read the
`serverless-dev-mode` skill (`serverless agent skills read serverless-dev-mode`).
Run it in a service directory; it needs sign-in and AWS credentials. A stage
that was never deployed is deployed first; in a Compose project, the services
it reads from must already be deployed.
