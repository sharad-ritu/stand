# Stand

Stand is a Linux CLI for switching Git branches and running development services across a client's repositories. Use it from any directory.

```sh
stand status acme
stand switch acme feat/invoices --dry-run
stand switch acme feat/invoices
stand check acme feat/invoices --into main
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

For `stand cd` and completion, add `eval "$(stand shell-init zsh)"` to `~/.zshrc` after `compinit`. Completion suggests clients, repos, presets, services and branches, including branches seen on origin at the last fetch. Type `-` first for options. Other shells can use `cd "$(stand path acme api)"`.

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
- Each repo needs a `base`, the branch that `switch --base` returns to and `update` merges from. This is usually the default branch on origin. Stand does not detect it or notice when it changes. Services are optional. A `run` command runs in that repo. Its optional TCP port must be an integer from 1 through 65535.
- `status` warns when a client's repos are on different non-base branches. Set `branchWarning: false` on a repo that follows its own branches, such as a mobile app, to leave it out of that comparison. Its branch is still shown.
- Use `compose: true` for `docker-compose.yaml` or specify a path relative to the repo. The example assumes the Compose file defines `db`. Stand discovers names and simple published ports from the YAML on the current branch. Docker Compose handles the actual project configuration.
- Omit `up` to start every defined service by default. Use `up: []` for explicit starts only. Presets group nonempty service lists across repos.

`stand list` shows the configured base of each repo, and `stand status` shows the branch that is checked out.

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
stand st acme                            # shortcut for status
stand switch acme feat/invoices --sync --install
stand sync acme api web --install
stand update acme api                    # merge origin/<base> into the current branch
```

- Switch prefers a local branch. For a missing local branch it queries `origin` and creates a tracking branch if found. A dry run can contact the remote but never fetches refs, stashes or checks out files.
- Client-wide fallback to base requires a match somewhere. Explicitly picked repos must all have the requested branch. Failed remote checks and fetches block the switch. A repo with no origin uses local branches only.
- Stand checks worktree conflicts, in-progress Git operations and dirty repos before switching. It fetches the required remote branches before the first checkout. Fetches can update remote-tracking refs even if another fetch fails.
- `--stash` includes untracked files. Stand leaves each stash in place and prints a recovery command with its exact commit ID. Review the destination branch before applying it. If a checkout fails, inspect the results and `stand status`. Earlier changes remain, and Stand skips later repos. A failed hook can leave a checkout on the new branch.
- `switch --sync` syncs after every checkout succeeds, including repos already on the destination branch. Add `--install` to install once per changed lockfile, comparing the original and final commits. A failed sync leaves completed checkouts in place and skips automatic installs for the whole switch.
- `update` fetches the configured base from origin and merges it into the current branch. It can create a merge commit on a feature branch. On the base itself it only fast-forwards. Each repo is independent. Dirty or detached checkouts, Git operations in progress and conflicts detected by `git merge-tree --write-tree` block that repo.
- Both `sync` and `update` report changed lockfiles. Add `--install` to run the matching installers after successful updates.
- Sync fetches and prunes origin, then fast-forwards clean branches that are only behind. It leaves detached HEADs, branches without upstreams, dirty branches needing updates and diverged histories alone. A failed fetch, unsafe update or missing upstream ref returns a failure. Sync handles each repo independently.

## Install dependencies

```sh
stand install acme --dry-run                # list commands and directories
stand install acme                          # all repos
stand install acme web                      # only web
stand switch acme feat/invoices --install   # only changed lockfiles
```

Stand runs the matching command in each tracked lockfile's directory, including nested services. It recognizes `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock` and `pubspec.lock` for pnpm, npm, Yarn and Flutter respectively. Repos without supported lockfiles are skipped. Installers run through `mise exec`, so each one uses the tool versions its directory pins. Without mise they use your PATH. Installers can run project scripts, so use these commands on trusted branches.

With `--install`, all checkouts must succeed before installation starts. Stand skips unchanged repos and deleted lockfiles. Switching to the branch you're already on won't repeat an install. Use `stand install` to retry. An install failure returns a nonzero exit code and leaves completed checkouts in place. With `--json`, installer output goes to stderr.

## Check whether a feature is included

```sh
stand check acme feat/invoices                 # in each repo's current HEAD
stand check acme api web feat/invoices --into main
stand check acme feat/invoices --into release --checks --json
```

Check is read-only and never fetches. Run `stand sync` or `git fetch` first if you need current origin refs. Stand checks the local branch and `origin/<feature>` separately. With `--into`, Stand uses the local target branch and falls back to `origin/<target>`. It also reports the target's distance from its upstream and when the repo last fetched. Each repo gets one status, the worst of its feature refs:

| Status | Meaning |
| --- | --- |
| `included` | Every feature commit is reachable from the target. This is the only verified status. |
| `equivalent` | Every missing commit has a patch-identical commit in the target, as after a cherry-pick or rebase. Not proven. |
| `content-present` | The files the feature changed are identical in the target, as after a squash merge. Not proven. |
| `partial` | Some missing commits have equivalents in the target and others do not. |
| `missing` | The feature has commits the target lacks. |
| `no-branch` | Neither the local branch nor `origin/<feature>` exists. A merged and deleted branch looks the same. |
| `unknown` | The repo or target could not be read. See `error`. |

A squash merge followed by later edits to the same files reads as `missing`. Uncommitted changes never count toward inclusion. The report shows them, with each repo's ahead and missing commit counts.

When feature refs differ, the counts and migration files use the ref with the worse status, preferring local on a tie. The report names this ref. Migration signals list the files the feature adds or changes that match `migrations`, a list of globs per repo. By default Stand matches files under `migrations/`, `migration/`, `migrate/` or `alembic/versions/`. For an included feature, Stand measures from the merge commit or the repo's base branch. When it cannot tell where the feature started, as after a fast-forward merge, `since` is null. `missingInTarget` lists migration files that are absent from the target tree. A file in the tree does not mean the migration was applied.

To report applied migrations, CI or similar, add trusted read-only commands under the repo's `checks`. They run only with `--checks`, in the repo folder through `mise exec`, with a 30-second timeout. Exit 0 reports `pass`, exit 1 reports `fail`, and any other exit, timeout or missing tool reports `unknown`. Without `--checks` they show as `not-run`. Checks never change the Git verdict or the exit code.

```yaml
      api:
        base: main
        migrations: ["db/migrate/*.rb"]
        checks:
          ci: c=$(gh run list --commit "$STAND_TARGET_OID" --limit 1 --json conclusion --jq '.[0].conclusion') || exit 2; [ -n "$c" ] || exit 2; [ "$c" = success ]
          migrations: out=$(bin/rails db:migrate:status) || exit 2; ! printf '%s\n' "$out" | grep -q '^ *down'
```

Commands receive `STAND_CLIENT`, `STAND_REPO`, `STAND_FEATURE`, `STAND_FEATURE_OID`, `STAND_TARGET`, `STAND_TARGET_REF`, `STAND_TARGET_OID`, `STAND_STATUS` and `STAND_MIGRATIONS`, which holds the matching files, one per line. The first line of output becomes `detail`. A configured check has no way to verify anything beyond what its own command reports.

Check exits 0 when every selected repo is `included` or `no-branch` and at least one repo is `included`. Otherwise it exits 1.

## Services

Open the interactive picker in a terminal with `stand up acme -i`. It lists services by repo with their ports. It opens with the services you confirmed last time for that client, or with the preset or selector you pass.

```sh
stand up acme --interactive
stand up acme billing -i         # adjust the billing preset for this run
stand up acme api:db -i --build  # include db and rebuild selected Compose services
stand up acme -i --dry-run       # preview without saving or starting
stand up acme --from globex -i   # stop globex, then start your selection
```

Use ↑ and ↓ to move, Space to toggle, Enter to start and Esc or Ctrl+C to cancel. Press S and enter a new name to save the selection as a client preset before startup. Esc returns from naming to selection. Existing presets stay unchanged. The saved preset remains available even if startup fails. Reuse it with `up`, `down`, `restart` or `logs`.

### Switch between clients

Two clients often use the same ports, so only one can run at a time. `--from` stops one client and starts another in a single command:

```sh
stand up acme --from globex --dry-run   # show what would stop and start
stand up acme --from globex             # do it
```

Stand first checks that acme can start once globex's ports are free. If something else blocks it, or you cancel the picker, globex keeps running. Otherwise Stand stops what `stand down globex` would stop, checks again and starts acme. If globex can't be fully stopped, acme is not started. If acme fails after that, globex stays stopped.

### Direct service selection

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
- `up` runs `docker compose up` for each repo first, including any builds. Run services then start once the Compose services selected in the same repo are ready, have failed or have timed out. They don't wait for another repo's containers to become ready.
- Stand waits for readiness, including on a repeated `up`. The default timeout is 120 seconds for each service, counted from when it starts. A timeout returns a failure and leaves the process available for debugging. An active unit with a closed port shows as `not-listening`. Use `logs` to investigate and `down` to stop it.
- `up --build` uses `docker compose up -d --build` for selected Compose services, even when already running. Compose can recreate containers, including dependencies. Run services keep their usual startup behavior. Use `--dry-run` to preview the selection.
- By default Compose starts selected services with their dependencies using `--no-recreate` to preserve existing containers. Recreate explicitly with Docker Compose when changing container definitions. Stand checks container state, available health checks and simple published TCP ports on selected services. It tracks newly running containers by project, service and ID, including newly started dependencies. It never issues a whole-project stop.
- A bare `down acme` or `down acme api` stops the selected Stand units and recorded containers. **Naming a service explicitly**, including through a preset, authorizes stopping that service even if it was started independently. Dependencies outside that selection keep running. Bare restart uses the running Stand services per repo, or the configured defaults when none are running.
- `down --all` is global to the Stand state directory. It checks recorded systemd invocation IDs and Compose container identities, including those from repos since removed from the config. It leaves replaced units and containers alone. Services from older versions without ownership records need an explicit stop. Do not share a state directory between independent setups.
- Compose ownership compares project snapshots from before and after startup. Avoid concurrent starts in the same Compose project. Stand verifies the full container ID and start time before stopping a recorded container, so a manual restart ends ownership. Missing Docker access or unavailable logs are reported as errors.

## Use from scripts and agents

```sh
stand doctor acme --json
stand switch acme feat/invoices --dry-run --json
stand up acme billing --dry-run --json
stand status acme --json
stand check acme feat/invoices --into main --json
```

`status --json` retains the original array of clients. Inspect each repo's `exists`, `serviceError` and service states. Status is a snapshot and can succeed with unhealthy services. Use doctor for a pass/fail setup check.

`list`, `doctor`, `switch`, `install`, `sync`, `update`, `check` and `up` accept `--json` and emit a single object with `command`, `ok` and `items`. `check` adds `feature` and `into`. Each of its items has `status`, `verified`, `worktree`, `target`, `feature.local`, `feature.remote`, `feature.localVsRemote`, `migrations`, `checks`, `lastFetch`, `notes` and an optional `error`. Switch, install and up offer `--dry-run` and report `dryRun`. `up --from` adds `from`, with the client and its running services that Stand stops. Restart supports `--timeout` only. Switch results include `stashOid` when work was saved. Usage errors return `{"ok":false,"error":"…"}` in JSON mode. Check the exit code as well. Zero means success, one signals an operational failure, and two indicates invalid usage or configuration. Logs can propagate the underlying command's exit code.

## Develop

```sh
pnpm typecheck
pnpm test
```

Tests use disposable worktrees, local bare remotes, temporary config and isolated state. The systemd integration suite uses uniquely named transient units and skips when a user manager is unavailable. Compose tests use controlled Docker fixtures.
