# Reference

The exact behavior of each command. For setup, everyday use and troubleshooting, see the [README](../README.md). Examples use the config in [Configuration](configuration.md#example).

- [Choosing clients, repos and services](#choosing-clients-repos-and-services)
- [switch](#switch), [sync](#sync), [update](#update), [install](#install)
- [up](#up), [down and restart](#down-and-restart), [logs, status and doctor](#logs-status-and-doctor)
- [check](#check)
- [Scripts and agents](#scripts-and-agents)

## Choosing clients, repos and services

```sh
stand <command> [client] [picks...]
```

An explicit client wins. Otherwise Stand uses the client whose folder you are in, preferring the most specific match. Outside any client:

- `status`, `list`, `doctor` and `sync` cover all clients. **A bare `stand sync` can update many repos.**
- Other commands need a client, except `down --all`.

| Pick | Example | Meaning |
| --- | --- | --- |
| Repo | `api` | For Git commands, the repo. For `up`, its default services. For `down`, `restart` and `logs`, see below. |
| Service | `api:db,server` | Exactly these services. Only for `up`, `down`, `restart` and `logs`. |
| Preset | `billing` | Its services, or its repos for Git commands. |

You can't combine a bare repo with services of that same repo. An unknown name is an error.

## switch

```sh
stand switch acme feat/invoices             # all repos, base branch where it doesn't exist
stand switch acme api feat/invoices         # require this branch in api
stand switch acme web --base                # just web, back to its base
stand switch acme feat/invoices --stash     # stash where needed
stand switch acme feat/invoices --sync --install
```

- **Finding the branch:** Stand prefers a local branch. If there is none, it asks `origin` and creates a tracking branch. A repo without an origin uses local branches only.
- **Falling back to base:** this happens only when you name no repos, and only if at least one repo has the branch.
- **All or nothing:** before the first checkout, Stand checks every repo for uncommitted changes, unfinished Git operations and branches checked out in another worktree, then fetches the remote branches it needs. Any failure blocks the whole switch. Fetches that succeeded can still have updated remote-tracking refs.
- **If a checkout fails anyway,** Stand keeps the earlier switches and skips the remaining repos. A failed hook can leave a repo on the new branch. Check `stand status`.
- **`--stash`** includes untracked files. Stand leaves each stash in place and prints a command with its commit ID to restore it.
- **`--sync`** runs [sync](#sync) once every checkout succeeds, including in repos that were already on the branch.
- **`--install`** installs once per lockfile that changed between the original and final commits. If a checkout or sync fails, nothing is installed.
- **`--dry-run`** can contact the remote but never fetches, stashes or checks out.

## sync

Fetches and prunes origin, then fast-forwards clean branches that are only behind. It leaves these alone:

- Detached checkouts and branches without an upstream
- Branches that are behind and have uncommitted changes
- Branches that have diverged from their upstream

A failed fetch, a missing upstream branch or an update that isn't safe counts as a failure, and so does a repo without an origin. Each repo is handled independently. Changed lockfiles are reported, and `--install` runs their installers.

## update

Fetches the configured base branch from origin and merges it into the current branch. This can create a merge commit. On the base branch itself it only fast-forwards.

Each repo is independent. Uncommitted changes, a detached checkout, an unfinished Git operation or a merge that would conflict blocks that repo and leaves it unchanged. Changed lockfiles are handled as in [sync](#sync).

## install

```sh
stand install acme --dry-run   # list commands and folders
stand install acme web         # only web
```

Runs the installer in the folder of each tracked lockfile, including nested ones:

| Lockfile | Command |
| --- | --- |
| `pnpm-lock.yaml` | `pnpm install` |
| `package-lock.json` | `npm install` |
| `yarn.lock` | `yarn install` |
| `pubspec.lock` | `flutter pub get` |

Installers run through `mise exec`, so each uses the tool versions its folder pins. Without mise they use your PATH. They can run project scripts, so use this on branches you trust.

With `--install` on another command, only changed lockfiles count, and deleted ones are skipped. Switching to the branch you are already on doesn't repeat an install, so use `stand install` to retry. A failed install returns a nonzero exit code and leaves the checkouts in place.

## up

```sh
stand up acme api:db web:dev --dry-run
stand up acme api:server --timeout 300
stand up acme api:db --build
```

### What happens

1. Stand plans the whole selection. If anything is blocked, such as by a busy port, nothing starts.
2. It runs `docker compose up` for each repo in turn, including any builds.
3. A repo's run services start once its selected Compose services are ready, have failed or have timed out. They don't wait for another repo's containers to become ready.
4. Stand waits until every service is ready, for up to `--timeout` seconds each. The default is 120. This also applies to services that were already running.

A failure at runtime can leave some services running. A service that times out keeps running so that you can look into it.

### When a service is ready

| Service | Ready when |
| --- | --- |
| Run service with a `port` | Its own process accepts connections on that port, on IPv4 or IPv6 localhost |
| Run service without a `port` | It is still alive after two seconds |
| Compose service | Its container is running, its health check passes if it has one, and its published TCP ports are open |

An open port doesn't prove that the application is healthy.

### Run services

They run as transient systemd user units, through `mise exec` in the repo. Logs are in `~/.local/state/stand/logs`, or under `XDG_STATE_HOME` if you set it. The previous run's log is kept with a `.1` suffix.

### Compose services

- Compose also starts the dependencies of the services you select.
- Existing containers are kept as they are. After changing a container's definition, recreate it with Docker Compose.
- `--build` rebuilds the selected services, even when they are already running. Compose can then recreate containers, including dependencies.

### The picker

`stand up acme -i` opens with the services you last confirmed for that client, or with the picks you pass. Canceling or using `--dry-run` doesn't change what it remembers.

| Key | Action |
| --- | --- |
| ↑ ↓ | Move |
| Space | Select or clear |
| Enter | Start |
| S | Name the selection, save it as a preset and start |
| Esc, Ctrl+C | Cancel. While naming, Esc goes back. |

An existing preset is never overwritten. A new one is kept even if startup fails.

### `--from`

`stand up acme --from globex` does the following:

1. Checks that acme can start once globex's ports are free. If not, or if you cancel the picker, globex keeps running.
2. Stops what `stand down globex` would stop. If that fails, acme is not started, but some of globex may already be stopped.
3. Checks again and starts acme. If acme fails now, globex stays stopped.

## down and restart

```sh
stand down acme            # what Stand started for acme
stand down acme api:db     # this service, whoever started it
stand down --all           # everything Stand started, for every client
stand restart acme api
```

- **A client or repo** stops its Stand services and the containers Stand started, including dependencies. Other containers keep running and are listed.
- **A named service** is stopped even if Stand didn't start it. This includes services named through a preset. Its dependencies keep running.
- **`--all`** also covers repos you have since removed from the config.
- **`restart`** on a client or repo restarts what Stand is running there, or starts the defaults if nothing is. Named services restart as named. It takes `--timeout`.

### How Stand knows what it started

Stand records each systemd unit and container it starts, and checks that it is still the same one before stopping it. If you restart a container yourself, it is no longer Stand's. Stand never stops a whole Compose project.

To find new containers, it compares the project before and after startup, so avoid starting the same Compose project from elsewhere at the same moment. Records are kept in `~/.local/state/stand`. Don't share that folder between separate setups.

## logs, status and doctor

- **`logs`** follows the running services you select, or the defaults if none are running. `-n` sets how many earlier lines to show, 50 by default. `--no-follow` prints and exits.
- **`status`** is a snapshot. It succeeds even when services are unhealthy.
- **`doctor`** passes or fails. It checks that repos exist, and that systemd, mise, Docker and the Compose files work where they are needed. It starts nothing and changes no branches.

## check

```sh
stand check acme feat/invoices                 # in each repo's current HEAD
stand check acme api web feat/invoices --into main
stand check acme feat/invoices --into release --checks --json
```

Reports whether a feature branch is included in each repo's current commit, or in the branch given with `--into`. It is read-only and never fetches, so run `stand sync` first if you need the latest from origin.

Stand checks the local feature branch and `origin/<feature>` separately, and reports the worse result. With `--into`, it uses the local target branch, or `origin/<target>` if there is no local one.

| Status | Meaning |
| --- | --- |
| `included` | Every feature commit is in the target. This is the only verified status. |
| `equivalent` | Every missing commit has an identical patch in the target, as after a cherry-pick or rebase. Not proven. |
| `content-present` | The files the feature changed are identical in the target, as after a squash merge. Not proven. |
| `partial` | Some missing commits have an identical patch in the target and others don't. |
| `missing` | The feature has commits the target lacks. |
| `no-branch` | Neither the local branch nor `origin/<feature>` exists. A merged and deleted branch looks the same. |
| `unknown` | The repo or target could not be read. See `error`. |

A squash merge followed by later edits to the same files reads as `missing`. Uncommitted changes are shown but never count as included.

It exits 0 when at least one repo is `included` and the rest are `included` or `no-branch`. Otherwise it exits 1.

### Migrations

Stand lists the migration files the feature adds or changes, and those absent from the target (`missingInTarget`). A file being in the target doesn't mean that the migration was applied.

By default it looks in `migrations/`, `migration/`, `migrate/` and `alembic/versions/`. Set `migrations` on a repo to use your own globs.

When the local and origin feature branches differ, commit counts and migrations come from the one with the worse status, or the local one on a tie. The report names it. For an included feature, Stand measures from the merge commit or the repo's base branch. If it can't tell where the feature started, as after a fast-forward merge, `since` is null and migration files are unknown.

### Your own checks

Add read-only commands under a repo's `checks` to report things like CI results or applied migrations:

```yaml
      api:
        base: main
        migrations: ["db/migrate/*.rb"]
        checks:
          ci: c=$(gh run list --commit "$STAND_TARGET_OID" --limit 1 --json conclusion --jq '.[0].conclusion') || exit 2; [ -n "$c" ] || exit 2; [ "$c" = success ]
          migrations: out=$(bin/rails db:migrate:status) || exit 2; ! printf '%s\n' "$out" | grep -q '^ *down'
```

They run only with `--checks`, in the repo folder through `mise exec`, for up to 30 seconds.

| Exit code | Reported as |
| --- | --- |
| 0 | `pass` |
| 1 | `fail` |
| Anything else, a timeout or a missing tool | `unknown` |
| Without `--checks` | `not-run` |

The first line of output becomes `detail`. Checks never change the status or exit code of `stand check`.

Commands receive `STAND_CLIENT`, `STAND_REPO`, `STAND_FEATURE`, `STAND_FEATURE_OID`, `STAND_TARGET`, `STAND_TARGET_REF`, `STAND_TARGET_OID`, `STAND_STATUS` and `STAND_MIGRATIONS`. The last holds the migration files, one per line.

## Scripts and agents

```sh
stand doctor acme --json
stand switch acme feat/invoices --dry-run --json
stand up acme billing --dry-run --json
stand check acme feat/invoices --into main --json
```

`list`, `doctor`, `switch`, `install`, `sync`, `update`, `check` and `up` accept `--json` and print one object with `command`, `ok` and `items`. Progress and installer output go to stderr.

| Command | Also includes |
| --- | --- |
| `switch`, `install`, `up` | `dryRun`, true for a preview |
| `switch` | `stashOid` on an item whose changes were stashed |
| `up --from` | `from`, with the client and the running services Stand stops |
| `check` | `feature` and `into`. Items have `status`, `verified`, `worktree`, `target`, `feature.local`, `feature.remote`, `feature.localVsRemote`, `migrations`, `checks`, `lastFetch`, `notes` and an optional `error`. |

`status --json` is different: it prints an array of clients. Look at each repo's `exists`, `serviceError` and service states.

Always check the exit code:

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | The operation failed or was blocked |
| 2 | Invalid usage or configuration. With `--json`, prints `{"ok":false,"error":"…"}`. |
| 130 | The picker was canceled |

`logs` can also return the exit code of the command it runs.
