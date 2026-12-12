# stand

Switch branches and start services across each client's repos, from any folder.

```sh
stand                                            # status of every client
stand switch nexttherapist feat/practitioner     # all repos; repos without the branch go to base
stand switch eacademy backend feat/vouchers      # just one repo
stand switch eacademy --base                     # everything back to its base branch
stand up eacademy mono:school backend:ea_hr      # only these services
stand up eacademy accounting                     # a preset from the config
stand logs nexttherapist backend
stand down eacademy                              # or: stand down --all
stand sync                                       # fetch, fast-forward clean repos that are behind
stand cd eacademy mono
```

Inside a client's folder you can leave out the client name. `stand help` lists every command and option.

## Setup

- `~/.local/bin/stand` links to `bin/stand`, which runs `src/cli.ts` with Node 26 through mise.
- Config lives at `~/.config/stand/stand.yaml` (override with `STAND_CONFIG`). Comments at its top explain each key.
- For `stand cd` and tab completion, add to `~/.zshrc`: `eval "$(stand shell-init zsh)"`

## How it works

- **switch** checks every picked repo first and changes nothing if one would lose uncommitted work (`--stash` stashes instead). It fetches the branch from origin, so branches pushed elsewhere are found. It warns when a lockfile changed.
- **up** runs each service as a systemd user unit (`stand-<client>-<repo>-<service>`) through `mise exec`, so each repo gets its own Node version and services survive closing the terminal. It refuses a busy port and names who holds it, then waits for the port to open. Logs go to `~/.local/state/stand/logs/`.
- **compose** repos start with `docker compose up -d <services>`; services and ports are read from the compose file.

## Develop

```sh
pnpm install
pnpm typecheck
pnpm test        # end-to-end against throwaway repos; starts real systemd user units
```
