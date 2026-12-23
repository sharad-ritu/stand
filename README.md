# Stand

Stand is a Linux command-line tool for people who work on several clients, each with several Git repos. From any folder it switches all of a client's repos to a branch and runs their dev services in the background.

```sh
stand switch acme feat/invoices --sync --install   # every repo on the branch, pulled and installed
stand up acme                                      # start its services
stand status acme                                  # branches, changes and services at a glance
stand up globex --from acme                        # stop acme, start globex
```

- [Set up](#set-up)
- [Everyday use](#everyday-use)
- [Troubleshooting](#troubleshooting)
- [Configuration](docs/configuration.md): every setting in `stand.yaml`
- [Reference](docs/reference.md): exact behavior of each command, and JSON output

## Set up

**With a coding agent:** paste this into Claude Code, Codex, Cursor or a similar tool. It finds your repos, writes the config with you and asks before changing your files.

```text
Set up Stand for me. Clone https://github.com/sharad-ritu/stand to ~/.local/share/stand
(ask me first if you'd put it elsewhere), then follow INSTALL.md in it step by step.
```

**By hand:** follow the four steps below.

### 1. Install

You need Git, [mise](https://mise.jdx.dev), pnpm, and systemd for background services. Docker with Compose is only needed for repos that use it. From this checkout, with `~/.local/bin` on your PATH:

```sh
mise install node@26
pnpm install --frozen-lockfile
mkdir -p ~/.local/bin ~/.config/stand
ln -s "$PWD/bin/stand" ~/.local/bin/stand
```

Stand itself always runs on Node 26. Your services, installs and checks use the versions each repo pins with mise.

### 2. Describe your clients

Create `~/.config/stand/stand.yaml`:

```yaml
clients:
  acme:
    root: ~/work/acme
    repos:
      api:                      # ~/work/acme/api
        base: main              # the branch to go back to
        services:
          server: { run: pnpm dev, port: 3000 }
      web:
        base: main
        services:
          dev: { run: pnpm dev, port: 5173 }
```

A **client** has **repos**, and a repo has **services**. You name all three. `port` is how Stand knows that a service is ready.

Compose services, presets and other settings are in [Configuration](docs/configuration.md).

### 3. Check it

```sh
stand doctor acme   # repos, tools and Docker
stand list acme     # what Stand read from the config
stand up acme
```

### 4. Turn on completion

For Tab completion and `stand cd`, add this to `~/.zshrc` after `compinit` (Oh My Zsh runs it for you) and after mise is on your PATH. Then open a new terminal.

```sh
eval "$(stand shell-init zsh)"
```

Type `-` before Tab to complete options. In other shells, use `cd "$(stand path acme api)"` in place of `stand cd acme api`.

## Everyday use

Add `--dry-run` to `up`, `switch` or `install` to see what would happen first. Inside a client's folder you can leave out the client name.

### Start and stop

```sh
stand up acme                      # the default services of every repo
stand up acme web                  # the default services of one repo
stand up acme api:server           # one service, written repo:service
stand up acme api:db,server web    # any mix
stand up acme billing              # a preset: a named set of services
stand up acme -i                   # pick from a list, starting from your last selection

stand restart acme api             # restart what is running there
stand down acme                    # stop this client
stand down --all                   # stop everything Stand started
```

In the picker, Space toggles a service, Enter starts the selection and S saves it as a preset.

### Move to another client

Clients often use the same ports, so only one can run at a time.

```sh
stand up globex --from acme
```

Stand stops acme only once it knows that globex can start. If something else is in the way, acme keeps running.

### Work on a branch

```sh
stand switch acme feat/invoices --sync --install   # switch, pull and install changed dependencies
stand switch acme api web feat/invoices            # only these repos
stand update acme                                  # merge the latest base branch into yours
stand switch acme --base --sync                    # back to the base branch
```

When you name only the client, repos without the branch go to their base branch. When you name repos, each one must have it. If any repo can't switch, none do.

### See what is going on

```sh
stand                                          # status of every client
stand logs acme api                            # follow logs, Ctrl+C to stop
stand logs acme api:server -n 200 --no-follow
stand check acme feat/invoices --into main     # is the feature merged in every repo?
stand sync acme                                # fetch, and pull where that is safe
```

`stand status` marks each service:

| Mark | Meaning |
| --- | --- |
| `●` | Running |
| `◐` | Started, but its port is closed. It may still be starting. |
| `○` | Something else is using its port |
| `✗` | Its container is unhealthy, restarting or dead |
| `·` | Stopped |

## Troubleshooting

Start with `stand status acme` and `stand doctor acme`.

**`:5173 is in use by …`**
The message names the process. If it belongs to another client, add `--from <client>`. Otherwise stop that process, or leave the service out. Nothing starts until every selected service can.

**`not ready after 120s`**
The service started, but its port never opened. It is still running, so look at `stand logs acme api:server`. If it is just slow, use `--timeout 300`. If it listens on another port, correct `port` in the config.

**`stopped right after starting`**
The last lines of its log are printed below the message.

- `Cannot find module`, or a missing tool that the repo itself installs, such as `vite: not found`: run `stand install acme api`. If the repo has no lockfile, install it the way its README says.
- `pnpm: not found` or similar: the tool is neither on your PATH nor managed by mise for that repo. Shell functions and aliases, such as nvm's, don't count. Install it with `mise use -g pnpm`, or pin it in the repo.

**It works in my terminal but not in Stand**
Services don't see variables exported in your shell, only `PATH`, `HOME` and what your systemd user session has. Put the others in the command, such as `run: API_ENV=local pnpm dev`, or in the repo's own env file.

**`1 uncommitted change on …. Commit or use --stash.`**
Commit the change, or add `--stash`. Stand prints a `git … stash apply` command for each repo it stashes. Go back to the original branch before running it. The stash stays in `git stash list` until you drop it.

**`no branch "…" in any selected repo`**
Check the spelling with `stand switch acme <Tab>`. Nothing was switched.

**`diverged (2 ahead, 3 behind), left alone`**
Your branch and its upstream both have new commits. Stand never rebases or force-updates, so merge or rebase that repo yourself.

**Docker is paused, not running or denies permission**
Stand shows the reason. Fix Docker and run the command again. Repos that don't use Compose still work.

**`Repos are on different branches`**
This is only a reminder. If a repo always follows its own branches, set [`branchWarning: false`](docs/configuration.md#repos) on it.

**A Compose service is still running after `stand down acme`**
Stand leaves containers it didn't start. Name the service to stop it anyway: `stand down acme api:db`.

## Develop

[AGENTS.md](AGENTS.md) covers the rules to keep when changing Stand, for people and agents alike.

```sh
pnpm typecheck
pnpm test
```

Tests use disposable worktrees, local bare remotes, temporary config and isolated state. The systemd tests use uniquely named transient units and skip when there is no user manager. Compose tests use a fake Docker.
