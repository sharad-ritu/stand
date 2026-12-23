# Install Stand for a user

This guide is for a coding agent setting up Stand on a user's own machine. The result is a working `stand` command and a `stand.yaml` that describes the user's clients, repos and dev services. If you are setting it up by hand, follow the [README](README.md#set-up).

Three rules hold throughout:

- **Ask before changing the user's files.** Show the exact change to `stand.yaml` or a shell startup file, and wait for a yes. Leave `git status` in the user's project repos as you found it.
- **Keep secrets out.** You can read `.env.example` in full. From a real `.env`, take only names and the port: `grep -oE '^[A-Za-z0-9_]+=' .env; grep -E '^PORT=' .env`. `stand.yaml` holds commands and ports, never credentials.
- **Preview only.** Use `--dry-run` with `stand up`. Start real services only if the user says so in step 6.

## 1. Check the machine

Stand needs Linux with a systemd user session, Git and [mise](https://mise.jdx.dev/getting-started.html). Docker with Compose is needed only if the user's repos use it.

```sh
uname -s
systemctl --user show --property=Version
git --version; mise --version
docker compose version && docker info --format '{{.ServerVersion}}'   # only if repos use Compose
command -v stand; ls ~/.config/stand
```

On macOS, or Linux without a systemd user session, stop and tell the user that Stand can't run their services there. If a tool is missing, tell the user what to install and let them choose how.

If `stand` or its config already exists, this is an update. Keep both and only add what is missing.

**Done when** every needed tool answers, and you know whether this is a new setup.

## 2. Install the command

The checkout is the installation, so it has to stay where it is. If you haven't cloned Stand yet, ask the user where to keep it and suggest `~/.local/share/stand`.

Run the commands under [Install](README.md#1-install) in the README from that checkout. If pnpm is missing, use `mise exec node@26 pnpm@latest -- pnpm install --frozen-lockfile` for that line. Skip the `ln` line if the link already points to this checkout. Mise may suggest `mise use node`; ignore that, since the launcher picks Node 26 itself. If `~/.local/bin` is not on the user's PATH, add it to the shell change in step 5.

**Done when** `~/.local/bin/stand help` prints the command list.

## 3. Learn the user's projects

Ask the user:

- Which folders hold your client projects, and what should each client be called?
- For each client, what do you need running on a normal day?

Then look at every Git repo in those folders and note:

| Find | Where to look |
| --- | --- |
| Base branch | `git ls-remote --symref origin HEAD`, not the branch that is checked out |
| Dev command | `package.json` scripts, `Makefile`, `Procfile` or the repo's README |
| Port, if it listens on one | The dev script, the dev server's config, or `PORT` in `.env.example` or `.env` |
| Compose file | `compose.yaml` or `docker-compose.yaml` in the repo root |
| Which backends a frontend needs | API URLs in its config, matched to the ports you found |

Check that each dev command's tool resolves in its repo. Stand finds tools through mise and the PATH it is started with, so shell functions and aliases, such as nvm's, don't count:

```sh
cd <repo> && mise exec -- sh -c 'command -v pnpm'
```

If that prints nothing, ask the user whether to install the tool for all projects, as with `mise use -g pnpm`, or only for this service, with `run: mise exec pnpm@12 -- pnpm dev`.

One repo can hold several services, as in a monorepo. A repo with nothing to run still belongs in the config, because Stand switches its branches too.

**Done when** each repo has a base branch, and each service has a command that resolves and a port if it listens on one. Turn anything you couldn't find into a question for the user.

## 4. Write the config

Read [docs/configuration.md](docs/configuration.md), then draft `~/.config/stand/stand.yaml`. These choices matter most:

- Give clients and repos short names, because they are typed all day. Use `path` when the folder is longer: `api: { path: globex-api, … }`.
- Use `up` to list what the user needs on a normal day. Leave the rest to be started by name.
- Add a preset for each frontend that needs a different set of services from those defaults.
- Make dev servers fail when their port is taken, for example with Vite's `--strictPort`. Otherwise they move to another port and Stand waits on the wrong one. Through a package script that is `pnpm dev --strictPort` or `npm run dev -- --strictPort`.
- Two clients can share a port. Stand moves between them with `stand up <client> --from <other client>`.

Show the user the whole draft along with your open questions, and save it once they approve. If a config already exists, show only your additions, and back it up before editing.

**Done when** the approved file is saved and `stand list` shows every client without errors. In captured output, use `stand list --json` to see each repo's default services under `up`.

## 5. Offer completion

For zsh, offer the line under [Turn on completion](README.md#4-turn-on-completion) in the README. Add it once the user agrees. For other shells, skip this step.

**Done when** the line works in a new shell, or the user declined.

## 6. Verify

For each client, run:

```sh
stand doctor <client>
stand up <client> --dry-run
stand install <client> --dry-run
```

Fix what `doctor` reports, or explain it if only the user can. A blocked port usually means the service is already running outside Stand, so tell the user which process holds it. If a repo has no installed dependencies, offer to run `stand install <client> <repo>`. For a repo without a lockfile, ask the user how they install it.

Then ask whether to start something for real, and whether to leave it running. If yes, run `stand up <client>`, or `stand up <client> <repo>:<service>` for part of it, and then `stand status <client>`. If a service fails, use [Troubleshooting](README.md#troubleshooting).

**Done when** `doctor` passes for every client, or the user knows what is left.

## 7. Hand over

Tell the user:

- Which files you created or changed, and where the checkout is
- Anything you couldn't confirm, such as a guessed port
- The four commands they will use most, with their own names filled in: `stand up`, `stand down`, `stand switch … --sync --install` and `stand status`

To update Stand later, run `git pull` and `pnpm install --frozen-lockfile` in the checkout.
