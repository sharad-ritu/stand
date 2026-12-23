import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { parse } from "yaml";
import { UserError, tilde } from "./ui.ts";

export type RunService = { kind: "run"; name: string; run: string; port?: number };
export type ComposeService = { kind: "compose"; name: string; ports: number[] };
export type Service = RunService | ComposeService;

export type Repo = {
  client: string;
  name: string;
  path: string;
  base: string;
  /** False leaves this repo out of the warning about repos on different branches. */
  branchWarning: boolean;
  composeFile?: string;
  services: Map<string, Service>;
  up: string[];
  defaultAll?: boolean;
  /** Globs for migration files; undefined means the built-in patterns. */
  migrations?: string[];
  /** Trusted, read-only status commands run by stand check --checks. */
  checks: Map<string, string>;
};

export type Client = {
  name: string;
  root: string;
  repos: Map<string, Repo>;
  presets: Map<string, Map<string, string[]>>;
};

export type Config = { file: string; clients: Map<string, Client> };

export const configPath = () =>
  process.env.STAND_CONFIG ??
  resolve(process.env.XDG_CONFIG_HOME ?? resolve(homedir(), ".config"), "stand", "stand.yaml");

const expand = (path: string, base: string) =>
  path === "~" || path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(base, path);

export const NAME = /^[a-z0-9][a-z0-9_-]*$/i;
const SERVICE = /^[a-z0-9_][a-z0-9_.-]*$/i;

function readYaml(file: string, label: string): unknown {
  try {
    return parse(readFileSync(file, "utf8"), { prettyErrors: false, merge: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new UserError(`${label} ${tilde(file)}: ${reason}`);
  }
}

function isMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapping(value: unknown, where: string, fields?: string[]): Record<string, unknown> {
  if (!isMap(value)) throw new UserError(`${where} must be a map`);
  if (fields) {
    for (const key of Object.keys(value))
      if (!fields.includes(key)) throw new UserError(`${where}: unknown field "${key}"`);
  }
  return value;
}

function named(value: unknown, where: string, optional = false) {
  if (optional && value === undefined) return [];
  const entries = Object.entries(mapping(value, where));
  if (!optional && !entries.length) throw new UserError(`${where} cannot be empty`);
  for (const [key] of entries)
    if (!NAME.test(key)) throw new UserError(`${where}.${key}: use letters, digits, - and _ in names`);
  return entries;
}

function required(value: unknown, where: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0"))
    throw new UserError(`${where} must be a non-empty string`);
  return value;
}

function serviceNames(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || !value.every((s) => typeof s === "string" && SERVICE.test(s)))
    throw new UserError(`${where} must be a list of service names`);
  return [...new Set<string>(value)];
}

function publishedPort(port: unknown, where: string): number[] {
  if (typeof port === "number") return []; // container port only
  if (!isMap(port) && typeof port !== "string") throw new UserError(`${where}: invalid port`);
  if (isMap(port) ? port.protocol !== undefined && port.protocol !== "tcp" : /\/(udp|sctp)$/i.test(port)) return [];
  const host = isMap(port) ? port.published : port.split(":").at(-2);
  const n = Number(host);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? [n] : [];
}

// Compose files belong to the checked-out branch. Never read them during Git or path selection.
const resolved = new WeakSet<Repo>();
export function resolveServices(repo: Repo): void {
  if (!repo.composeFile || resolved.has(repo)) return;
  const where = `${repo.client} ${repo.name} compose file ${tilde(repo.composeFile)}`;
  const doc = mapping(readYaml(repo.composeFile, `${repo.client} ${repo.name} compose file`), where);
  const entries = Object.entries(mapping(doc.services, `${where}: services`));
  if (!entries.length) throw new UserError(`${where}: no services`);
  const services = new Map<string, Service>();
  for (const [name, value] of entries) {
    if (!SERVICE.test(name)) throw new UserError(`${where}: invalid service name "${name}"`);
    if (repo.services.has(name)) throw new UserError(`${where}: service ${name} is defined twice`);
    const svc = mapping(value, `${where}: ${name}`);
    const ports = svc.ports === undefined ? [] : svc.ports;
    if (!Array.isArray(ports)) throw new UserError(`${where}: ${name}.ports must be a list`);
    services.set(name, { kind: "compose", name, ports: ports.flatMap((p) => publishedPort(p, where)) });
  }
  for (const [name, svc] of repo.services) services.set(name, svc);
  for (const name of repo.up)
    if (!services.has(name)) throw new UserError(`${where}: up references unknown service "${name}"`);
  repo.services = services;
  if (repo.defaultAll) repo.up = [...services.keys()];
  resolved.add(repo);
}

function readRepo(client: string, root: string, name: string, value: unknown): Repo {
  const where = `clients.${client}.repos.${name}`;
  const raw = mapping(value, where, ["base", "branchWarning", "path", "compose", "services", "up", "migrations", "checks"]);
  const base = required(raw.base, `${where}.base`);
  const branchWarning = raw.branchWarning ?? true;
  if (typeof branchWarning !== "boolean") throw new UserError(`${where}.branchWarning must be true or false`);
  const path = expand(raw.path === undefined ? name : required(raw.path, `${where}.path`), root);
  let composeFile: string | undefined;
  if (raw.compose !== undefined && raw.compose !== false)
    composeFile = expand(
      raw.compose === true ? "docker-compose.yaml" : required(raw.compose, `${where}.compose`),
      path,
    );
  const services = new Map<string, Service>();
  for (const [key, service] of named(raw.services, `${where}.services`, true)) {
    const loc = `${where}.services.${key}`;
    const svc = mapping(service, loc, ["run", "port"]);
    const run = required(svc.run, `${loc}.run`);
    const port = svc.port;
    if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535))
      throw new UserError(`${loc}.port must be an integer from 1 to 65535`);
    services.set(key, { kind: "run", name: key, run, port });
  }
  const up = raw.up === undefined ? [...services.keys()] : serviceNames(raw.up, `${where}.up`);
  if (!composeFile) for (const s of up) if (!services.has(s)) throw new UserError(`${where}.up: unknown service ${s}`);
  let migrations: string[] | undefined;
  if (raw.migrations !== undefined) {
    const list = raw.migrations;
    if (!Array.isArray(list) || !list.every((g) => typeof g === "string" && g.trim()))
      throw new UserError(`${where}.migrations must be a list of glob patterns`);
    migrations = list;
  }
  const checks = new Map<string, string>();
  for (const [key, cmd] of named(raw.checks, `${where}.checks`, true)) checks.set(key, required(cmd, `${where}.checks.${key}`));
  return {
    client,
    name,
    path,
    base,
    branchWarning,
    composeFile,
    services,
    up,
    defaultAll: raw.up === undefined,
    migrations,
    checks,
  };
}

export function loadConfig(file = configPath()): Config {
  const doc = mapping(readYaml(file, "Config"), tilde(file), ["clients"]);
  const clients = new Map<string, Client>();
  const units = new Set<string>();
  const paths = new Set<string>();
  for (const [name, value] of named(doc.clients, "clients")) {
    const where = `clients.${name}`;
    const raw = mapping(value, where, ["root", "repos", "presets"]);
    const root = expand(required(raw.root, `${where}.root`), dirname(file));
    const repos = new Map<string, Repo>();
    for (const [key, data] of named(raw.repos, `${where}.repos`)) {
      const repo = readRepo(name, root, key, data);
      const path = real(repo.path);
      if (paths.has(path)) throw new UserError(`${where}: multiple repos at ${tilde(path)}`);
      paths.add(path);
      for (const svc of repo.services.keys()) {
        const unit = `${name}-${key}-${svc}`;
        if (units.has(unit)) throw new UserError(`Conflicting systemd unit names: stand-${unit}`);
        units.add(unit);
      }
      repos.set(key, repo);
    }

    const presets = new Map<string, Map<string, string[]>>();
    for (const [key, data] of named(raw.presets, `${where}.presets`, true)) {
      const pw = `${where}.presets.${key}`;
      if (repos.has(key)) throw new UserError(`${pw}: a preset can't share a name with a repo`);
      const sel = new Map<string, string[]>();
      for (const [rname, svcs] of named(data, pw)) {
        const repo = repos.get(rname);
        if (!repo) throw new UserError(`${pw}: unknown repo ${rname}`);
        const list = serviceNames(svcs, `${pw}.${rname}`);
        if (!list.length) throw new UserError(`${pw}.${rname} cannot be empty`);
        if (!repo.composeFile)
          for (const s of list) if (!repo.services.has(s)) throw new UserError(`${pw}: ${rname} has no service ${s}`);
        sel.set(rname, list);
      }
      presets.set(key, sel);
    }
    clients.set(name, { name, root, repos, presets });
  }
  return { file, clients };
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Prefer the most specific containing directory. Never guess between ties. */
export function locate(cfg: Config, cwd = process.cwd()): { client?: Client; repo?: Repo } {
  const here = real(cwd);
  const matches = [];
  for (const client of cfg.clients.values()) {
    for (const repo of [undefined, ...client.repos.values()]) {
      const path = real(repo?.path ?? client.root);
      if (here === path || here.startsWith(path.endsWith(sep) ? path : path + sep))
        matches.push({ client, repo, path });
    }
  }
  matches.sort((a, b) => b.path.length - a.path.length || Number(!!b.repo) - Number(!!a.repo));
  const best = matches[0];
  if (!best) return {};
  if (matches.some((m) => m.path === best.path && m.client !== best.client))
    throw new UserError("Ambiguous folder. Specify a client name.");
  return best;
}

export function takeClient(cfg: Config, args: string[]): { client?: Client; rest: string[] } {
  const first = args[0];
  const named = first === undefined ? undefined : cfg.clients.get(first);
  if (named) return { client: named, rest: args.slice(1) };
  const { client } = locate(cfg);
  if (!client && args.length)
    throw new UserError(`Unknown client "${first}". Choose from: ${[...cfg.clients.keys()].join(", ")}`);
  return { client, rest: args };
}

export type Pick = { repo: Repo; services?: string[] };

export function getRepo(client: Client, name: string): Repo {
  const repo = client.repos.get(name);
  if (!repo) {
    const choices = [...client.repos.keys(), ...client.presets.keys()].join(", ");
    throw new UserError(`${client.name} has no repo or preset "${name}". Choose from: ${choices}`);
  }
  return repo;
}

/** A bare repo and a service subset have incompatible meanings for down and restart. */
export function parsePicks(client: Client, tokens: string[]): Pick[] {
  const picks = new Map<string, Pick>();
  function add(repo: Repo, services?: string[]) {
    resolveServices(repo);
    for (const name of services ?? []) {
      if (!repo.services.has(name))
        throw new UserError(
          `${client.name} ${repo.name} has no service "${name}". Choose from: ${[...repo.services.keys()].join(", ")}`,
        );
    }
    const prev = picks.get(repo.name);
    if (prev && !!prev.services !== !!services)
      throw new UserError(`Pick either ${repo.name} or specific services in it`);
    picks.set(repo.name, { repo, services: services && [...new Set([...(prev?.services ?? []), ...services])] });
  }
  if (!tokens.length) for (const repo of client.repos.values()) resolveServices(repo);
  for (const token of tokens) {
    const preset = client.presets.get(token);
    if (preset) {
      for (const [rname, svcs] of preset) add(getRepo(client, rname), svcs);
      continue;
    }
    const [name, part, extra] = token.split(":");
    const services = part?.split(",");
    if (!name || extra !== undefined || services?.some((s) => !s))
      throw new UserError(`Invalid pick "${token}". Use repo or repo:service,service`);
    add(getRepo(client, name), services);
  }
  return [...picks.values()];
}
