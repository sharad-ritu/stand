import { parseArgs } from "node:util";
import { type Client, type Config, type Pick, type Repo, loadConfig, locate, parsePicks, takeClient } from "./config.ts";
import { type RepoState, repoState, requireBranch, switchRepos, syncRepos } from "./git.ts";
import { run } from "./sh.ts";
import {
  activeUnits,
  down,
  downAll,
  formatServices,
  logs,
  repoServices,
  restart,
  targets,
  up,
} from "./services.ts";
import { UserError, bold, cyan, dim, red, table, tilde, warn, yellow } from "./ui.ts";

const HELP = `${bold("stand")} — switch branches and start services across a client's repos, from any folder.

${bold("Usage")}
  stand [status] [client] [repo...]          branch, changes and services for each repo
  stand switch <client> [repo...] <branch>   switch repos to a branch
  stand switch <client> [repo...] --base     switch repos back to their base branch
  stand sync [client] [repo...]              fetch, and fast-forward repos that are only behind
  stand up [client] [pick...]                start services in the background
  stand down [client] [pick...]              stop services (--all: everything stand started)
  stand restart [client] [pick...]           restart services
  stand logs [client] [pick...]              follow logs (-n 100, --no-follow)
  stand list [client]                        repos, services, ports and presets in the config
  stand cd [client] [repo]                   go to a repo (needs the shell function below)
  stand path [client] [repo]                 print a repo's folder

A ${bold("pick")} is a repo (${cyan("backend")}), named services (${cyan("backend:ea_hr,ea_account")}) or a preset (${cyan("accounting")}).
Inside a client's folder you can leave out the client name.

${bold("Examples")}
  stand switch nexttherapist feat/practitioner
  stand switch eacademy backend feat/journal-voucher
  stand up eacademy mono:school backend:ea_transit,ea_account
  stand down eacademy backend:ea_hr
  stand logs nexttherapist backend

${bold("Options")}
  --stash        stash uncommitted changes instead of refusing to switch
  --base         with switch: go back to each repo's base branch
  --all          with down: stop everything stand started, in every client
  --timeout N    with up/restart: seconds to wait for ports (default 120)
  -n N           with logs: lines of history to show (default 50)
  --no-follow    with logs: print and exit
  --json         with status: machine-readable output

${bold("Setup")}
  Config: ~/.config/stand/stand.yaml (or $STAND_CONFIG)
  Shell:  add  eval "$(stand shell-init zsh)"  to ~/.zshrc for stand cd and tab completion
`;

async function main(argv: string[]): Promise<number> {
  const { values: opt, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      stash: { type: "boolean" },
      base: { type: "boolean" },
      all: { type: "boolean" },
      json: { type: "boolean" },
      "no-follow": { type: "boolean" },
      lines: { type: "string", short: "n" },
      timeout: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd = "status", ...args] = positionals;
  if (opt.help || cmd === "help") {
    console.log(HELP);
    return 0;
  }
  if (cmd === "shell-init") {
    console.log(shellInit());
    return 0;
  }

  const cfg = loadConfig();
  const timeout = num(opt.timeout, 120, "--timeout");

  switch (cmd) {
    case "status": {
      const { client, rest } = takeClient(cfg, args, false);
      const clients = client ? [client] : [...cfg.clients.values()];
      const picks = client ? parsePicks(client, rest) : [];
      if (!client && rest.length) throw new UserError(`Unknown client "${rest[0]}". Clients: ${[...cfg.clients.keys()].join(", ")}`);
      return status(clients, picks, Boolean(opt.json));
    }
    case "list": {
      const { client } = takeClient(cfg, args, false);
      list(cfg, client);
      return 0;
    }
    case "switch": {
      const { client, rest } = takeClient(cfg, args, true);
      const branch = opt.base ? undefined : requireBranch(rest.at(-1));
      const repoTokens = opt.base ? rest : rest.slice(0, -1);
      const repos = pickRepos(client!, repoTokens);
      const done = await switchRepos(client!, repos, branch, {
        explicit: repoTokens.length > 0,
        stash: Boolean(opt.stash),
        toBase: Boolean(opt.base),
      });
      return done ? 0 : 1;
    }
    case "sync": {
      const { client, rest } = takeClient(cfg, args, false);
      const clients = client ? [client] : [...cfg.clients.values()];
      let good = true;
      for (const c of clients) {
        if (clients.length > 1) console.log(bold(c.name));
        good = (await syncRepos(pickRepos(c, client ? rest : []))) && good;
      }
      return good ? 0 : 1;
    }
    case "up": {
      const { client, rest } = takeClient(cfg, args, true);
      return (await up(cfg, targets(client!, parsePicks(client!, rest), "up"), timeout)) ? 0 : 1;
    }
    case "down": {
      if (opt.all) return (await downAll(cfg)) ? 0 : 1;
      const { client, rest } = takeClient(cfg, args, true);
      const picks = parsePicks(client!, rest);
      return (await down(targets(client!, picks, "all"), picks.some((p) => p.services))) ? 0 : 1;
    }
    case "restart": {
      const { client, rest } = takeClient(cfg, args, true);
      return (await restart(cfg, client!, parsePicks(client!, rest), timeout)) ? 0 : 1;
    }
    case "logs": {
      const { client, rest } = takeClient(cfg, args, true);
      return logs(client!, parsePicks(client!, rest), num(opt.lines, 50, "-n"), !opt["no-follow"]);
    }
    case "path":
    case "cd": {
      const { client, rest } = takeClient(cfg, args, true);
      if (rest.length > 1) throw new UserError("Name at most one repo");
      const repo = rest[0] ? pickRepos(client!, rest)[0]! : undefined;
      console.log(repo ? repo.path : client!.root);
      if (cmd === "cd") process.stderr.write(dim(`(add  eval "$(stand shell-init zsh)"  to ~/.zshrc so stand cd changes folder)\n`));
      return 0;
    }
    case "__complete":
      console.log((await complete(cfg, args)).join("\n"));
      return 0;
    default:
      throw new UserError(`Unknown command "${cmd}". Run stand help.`);
  }
}

function num(value: string | undefined, fallback: number, flag: string): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new UserError(`${flag} needs a positive whole number`);
  return n;
}

/** Repos named on the command line (services ignored), or every repo in the client. */
function pickRepos(client: Client, tokens: string[]): Repo[] {
  const picks = parsePicks(client, tokens);
  return picks.length ? picks.map((p) => p.repo) : [...client.repos.values()];
}

// ---------- status ----------

async function status(clients: Client[], picks: Pick[], json: boolean): Promise<number> {
  const units = await activeUnits();
  const data = await Promise.all(
    clients.map(async (client) => {
      const repos = picks.length ? picks.map((p) => p.repo) : [...client.repos.values()];
      const rows = await Promise.all(
        repos.map(async (repo) => {
          const [state, services] = await Promise.all([repoState(repo), repoServices(repo, units)]);
          return { repo, state, services };
        }),
      );
      return { client, rows };
    }),
  );

  if (json) {
    const out = data.map(({ client, rows }) => ({
      client: client.name,
      root: client.root,
      repos: rows.map(({ repo, state, services }) => ({
        name: repo.name,
        path: repo.path,
        base: repo.base,
        ...state,
        services,
      })),
      warning: mismatch(rows),
    }));
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }

  data.forEach(({ client, rows }, i) => {
    if (i) console.log();
    console.log(`${bold(client.name)}  ${dim(tilde(client.root))}`);
    console.log(
      table(
        rows.map(({ repo, state, services }) => [
          bold(repo.name),
          branchCell(repo, state),
          changesCell(state),
          upstreamCell(state),
          state.exists ? formatServices(services) : "",
        ]),
      ),
    );
    const w = mismatch(rows);
    if (w) warn(w);
  });
  return 0;
}

function branchCell(repo: Repo, s: RepoState): string {
  if (!s.exists) return red("missing");
  if (s.detached) return yellow(`detached at ${s.branch}`);
  return s.branch === repo.base ? `${s.branch} ${dim("(base)")}` : cyan(s.branch!);
}
const changesCell = (s: RepoState) =>
  !s.exists ? "" : s.changes ? yellow(`${s.changes} changed`) : dim("clean");
function upstreamCell(s: RepoState): string {
  if (!s.exists || s.detached) return "";
  if (!s.upstream) return dim("not pushed");
  const parts = [];
  if (s.ahead) parts.push(`↑${s.ahead}`);
  if (s.behind) parts.push(`↓${s.behind}`);
  return parts.length ? yellow(parts.join(" ")) : dim("in sync");
}

/** Warns when repos of one client sit on different non-base branches. */
function mismatch(rows: { repo: Repo; state: RepoState }[]): string | undefined {
  const feature = rows.filter((r) => r.state.exists && !r.state.detached && r.state.branch !== r.repo.base);
  const branches = new Set(feature.map((r) => r.state.branch));
  if (branches.size < 2) return undefined;
  return `Repos are on different branches: ${feature.map((r) => `${r.repo.name}=${r.state.branch}`).join(", ")}`;
}

// ---------- list ----------

function list(cfg: Config, only?: Client) {
  const clients = only ? [only] : [...cfg.clients.values()];
  clients.forEach((client, i) => {
    if (i) console.log();
    console.log(`${bold(client.name)}  ${dim(tilde(client.root))}`);
    const rows: string[][] = [];
    for (const repo of client.repos.values()) {
      const svcs = [...repo.services.values()].map((s) => {
        const port = s.kind === "run" ? (s.port ? `:${s.port}` : "") : s.ports.length ? `:${s.ports.join(",")}` : "";
        const name = repo.up.includes(s.name) ? bold(s.name) : s.name;
        return name + dim(port);
      });
      rows.push([
        bold(repo.name),
        dim(tilde(repo.path)),
        `base ${repo.base}`,
        svcs.length ? svcs.join(" ") : dim("branch only"),
      ]);
    }
    console.log(table(rows));
    for (const [name, sel] of client.presets)
      console.log(`  ${dim("preset")} ${cyan(name)}: ${[...sel].map(([r, s]) => `${r}:${s.join(",")}`).join(" ")}`);
  });
  console.log(dim("\nBold services start by default with stand up."));
}

// ---------- shell ----------

function shellInit(): string {
  return `# stand: cd into repos and tab completion
stand() {
  if [[ "$1" == cd ]]; then
    local dir
    dir="$(command stand path "\${@:2}")" && builtin cd -- "$dir"
  else
    command stand "$@"
  fi
}
_stand() {
  local -a items
  items=("\${(@f)$(command stand __complete "\${(@)words[2,CURRENT-1]}" 2>/dev/null)}")
  compadd -- "\${items[@]}"
}
(( $+functions[compdef] )) && compdef _stand stand`;
}

const COMMANDS = ["status", "switch", "sync", "up", "down", "restart", "logs", "list", "cd", "path", "help"];

async function complete(cfg: Config, words: string[]): Promise<string[]> {
  if (words.length === 0) return COMMANDS;
  const [cmd, ...rest] = words;
  if (!COMMANDS.includes(cmd!) || cmd === "help") return [];
  const named = rest[0] && cfg.clients.get(rest[0]);
  const client = named || locate(cfg).client;
  const out: string[] = [];
  if (rest.length === 0) out.push(...cfg.clients.keys());
  if (!client || cmd === "list") return out;
  if ((cmd === "cd" || cmd === "path") && rest.length > (named ? 1 : 0)) return out;

  out.push(...client.repos.keys());
  if (["up", "down", "restart", "logs"].includes(cmd!)) {
    out.push(...client.presets.keys());
    for (const repo of client.repos.values()) for (const s of repo.services.keys()) out.push(`${repo.name}:${s}`);
  }
  if (cmd === "switch") {
    const branches = await Promise.all(
      [...client.repos.values()].map((r) =>
        run("git", ["-C", r.path, "for-each-ref", "--format=%(refname:short)", "refs/heads"]),
      ),
    );
    out.push(...new Set(branches.flatMap((b) => b.stdout.split("\n").filter(Boolean))));
  }
  return out;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    if (err instanceof UserError || err?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      console.error(red(err.message));
      process.exit(2);
    }
    console.error(err);
    process.exit(1);
  },
);
