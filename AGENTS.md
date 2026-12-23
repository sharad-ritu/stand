# Working on Stand

This file is for changing Stand itself. To set Stand up for a user, follow [INSTALL.md](INSTALL.md).

Stand is TypeScript that Node 26 runs directly, with no build step. `~/.local/bin/stand` usually links to this checkout, so **every saved edit is live for the user at once**.

## Safety

The user's real clients are often running while you work.

- Try things out with `STAND_CONFIG` and `XDG_STATE_HOME` pointing into a temporary folder. `test/fixture.ts` shows how.
- Against the real config, use only read-only commands and `--dry-run`.
- Use `acme` and `globex` in code, docs, tests and commits. Real client names stay in the user's config.

## Behavior to preserve

- **Plan, then act.** `up` and `switch` check the whole selection first. One blocked item means nothing changes.
- **Stop only what Stand started**, unless the user names the service. Ownership is a systemd invocation ID, or a container ID with its start time. See `src/ownership.ts`.
- **Unknown is not stopped.** When Git, Docker or systemd can't answer, report that.
- **Never print `run` commands** in plans or JSON. They can hold secrets.
- With `--json`, stdout carries exactly one JSON document. Everything else goes to stderr.
- Commands that belong to a repo run through `mise exec --`, because Stand's own process is on Node 26.

## Tests

Run `pnpm typecheck` and `pnpm test`. The tests use real Git and systemd user units, with a fake Docker in `test/services.test.ts`. The suite takes about a minute.

Give each bug fix a test that fails without it.

## Docs

A change in behavior updates these in the same commit:

- `HELP` and the `flags` table in `src/cli.ts`. Completion reads `flags`.
- `docs/configuration.md` for settings, and `docs/reference.md` for exact behavior
- `README.md` only for setup, everyday use and troubleshooting
