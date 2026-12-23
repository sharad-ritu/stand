# Configuration

Stand reads `~/.config/stand/stand.yaml`. It honors `XDG_CONFIG_HOME`, and `STAND_CONFIG` names a different file. Make that an absolute path if you use Stand from different folders.

Keep the file private, and only put commands and Compose files in it that you trust. Stand runs them.

After a change, run `stand list acme` to see how Stand read it and `stand doctor acme` to check it.

## Example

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
      mobile:
        base: main
        branchWarning: false
    presets:
      billing:
        api: [db, server]
        web: [dev]
```

This assumes that `compose.yaml` defines a `db` service.

## Clients

| Setting | Meaning |
| --- | --- |
| `root` | Required. The folder that holds the client's repos. A relative path starts at the config file's folder. |
| `repos` | Required. The client's repos, by the names you want to type. |
| `presets` | Named sets of services. |

Names can use letters, digits, `-` and `_`.

## Repos

| Setting | Default | Meaning |
| --- | --- | --- |
| `base` | Required | The branch `switch --base` returns to and `update` merges from. Usually the default branch on origin. Stand doesn't detect it or notice when it changes. |
| `path` | The repo's name | Its folder, relative to `root`. It must be the root of a Git worktree, and no two repos can share one. |
| `services` | None | Commands to run in the background. |
| `compose` | None | `true` for `docker-compose.yaml`, or a path relative to the repo. |
| `up` | Every service | The services that start when you don't name any. Use `[]` to start none by default. |
| `branchWarning` | `true` | `status` warns when a client's repos are on different non-base branches. Set `false` on a repo that follows its own branches, such as a mobile app. Its branch is still shown. |
| `migrations` | Common folders | Globs for migration files, used by [`stand check`](reference.md#migrations). |
| `checks` | None | Status commands for [`stand check --checks`](reference.md#your-own-checks). |

A repo with only a `base` is fine. Stand then manages its branches and starts nothing.

## Services

```yaml
services:
  server: { run: pnpm dev, port: 3000 }
  worker: { run: pnpm worker }
```

- `run` is a shell command. It runs in the repo with the tool versions the repo pins with mise.
- `port` is optional, from 1 through 65535. Stand waits for it to open, and won't start the service if something else is using it. Without a port, Stand can only check that the process stays alive.

If a dev server moves to another port when its own is taken, turn that off, for example with Vite's `--strictPort`. Otherwise Stand waits on the wrong port.

## Compose services

Stand reads service names and simple published ports from the Compose file on the current branch. Docker Compose handles everything else. Don't list these services under `services`. Use their names directly in `up`, presets and commands.

A missing or invalid Compose file is reported for that repo only. It doesn't block Git commands, `stand path` or another repo's services.

## Presets

A preset names a set of services across repos:

```yaml
presets:
  billing:
    api: [db, server]
    web: [dev]
```

Use it with `up`, `down`, `restart` and `logs`, as in `stand up acme billing`. With Git commands it stands for its repos, so `stand sync acme billing` syncs `api` and `web`. A preset can't share a name with a repo. You can also save one from the picker by pressing S.
