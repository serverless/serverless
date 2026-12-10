<!--
title: serverless agent skills install
description: Install or update the Serverless Framework Agent Skills in a service directory and your home directory, so AI coding agents load them.
short_title: agent skills install
keywords:
  [
    'serverless agent skills install',
    'Agent Skills',
    'AI coding agents',
    'Claude Code skills',
    'Codex',
    'Cursor',
  ]
-->

<!-- DOCS-SITE-LINK:START automatically generated  -->

### [Read this on the main serverless docs site](https://www.serverless.com/framework/docs/providers/aws/cli-reference/agent-skills-install)

<!-- DOCS-SITE-LINK:END -->

# serverless agent skills install

`serverless agent skills install` writes the [Agent Skills](../../../guides/agent-skills.md) bundled with the Serverless Framework CLI to disk: the project skills into the service directory, and the user-level `serverless-framework` skill into your home directory. Skills are instruction files that AI coding agents (Claude Code, Codex, Cursor and other agents that read the [open Agent Skills format](https://agentskills.io)) load when a task involves their feature. Use it to install or refresh skills only; [`serverless agent setup`](./agent-setup.md) installs the same skills and also reports whether sign-in and AWS credentials are ready. In Claude Code, Codex, GitHub Copilot CLI and Gemini CLI, the Framework's [agent plugin](https://github.com/serverless/agent-plugins) is the alternative to both commands ([Install the agent plugin](../../../guides/agent-skills.md#install-the-agent-plugin)).

```bash
serverless agent skills install
```

Run it in the service directory, where `serverless.yml` is, or once at the repository root of a repository with several services (see [Monorepos: one copy for all services](../../../guides/agent-skills.md#monorepos-one-copy-for-all-services)). Anywhere else, `serverless agent skills install` installs only the user-level skill, and updates a copy of the project skills it finds above, up to the repository root.

## Options

`serverless agent skills install` accepts this option:

| Option  | Alias | Value                                               | Default  | Required | Description                                                                                                                                           |
| ------- | ----- | --------------------------------------------------- | -------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--dir` |       | `claude` or `agents`; repeatable or comma-separated | detected | No       | Write only to these skill directories, for the project skills and the user-level skill: `claude` is `.claude/skills/`, `agents` is `.agents/skills/`. |

Any other `--dir` value exits 1 with `Unknown --dir value "<value>". Valid values: claude, agents`. `serverless agent skills install` also accepts `--config` (`-c`), `--debug` and `--help` (`-h`).

## Files serverless agent skills install writes

Each skill is a folder named after the skill, with its `SKILL.md` and reference files, inside a skills directory:

- **Project skills** go into `.claude/skills/` and `.agents/skills/` of one or more folders, picked in this order:
  1. every folder from the service directory (with no `serverless.yml`, the working directory) up to the repository root (the nearest folder with `.git`) that already holds Framework-managed project skills, so that a copy shared by several services is updated rather than copied again;
  2. else, the service directory (at a [Compose](../../../guides/compose.md) root, beside `serverless-compose.yml`) when it is the repository root or outside any repository;
  3. else, the repository root, when the service directory is below it; a skills directory that can't be written there goes into the service directory instead, and the output says why;
  4. else, with no `serverless.yml`, the working directory when it is the repository root.

  The home directory is never one of these folders. In each folder, without `--dir`, the first rule that matches picks the directories:
  1. the skills directories that already hold Framework-managed skills;
  2. else, the service's `.claude/` and `.agents/` directories that exist;
  3. else, the agents found in your home directory: `~/.claude` selects `.claude/skills/`; `~/.agents`, `~/.codex` or `~/.cursor` select `.agents/skills/`;
  4. else, both.

  A project skill that an installed Claude Code plugin already provides at the bundled version or newer isn't added to the service's `.claude/skills/`, unless you pass `--dir claude`. The same goes for a shared copy at the repository root, which follows the root's Claude Code settings; when the service's own settings turn the plugin off, the skill goes into the service's `.claude/skills/` instead.

- **The user-level `serverless-framework` skill** goes into `~/.claude/skills/` and `~/.agents/skills/`: with `--dir`, the directories it names; without it, those of the agents found in your home directory (the home-directory markers above), or both when none is found. When the environment has no home directory, the user-level install is skipped and the output says so. When an installed Claude Code plugin already provides the skill at the bundled version or newer, the command doesn't add a copy to `~/.claude/skills/`, unless you pass `--dir claude`; see [Skills that Claude Code loads from a plugin](../../../guides/agent-skills.md#skills-that-claude-code-loads-from-a-plugin).

Committing the project skills is optional: commit them when cloud or CI agents work from a fresh clone of the repository (see [Share the skills with your team](../../../guides/agent-skills.md#share-the-skills-with-your-team)). `serverless deploy` and `serverless package` leave `.claude/skills/serverless-*` and `.agents/skills/serverless-*` out of the function package.

## Re-running and customized skills

`serverless agent skills install` is safe to re-run. For each skill and directory, it:

- installs the skill when its folder is missing;
- updates the skill when the bundled version is newer than the installed `metadata.version`;
- leaves the skill as it is when it is up to date;
- skips the skill when its `SKILL.md` has no `metadata.managed-by: serverless-framework` line, which marks a skill you customized.

It never deletes files and never installs an older version. Newer CLI versions also update the managed skills they find on their own; see [Automatic updates](../../../guides/agent-skills.md#automatic-updates). To uninstall, delete the skill folders.

## Output of serverless agent skills install

`serverless agent skills install` writes its report to standard error: each project directory, then one line per skill it added (`+`) or updated (`↑`), and one per customized skill it skipped. User-level lines name the directory with `user:`. A first run in a service:

```text
Target: .claude/skills
  + serverless-dev-mode v2 (.claude/skills)
  + serverless-mcp v4 (.claude/skills)
  + serverless-sandboxes v6 (.claude/skills)
  + serverless-upgrade v1 (.claude/skills)
  + serverless-framework v5 (user: ~/.claude/skills)
Skills auto-update when you use a newer CLI. To customize a skill, remove its metadata.managed-by line. To uninstall, delete the skill folders.
```

A first run in `services/api`, below a repository root that holds no project skills yet, installs them at the repository root and names the directories relative to the service:

```text
Target: ../../.claude/skills
  + serverless-dev-mode v3 (../../.claude/skills)
  + serverless-mcp v5 (../../.claude/skills)
  + serverless-sandboxes v7 (../../.claude/skills)
  + serverless-upgrade v1 (../../.claude/skills)
project skills: installed at the repository root (../..), shared by every service in this repository
Skills auto-update when you use a newer CLI. To customize a skill, remove its metadata.managed-by line. To uninstall, delete the skill folders.
```

When the repository root isn't writable, the project skills go into the service, and the report says `project skills: the repository root (../..) is not writable here, so they were installed for this service only; run this command at the repository root to share one copy`. When the service can't be written either, it says `project skills: neither the repository root (../..) nor this service is writable here, so they were not installed`. Each skill a directory couldn't take gets a line such as `· serverless-mcp: target not writable — skipped (.claude/skills)`. Outside a service directory, the report adds `project skills: no serverless.yml in this directory; run this command in a service directory to install them there`; below a repository root, the line also names the repository root (`or at the repository root (..) to share one copy with every service`). A CLI version that bundles no skills prints `No skills are bundled with this CLI version.` and writes nothing. A line such as `· serverless-mcp: Claude Code loads it from an installed plugin, so it is not installed in .claude/skills — teammates without the plugin get it from "serverless agent setup"` reports a skill that an installed Claude Code plugin provides ([Skills that Claude Code loads from a plugin](../../../guides/agent-skills.md#skills-that-claude-code-loads-from-a-plugin)).

## Non-interactive use

`serverless agent skills install` never prompts and needs no sign-in, so it runs the same in CI and under an AI agent. It exits 0 when it finishes. It exits 1 for an invalid `--dir` value, and before it runs when the service's configuration file can't be loaded, for example a `serverless.yml` that doesn't parse (`CONFIGURATION_PARSE_ERROR`).

## Examples

### Install into the detected agent directories

```bash
serverless agent skills install
```

### Install only for Claude Code

```bash
serverless agent skills install --dir claude
```

### Install into both skill directories

```bash
serverless agent skills install --dir claude,agents
```

## Related commands

- [`serverless agent setup`](./agent-setup.md): install the skills and report the environment status.
- [`serverless agent skills list and read`](./agent-skills-read.md): see a bundled skill without installing it.
- [Install the agent plugin](../../../guides/agent-skills.md#install-the-agent-plugin): get the same skills as a plugin in Claude Code, Codex, GitHub Copilot CLI or Gemini CLI.
- [Agent Skills](../../../guides/agent-skills.md): how agents load the skills, and how to customize one.
