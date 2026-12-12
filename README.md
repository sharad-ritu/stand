# Stand

Stand is a Linux CLI for switching Git branches and running development services across a client's repositories. Use it from any directory.

```sh
stand status acme
stand switch acme feat/invoices --dry-run
stand switch acme feat/invoices
stand up acme billing
stand logs acme api:server -n 100 --no-follow
stand down acme billing
stand switch acme --base
```

## Install

Use Git, mise, Node 26 and pnpm. Run the following from this checkout with `~/.local/bin` on your PATH. The launcher uses Node 26 even when the current repository pins another version.

```sh
mise install node@26
pnpm install --frozen-lockfile
mkdir -p ~/.local/bin ~/.config/stand
ln -s "$PWD/bin/stand" ~/.local/bin/stand
stand help
```

For `stand cd` and completion, add `eval "$(stand shell-init zsh)"` to `~/.zshrc` after `compinit`. Other shells can use `cd "$(stand path acme api)"`.

## Configure

Create `~/.config/stand/stand.yaml`. Stand honors `XDG_CONFIG_HOME` and an explicit `STAND_CONFIG` filename. Use an absolute override when invoking Stand from different directories. Keep this file private and use trusted commands and Compose files.

```yaml
clients:
  acme:
    root: ~/work/acme
    repos:
      api:
        base: main
        compose: compose.yaml
        services:
          server: { run: pnpm dev, port: 3000 }
          worker: { run: pnpm worker }
        up: [db, server]
      web:
        path: frontend
        base: develop
        services:
          dev: { run: pnpm dev, port: 5173 }
      docs:
        base: main
    presets:
      billing:
        api: [db, server]
        web: [dev]
```

- Relative client roots start at the config directory. Each repo defaults to a folder of the same name under its root. Point each path at a distinct Git worktree root.
- Each repo needs a base branch. Services are optional. A `run` command runs in that repo. Its optional TCP port must be an integer from 1 through 65535.
- Use `compose: true` for `docker-compose.yaml` or specify a path relative to the repo. The example assumes the Compose file defines `db`. Stand discovers names and simple published ports from the YAML on the current branch. Docker Compose handles the actual project configuration.
- Omit `up` to start every defined service by default. Use `up: []` for explicit starts only. Presets group nonempty service lists across repos.

Run `stand list acme` to inspect the selections and `stand doctor acme` to check the worktrees and required tools. Doctor checks the systemd user manager and mise for run services, and Docker access and Compose configuration for Compose repos. It neither starts services nor changes branches.

## Select a scope

An explicit client wins. Otherwise Stand infers the client from the most specific containing repo or client directory. Inside a client, `stand up api:db,server web:dev` and `stand up billing` select the same services in the example. A bare repo and a service subset for that same repo cannot be combined.

Outside any client, bare `stand`, `status`, `list`, `doctor` and `sync` cover all clients. **Bare `stand sync` can update multiple repos.** A supplied unknown name is an error. Switch, service commands and path lookup require a named or inferred client, except for `down --all`.

Git commands take repo names or the repos in a preset. Use `repo:service` only for service commands. A missing or invalid Compose file is reported in the affected repo. It does not block Git commands, path lookup or another repo's services.

## Git behavior

```sh
stand switch acme api feat/invoices       # require this branch in api
stand switch acme feat/invoices --stash   # client-wide, stash where needed
stand switch acme web --base              # restore just web to develop
stand sync acme api web
```

- Switch prefers a local branch. For a missing local branch it queries `origin` and creates a tracking branch if found. A dry run can contact the remote but never fetches refs, stashes or checks out files.
- Client-wide fallback to base requires a match somewhere. Explicitly picked repos must all have the requested branch. Failed remote checks and fetches block the switch. A repo with no origin uses local branches only.
- Stand checks worktree conflicts, in-progress Git operations and dirty repos before switching. It fetches the required remote branches before the first checkout. Fetches can update remote-tracking refs even if another fetch fails.
- `--stash` includes untracked files. Stand leaves each stash in place and prints a recovery command with its exact commit ID. Review the destination branch before applying it. If a checkout fails, inspect the results and `stand status`. Earlier changes remain, and Stand skips later repos. A failed hook can leave a checkout on the new branch.
- Sync fetches and prunes origin, then fast-forwards clean branches that are only behind. It leaves detached HEADs, branches without upstreams, dirty branches needing updates and diverged histories alone. A failed fetch, unsafe update or missing upstream ref returns a failure. Sync handles each repo independently.

## Services

```sh
stand up acme api:db web:dev --dry-run
stand up acme api:server --timeout 30
stand restart acme api
stand logs acme web:dev
stand down acme api:server
stand down --all
```

Run services use transient systemd user units and `mise exec` in each repo. Logs live under `$XDG_STATE_HOME/stand/logs` (default `~/.local/state/stand/logs`). Stand checks configured ports on IPv4 and IPv6 loopback. A TCP connection confirms a listener. Application health may require a separate check. Without a port, Stand can only check process liveness.

- `up` plans the full selection first. A known blocker such as a busy port prevents any start. A dry run inspects ports and backend state without starting services, rotating logs or writing ownership records. Runtime failures can still leave some services running.
- Stand waits for readiness, including on a repeated `up`. The default timeout is 120 seconds. A timeout returns a failure and leaves the process available for debugging. An active unit with a closed port shows as `not-listening`. Use `logs` to investigate and `down` to stop it.
- Compose starts selected services with their dependencies using `--no-recreate` to preserve existing containers. Recreate explicitly with Docker Compose when changing container definitions. Stand checks container state, available health checks and simple published TCP ports on selected services. It tracks newly running containers by project, service and ID, including newly started dependencies. It never issues a whole-project stop.
- A bare `down acme` or `down acme api` stops the selected Stand units and recorded containers. **Naming a service explicitly**, including through a preset, authorizes stopping that service even if it was started independently. Dependencies outside that selection keep running. Bare restart uses the running Stand services per repo, or the configured defaults when none are running.
- `down --all` is global to the Stand state directory. It checks recorded systemd invocation IDs and Compose container identities, including those from repos since removed from the config. It leaves replaced units and containers alone. Services from older versions without ownership records need an explicit stop. Do not share a state directory between independent setups.
- Compose ownership compares project snapshots from before and after startup. Avoid concurrent starts in the same Compose project. Stand verifies the full container ID and start time before stopping a recorded container, so a manual restart ends ownership. Missing Docker access or unavailable logs are reported as errors.

## Use from scripts and agents

```sh
stand doctor acme --json
stand switch acme feat/invoices --dry-run --json
stand up acme billing --dry-run --json
stand status acme --json
```

`status --json` retains the original array of clients. Inspect each repo's `exists`, `serviceError` and service states. Status is a snapshot and can succeed with unhealthy services. Use doctor for a pass/fail setup check.

`list`, `doctor`, `switch`, `sync` and `up` accept `--json` and emit a single object with `command`, `ok` and `items`. Only switch and up offer `--dry-run` and report `dryRun`. Restart supports `--timeout` only. Switch results include `stashOid` when work was saved. Usage errors return `{"ok":false,"error":"…"}` in JSON mode. Check the exit code as well. Zero means success, one signals an operational failure, and two indicates invalid usage or configuration. Logs can propagate the underlying command's exit code.

## Develop

```sh
pnpm typecheck
pnpm test
```

Tests use disposable worktrees, local bare remotes, temporary config and isolated state. The systemd integration suite uses uniquely named transient units and skips when a user manager is unavailable. Compose tests use controlled Docker fixtures.
