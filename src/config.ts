import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { parse } from "yaml";
import { UserError, tilde } from "./ui.ts";

export type RunService = { kind: "run"; name: string; run: string; port?: number };
export type ComposeService = { kind: "compose"; name: string; ports: number[] };
export type Service = RunService | ComposeService;

export type Repo = {
  client: string;
  name: string;
  path: string;
  /** Branch used when a client-wide switch names a branch this repo does not have. */
  base: string;
  composeFile?: string;
  services: Map<string, Service>;
  /** Services that `stand up` starts when no services are named. */
  up: string[];
};

export type Client = {
  name: string;
  root: string;
  repos: Map<string, Repo>;
  presets: Map<string, Map<string, string[]>>;
};

export type Config = { file: string; clients: Map<string, Client> };

export const configPath = () =>
  process.env.STAND_CONFIG ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "stand", "stand.yaml");

const expand = (p: string, base?: string) => {
  const withHome = p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
  return isAbsolute(withHome) ? withHome : resolve(base ?? process.cwd(), withHome);
};

const NAME = /^[a-z0-9][a-z0-9_-]*$/i;

function asList(value: unknown, where: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string"))
    throw new UserError(`${where} must be a list of names`);
  return value;
}

function composeServices(file: string, where: string): ComposeService[] {
  if (!existsSync(file)) throw new UserError(`${where}: compose file ${tilde(file)} does not exist`);
  const doc = parse(readFileSync(file, "utf8")) as { services?: Record<string, { ports?: unknown[] }> };
  return Object.entries(doc?.services ?? {}).map(([name, svc]) => ({
    kind: "compose" as const,
    name,
    ports: (svc?.ports ?? [])
      .map((p) => {
        // "8002:8002", "127.0.0.1:8002:8002" or { published: 8002 }
        if (typeof p === "object" && p && "published" in p) return Number((p as { published: unknown }).published);
        const parts = String(p).split(":");
        return parts.length >= 2 ? Number(parts[parts.length - 2]) : NaN;
      })
      .filter((n) => Number.isInteger(n)),
  }));
}

export function loadConfig(file = configPath()): Config {
  if (!existsSync(file)) throw new UserError(`No config at ${tilde(file)}. Set STAND_CONFIG or create it.`);
  const raw = parse(readFileSync(file, "utf8")) as { clients?: Record<string, any> } | null;
  if (!raw?.clients || typeof raw.clients !== "object") throw new UserError(`${tilde(file)} needs a "clients:" map`);

  const clients = new Map<string, Client>();
  for (const [cname, c] of Object.entries(raw.clients)) {
    const where = `clients.${cname}`;
    if (!NAME.test(cname)) throw new UserError(`${where}: use letters, digits, - and _ in client names`);
    if (!c?.root) throw new UserError(`${where}: missing root`);
    const root = expand(c.root);
    const repos = new Map<string, Repo>();

    for (const [rname, r] of Object.entries<any>(c.repos ?? {})) {
      const rw = `${where}.repos.${rname}`;
      if (!NAME.test(rname)) throw new UserError(`${rw}: use letters, digits, - and _ in repo names`);
      if (!r?.base) throw new UserError(`${rw}: missing base (the branch to fall back to)`);
      const path = expand(r.path ?? rname, root);
      const services = new Map<string, Service>();

      let composeFile: string | undefined;
      if (r.compose) {
        composeFile = expand(r.compose === true ? "docker-compose.yaml" : r.compose, path);
        for (const s of composeServices(composeFile, rw)) services.set(s.name, s);
      }
      for (const [sname, s] of Object.entries<any>(r.services ?? {})) {
        if (!NAME.test(sname)) throw new UserError(`${rw}.services.${sname}: bad service name`);
        if (services.has(sname)) throw new UserError(`${rw}: service ${sname} is defined twice`);
        if (typeof s?.run !== "string") throw new UserError(`${rw}.services.${sname}: missing run command`);
        if (s.port !== undefined && !Number.isInteger(s.port))
          throw new UserError(`${rw}.services.${sname}: port must be a number`);
        services.set(sname, { kind: "run", name: sname, run: s.run, port: s.port });
      }

      const up = r.up === undefined ? [...services.keys()] : asList(r.up, `${rw}.up`);
      for (const s of up)
        if (!services.has(s)) throw new UserError(`${rw}.up: unknown service ${s} (have: ${[...services.keys()].join(", ")})`);

      repos.set(rname, { client: cname, name: rname, path, base: String(r.base), composeFile, services, up });
    }

    const presets = new Map<string, Map<string, string[]>>();
    for (const [pname, p] of Object.entries<any>(c.presets ?? {})) {
      const pw = `${where}.presets.${pname}`;
      if (repos.has(pname)) throw new UserError(`${pw}: a preset can't share a name with a repo`);
      const sel = new Map<string, string[]>();
      for (const [rname, svcs] of Object.entries<any>(p ?? {})) {
        const repo = repos.get(rname);
        if (!repo) throw new UserError(`${pw}: unknown repo ${rname}`);
        const list = asList(svcs, `${pw}.${rname}`);
        for (const s of list) if (!repo.services.has(s)) throw new UserError(`${pw}: ${rname} has no service ${s}`);
        sel.set(rname, list);
      }
      presets.set(pname, sel);
    }

    clients.set(cname, { name: cname, root, repos, presets });
  }
  return { file, clients };
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};
const inside = (dir: string, parent: string) => dir === parent || dir.startsWith(parent + sep);

/** The client and repo that contain the current folder, if any. */
export function locate(cfg: Config, cwd = process.cwd()): { client?: Client; repo?: Repo } {
  const here = real(cwd);
  for (const client of cfg.clients.values()) {
    for (const repo of client.repos.values()) if (inside(here, real(repo.path))) return { client, repo };
    if (inside(here, real(client.root))) return { client };
  }
  return {};
}

/** Takes a leading client name off the arguments, or falls back to the client that holds the current folder. */
export function takeClient(cfg: Config, args: string[], required: boolean): { client?: Client; rest: string[] } {
  const first = args[0];
  if (first !== undefined && cfg.clients.has(first)) return { client: cfg.clients.get(first)!, rest: args.slice(1) };
  const { client } = locate(cfg);
  if (!client && required)
    throw new UserError(`Which client? Name one of: ${[...cfg.clients.keys()].join(", ")}`);
  return { client, rest: args };
}

/**
 * One repo picked on the command line. `services` is undefined when only the repo was named,
 * so each command can choose its own default.
 */
export type Pick = { repo: Repo; services?: string[] };

/** Parses `repo`, `repo:svc,svc` and preset names. An empty list means the whole client. */
export function parsePicks(client: Client, tokens: string[]): Pick[] {
  const picks = new Map<string, Pick>();
  const add = (repo: Repo, services?: string[]) => {
    const prev = picks.get(repo.name);
    if (!prev) picks.set(repo.name, { repo, services });
    else if (prev.services && services) prev.services = [...new Set([...prev.services, ...services])];
    else prev.services = undefined;
  };

  for (const token of tokens) {
    const preset = client.presets.get(token);
    if (preset) {
      for (const [rname, svcs] of preset) add(client.repos.get(rname)!, svcs);
      continue;
    }
    const [rname, svcPart] = token.split(":", 2) as [string, string | undefined];
    const repo = client.repos.get(rname);
    if (!repo) {
      const choices = [...client.repos.keys(), ...client.presets.keys()].join(", ");
      throw new UserError(`${client.name} has no repo or preset "${rname}". Choose from: ${choices}`);
    }
    if (svcPart === undefined) {
      add(repo);
      continue;
    }
    const svcs = svcPart.split(",").filter(Boolean);
    for (const s of svcs)
      if (!repo.services.has(s)) {
        const have = [...repo.services.keys()];
        throw new UserError(
          have.length
            ? `${client.name} ${rname} has no service "${s}". Choose from: ${have.join(", ")}`
            : `${client.name} ${rname} has no services to run`,
        );
      }
    add(repo, svcs);
  }
  return [...picks.values()];
}
