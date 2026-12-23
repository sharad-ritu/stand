import { parseArgs } from "node:util";
import {
  type Client,
  type Config,
  type Repo,
  getRepo,
  resolveServices,
  loadConfig,
  locate,
  parsePicks,
  takeClient,
} from "./config.ts";
import { type RepoState, installRepos, repoState, requireBranch, switchRepos, syncRepos } from "./git.ts";
import { pickServices } from "./picker.ts";
import { checkRepos } from "./check.ts";
import { doctor } from "./doctor.ts";
import { printResult } from "./plan.ts";
import { run } from "./sh.ts";
import { activeUnits, down, downAll, formatServices, logs, repoServices, restart, targets, up } from "./services.ts";
import { UserError, bold, cyan, dim, red, table, tilde, warn, yellow } from "./ui.ts";

const HELP = `${bold("stand")} — switch branches and start services across a client's repos, from any folder.

${bold("Usage")}
  stand st                                  alias for status
  stand update [client] [repo...]            merge origin/<base> into current branches
  stand status [client] [repo...]            branch, changes and services for each repo
  stand switch [client] [repo...] <branch>   switch repos to a branch
  stand switch [client] [repo...] --base     switch repos back to their base branch
  stand install [client] [repo...]           install dependencies at tracked lockfiles
  stand sync [client] [repo...]              fetch, and fast-forward repos that are only behind
  stand check [client] [repo...] <branch>    is a feature branch included in each repo's HEAD (or --into)
  stand up [client] [pick...]                start services in the background
  stand down [client] [pick...]              stop services (--all: everything stand started)
  stand restart [client] [pick...]           restart services
  stand logs [client] [pick...]              follow logs (-n 100, --no-follow)
  stand doctor [client] [repo...]            check worktrees and service dependencies
  stand list [client]                        repos, services, ports and presets in the config
  stand cd [client] [repo]                   go to a repo (needs the shell function below)
  stand path [client] [repo]                 print a repo's folder

A ${bold("pick")} is a repo (${cyan("backend")}), named services (${cyan("backend:db,server")}) or a preset (${cyan("accounting")}).
Run stand alone for status. Inside a client's folder you can leave out the client name.

${bold("Examples")}
  stand switch acme feat/invoices --dry-run
  stand switch acme api --base
  stand check acme feat/invoices --into main
  stand up acme web:dev api:db,server
  stand up acme --from globex -i
  stand logs acme api --no-follow

${bold("Options")}
  -i, --interactive  with up: choose services, starting from your last selection
  --from C       with up: stop client C first, once the new services are clear to start
  --sync         with switch: fast-forward from upstream after checkout
  --build        with up: build selected Compose services before starting
  --install      with switch, sync or update: install where lockfiles changed
  --stash        stash uncommitted changes instead of refusing to switch
  --base         with switch: go back to each repo's base branch
  --all          with down: stop everything stand started, in every client
  --timeout N    with up/restart: readiness deadline in seconds (default 120)
  -n N           with logs: lines of history to show (default 50)
  --no-follow    with logs: print and exit
  --into B       with check: compare against branch B (local, else origin/B) instead of HEAD
  --checks       with check: run the repo's configured status commands
  --dry-run      preview switch, install or up without changing anything
  --json         status, list, doctor, switch, install, sync, update, check and up

${bold("Setup")}
  Config: ~/.config/stand/stand.yaml (or $STAND_CONFIG)
  Shell:  add  eval "$(stand shell-init zsh)"  to ~/.zshrc for stand cd and tab completion
`;

const flags = new Map<string, string[]>([
  ["status", ["json"]],
  ["list", ["json"]],
  ["doctor", ["json"]],
  ["install", ["dry-run", "json"]],
  ["sync", ["json", "install"]],
  ["update", ["json", "install"]],
  ["check", ["into", "checks", "json"]],
  ["switch", ["stash", "base", "sync", "install", "dry-run", "json"]],
  ["up", ["interactive", "from", "build", "timeout", "dry-run", "json"]],
  ["restart", ["timeout"]],
  ["down", ["all"]],
  ["logs", ["lines", "no-follow"]],
  ["path", []],
  ["cd", []],
  ["shell-init", []],
  ["help", []],
  ["__complete", []],
]);

async function main(argv: string[]): Promise<number> {
  const {
    values: opt,
    positionals,
    tokens,
  } = parseArgs({
    args: argv,
    allowPositionals: true,
    tokens: true,
    options: {
      sync: { type: "boolean" },
      interactive: { type: "boolean", short: "i" },
      build: { type: "boolean" },
      install: { type: "boolean" },
      stash: { type: "boolean" },
      base: { type: "boolean" },
      all: { type: "boolean" },
      json: { type: "boolean" },
      "dry-run": { type: "boolean" },
      "no-follow": { type: "boolean" },
      lines: { type: "string", short: "n" },
      timeout: { type: "string" },
      into: { type: "string" },
      from: { type: "string" },
      checks: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [verb = "status", ...args] = positionals;
  const cmd = verb === "st" ? "status" : verb;
  const allowed = flags.get(cmd);
  if (!allowed) throw new UserError(`Unknown command "${cmd}". Run stand help.`);
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option" || token.name === "help") continue;
    if (!allowed.includes(token.name)) throw new UserError(`${token.rawName} cannot be used with ${cmd}`);
    if (seen.has(token.name)) throw new UserError(`Repeated option --${token.name}`);
    seen.add(token.name);
  }
  if (opt.help || cmd === "help") {
    console.log(HELP);
    return 0;
  }
  if (cmd === "shell-init") {
    if (args.length > 1 || (args.length && args[0] !== "zsh")) throw new UserError("Usage: stand shell-init zsh");
    console.log(shellInit());
    return 0;
  }
  if (opt.all && args.length) throw new UserError("down --all cannot be combined with selectors");
  const timeout = num(opt.timeout, 120, "--timeout");
  const lines = num(opt.lines, 50, "-n");
  const json = Boolean(opt.json);
  const dryRun = Boolean(opt["dry-run"]);
  const cfg = loadConfig();
  if (cmd === "__complete") {
    console.log((await complete(cfg, args)).join("\n"));
    return 0;
  }
  if (opt.all) return (await downAll()) ? 0 : 1;

  const { client, rest } = takeClient(cfg, args);
  if (cmd === "list") {
    if (rest.length) throw new UserError("Usage: stand list [client]");
    return list(cfg, json, client);
  }
  if (cmd === "status" || cmd === "sync" || cmd === "doctor") {
    const selection = (client ? [client] : [...cfg.clients.values()]).map((c) => ({
      client: c,
      repos: pickRepos(c, rest),
    }));
    if (cmd === "status") return status(selection, json);
    const repos = selection.flatMap((s) => s.repos);
    if (cmd === "doctor") return doctor(cfg, repos, json);
    return (await syncRepos(repos, json, Boolean(opt.install))) ? 0 : 1;
  }
  if (!client) throw new UserError(`Which client? Choose from: ${[...cfg.clients.keys()].join(", ")}`);
  if (cmd === "update") return (await syncRepos(pickRepos(client, rest), json, Boolean(opt.install), "update")) ? 0 : 1;
  if (cmd === "install") return (await installRepos(pickRepos(client, rest), { dryRun, json })) ? 0 : 1;
  if (cmd === "switch") {
    const branch = opt.base ? undefined : await requireBranch(rest.at(-1));
    const names = opt.base ? rest : rest.slice(0, -1);
    const done = await switchRepos(pickRepos(client, names), branch, {
      explicit: names.length > 0,
      sync: Boolean(opt.sync),
      install: Boolean(opt.install),
      stash: Boolean(opt.stash),
      dryRun,
      json,
    });
    return done ? 0 : 1;
  }
  if (cmd === "check") {
    if (!rest.length) throw new UserError("Which feature branch? e.g. stand check acme feat/invoices --into main");
    const feature = await requireBranch(rest.at(-1));
    if (opt.into !== undefined) await requireBranch(opt.into);
    const repos = pickRepos(client, rest.slice(0, -1));
    return (await checkRepos(repos, feature, { into: opt.into, checks: Boolean(opt.checks), json })) ? 0 : 1;
  }
  if (cmd === "path" || cmd === "cd") {
    if (rest.length > 1 || (rest.length && !client.repos.has(rest[0])))
      throw new UserError(`Name one repo from: ${[...client.repos.keys()].join(", ")}`);
    console.log(rest.length ? getRepo(client, rest[0]).path : client.root);
    if (cmd === "cd")
      process.stderr.write(dim(`(add  eval "$(stand shell-init zsh)"  to ~/.zshrc so stand cd changes folder)\n`));
    return 0;
  }

  const from = opt.from === undefined ? undefined : cfg.clients.get(opt.from);
  if (opt.from !== undefined && !from)
    throw new UserError(`--from: unknown client "${opt.from}". Choose from: ${[...cfg.clients.keys()].join(", ")}`);
  if (from === client) throw new UserError(`--from needs a different client. To restart this one: stand restart ${client.name}`);
  // Read its Compose files now, so a broken one is reported before the picker opens.
  if (from) parsePicks(from, []);
  const picks = opt.interactive
    ? await pickServices(cfg, client, rest, dryRun)
    : parsePicks(client, rest);
  if (!picks) return 130;
  switch (cmd) {
    case "up":
      return (await up(cfg, targets(client, picks, "up"), timeout, { dryRun, json, build: Boolean(opt.build), from })) ? 0 : 1;
    case "down":
      return (await down(targets(client, picks, "all"))) ? 0 : 1;
    case "restart":
      return (await restart(cfg, client, picks, timeout)) ? 0 : 1;
    case "logs":
      return logs(client, picks, lines, !opt["no-follow"]);
    default:
      throw new UserError(`Unknown command "${cmd}"`);
  }
}

function num(value: string | undefined, fallback: number, flag: string): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n <= 0 || n > 2147483647)
    throw new UserError(`${flag} needs a positive whole number up to 2147483647`);
  return n;
}

function pickRepos(client: Client, tokens: string[]): Repo[] {
  if (!tokens.length) return [...client.repos.values()];
  const repos = new Set<Repo>();
  for (const token of tokens) {
    const preset = client.presets.get(token);
    for (const name of preset?.keys() ?? [token]) repos.add(getRepo(client, name));
  }
  return [...repos];
}

function serviceProblem(repo: Repo): string | undefined {
  try {
    resolveServices(repo);
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    return error.message;
  }
}

// ---------- status ----------

async function status(selection: { client: Client; repos: Repo[] }[], json: boolean): Promise<number> {
  const hasUnits = selection.some(({ repos }) =>
    repos.some((repo) => [...repo.services.values()].some((svc) => svc.kind === "run")),
  );
  const units = hasUnits ? await activeUnits() : new Set<string>();
  const data = await Promise.all(
    selection.map(async ({ client, repos }) => {
      const rows = await Promise.all(
        repos.map(async (repo) => {
          const serviceError = serviceProblem(repo);
          const [state, services] = await Promise.all([repoState(repo), repoServices(repo, units)]);
          return { repo, state, services, serviceError };
        }),
      );
      return { client, rows };
    }),
  );

  if (json) {
    const out = data.map(({ client, rows }) => ({
      client: client.name,
      root: client.root,
      repos: rows.map(({ repo, state, services, serviceError }) => ({
        name: repo.name,
        path: repo.path,
        base: repo.base,
        ...state,
        services,
        serviceError,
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
        rows.map(({ repo, state, services, serviceError }) => [
          bold(repo.name),
          branchCell(repo, state),
          changesCell(state),
          upstreamCell(state),
          serviceError ? red(serviceError) : formatServices(services),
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
const changesCell = (s: RepoState) => (!s.exists ? "" : s.changes ? yellow(`${s.changes} changed`) : dim("clean"));
function upstreamCell(s: RepoState): string {
  if (!s.exists || s.detached) return "";
  if (!s.upstream) return dim("not pushed");
  if (s.behind === undefined) return yellow("upstream gone");
  const parts = [];
  if (s.ahead) parts.push(`↑${s.ahead}`);
  if (s.behind) parts.push(`↓${s.behind}`);
  return parts.length ? yellow(parts.join(" ")) : dim("in sync");
}

/** Warns when repos of one client sit on different non-base branches. */
function mismatch(rows: { repo: Repo; state: RepoState }[]): string | undefined {
  const feature = rows.filter((r) => r.repo.branchWarning && r.state.exists && !r.state.detached && r.state.branch !== r.repo.base);
  const branches = new Set(feature.map((r) => r.state.branch));
  if (branches.size < 2) return undefined;
  return `Repos are on different branches: ${feature.map((r) => `${r.repo.name}=${r.state.branch}`).join(", ")}`;
}

// ---------- list ----------

function list(cfg: Config, json: boolean, only?: Client): number {
  const clients = only ? [only] : [...cfg.clients.values()];
  const items = clients.map((client) => ({
    client: client.name,
    root: client.root,
    presets: Object.fromEntries([...client.presets].map(([name, sel]) => [name, Object.fromEntries(sel)])),
    repos: [...client.repos.values()].map((repo) => {
      const serviceError = serviceProblem(repo);
      const services = [...repo.services.values()].map((svc) =>
        svc.kind === "run" ? { kind: svc.kind, name: svc.name, port: svc.port } : svc,
      );
      return { name: repo.name, path: repo.path, base: repo.base, services, up: repo.up, serviceError };
    }),
  }));
  const good = items.every((client) => client.repos.every((repo) => !repo.serviceError));
  if (json) {
    printResult("list", good, items);
    return good ? 0 : 1;
  }
  clients.forEach((client, i) => {
    if (i) console.log();
    console.log(`${bold(client.name)}  ${dim(tilde(client.root))}`);
    const rows: string[][] = [];
    for (const repo of items[i].repos) {
      const svcs = repo.services.map((s) => {
        const port = s.kind === "run" ? (s.port ? `:${s.port}` : "") : s.ports.length ? `:${s.ports.join(",")}` : "";
        const name = repo.up.includes(s.name) ? bold(s.name) : s.name;
        return name + dim(port);
      });
      rows.push([
        bold(repo.name),
        dim(tilde(repo.path)),
        `base ${repo.base}`,
        repo.serviceError ? red(repo.serviceError) : svcs.length ? svcs.join(" ") : dim("branch only"),
      ]);
    }
    console.log(table(rows));
    for (const [name, sel] of client.presets)
      console.log(`  ${dim("preset")} ${cyan(name)}: ${[...sel].map(([r, s]) => `${r}:${s.join(",")}`).join(" ")}`);
  });
  console.log(dim("\nBold services start by default with stand up."));
  return good ? 0 : 1;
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
  items=("\${(@f)$(command stand __complete -- "\${(@)words[2,CURRENT-1]}" 2>/dev/null)}")
  [[ "$PREFIX" == -* ]] || items=("\${(@)items:#-*}")
  compadd -- "\${items[@]}"
}
(( $+functions[compdef] )) && compdef _stand stand`;
}

const COMMANDS = ["status", "st", "update", "doctor", "switch", "install", "check", "sync", "up", "down", "restart", "logs", "list", "cd", "path", "help"];

/** Everything that can follow `words`, flags included. The shell filters by what has been typed so far. */
async function complete(cfg: Config, words: string[]): Promise<string[]> {
  if (words.length === 0) return COMMANDS;
  const [typed, ...rest] = words;
  if (!COMMANDS.includes(typed) || typed === "help") return [];
  const cmd = typed === "st" ? "status" : typed;

  const picked: string[] = [];
  const used = new Set<string>();
  let awaiting: string | undefined; // the option whose value comes next
  for (const word of rest) {
    if (awaiting) awaiting = undefined;
    else if (word.startsWith("-")) {
      const name = { "-i": "interactive", "-n": "lines" }[word] ?? word.replace(/^--/, "").split("=")[0];
      used.add(name);
      if (["into", "from", "timeout", "lines"].includes(name) && !word.includes("=")) awaiting = name;
    } else picked.push(word);
  }
  const named = cfg.clients.get(picked[0]);
  const client = named ?? locate(cfg).client;
  if (awaiting === "from") return [...cfg.clients.keys()].filter((name) => name !== client?.name);
  if (awaiting && awaiting !== "into") return [];

  const selectors = picked.slice(named ? 1 : 0);
  const chosen = client ? selectors.flatMap((s) => [...(client.presets.get(s)?.keys() ?? [s])]) : [];
  const repos = client ? [...client.repos.values()] : [];
  async function branches() {
    // Only the repos already named, or all of them. Origin's branches are as of the last fetch.
    const some = repos.filter((r) => chosen.includes(r.name));
    const args = ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes/origin"];
    const refs = await Promise.all((some.length ? some : repos).map((r) => run("git", ["-C", r.path, ...args])));
    const names = refs.flatMap((r) => r.stdout.split("\n")).map((r) => r.replace(/^refs\/(heads|remotes\/origin)\//, ""));
    return [...new Set(names)].filter((name) => name && name !== "HEAD");
  }
  if (awaiting === "into") return branches();

  const out = (flags.get(cmd) ?? []).filter((f) => !used.has(f)).map((f) => (f === "lines" ? "-n" : `--${f}`));
  if (used.has("all")) return out;
  if (!picked.length) out.push(...cfg.clients.keys());
  if (!client || cmd === "list") return out;
  if (cmd === "cd" || cmd === "path") return selectors.length ? out : [...out, ...client.repos.keys()];

  out.push(...client.repos.keys(), ...client.presets.keys());
  if (["up", "down", "restart", "logs"].includes(cmd)) {
    for (const repo of repos) {
      serviceProblem(repo);
      for (const s of repo.services.keys()) out.push(`${repo.name}:${s}`);
    }
  }
  if (cmd === "check" || (cmd === "switch" && !used.has("base"))) out.push(...(await branches()));
  return [...new Set(out)].filter((item) => !selectors.includes(item));
}

const argv = process.argv.slice(2);
main(argv).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    const usage = error instanceof UserError || error?.code?.startsWith("ERR_PARSE_ARGS_");
    const message = error instanceof Error ? error.message : String(error);
    if (argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: message }));
    else console.error(red(message));
    process.exitCode = usage ? 2 : 1;
  },
);
