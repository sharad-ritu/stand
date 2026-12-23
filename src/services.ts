import { planMode, printResult, type PlanOptions } from "./plan.ts";
import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Client, ComposeService, Config, Pick, Repo, RunService, Service } from "./config.ts";
import {
  type OwnedContainer,
  addContainers,
  composeRecord,
  composeRecords,
  forgetUnit,
  pruneContainers,
  recordProblems,
  recordUnit,
  sameId,
  stateDir,
  unitRecords,
} from "./ownership.ts";

import { type Result, attach, run, sleep, which } from "./sh.ts";
import { bold, dim, green, red, table, tilde, yellow } from "./ui.ts";

export const logFile = (repo: Repo, svc: string) => join(stateDir(), "logs", `${repo.client}-${repo.name}-${svc}.log`);
export const unitName = (repo: Repo, svc: string) => `stand-${repo.client}-${repo.name}-${svc}`;
const label = (repo: Repo, svc: string) => `${repo.name}:${svc}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const firstLine = (r: Result, fallback: string) => (r.stderr.trim() || r.stdout.trim()).split("\n")[0] || fallback;

// ---------- output ----------

// With --json, stdout carries only the JSON document; everything meant for people goes to stderr.
let toStderr = false;
const say = (msg: string) => (toStderr ? process.stderr.write(msg + "\n") : console.log(msg));
const ok = (msg: string) => say(`${green("✓")} ${msg}`);
const warn = (msg: string) => say(`${yellow("!")} ${msg}`);
const fail = (msg: string) => say(`${red("✗")} ${msg}`);

// ---------- ports ----------

function tryConnect(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ host, port });
    const done = (open: boolean) => {
      sock.destroy();
      resolve(open);
    };
    sock.setTimeout(400, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

/** Dev servers bind to 127.0.0.1 or ::1 depending on how localhost resolves, so try both. */
export async function portOpen(port: number): Promise<boolean> {
  return (await tryConnect("127.0.0.1", port)) || (await tryConnect("::1", port));
}

/** The process listening on a port, as "name (pid N) in ~/folder", when ss can see it. */
async function portOwner(port: number): Promise<string | undefined> {
  const r = await run("ss", ["-ltnpH", `sport = :${port}`]);
  const m = r.stdout.match(/users:\(\("([^"]+)",pid=(\d+)/);
  if (!m) return undefined;
  const name = m[1]!.replace(/-MainThread$/, "");
  let where = "";
  try {
    where = ` in ${tilde(readlinkSync(`/proc/${m[2]}/cwd`))}`;
  } catch {}
  return `${name} (pid ${m[2]})${where}`;
}

/** Pids listening on a port; [] when the listener belongs to someone we can't see, undefined when ss can't tell. */
async function portPids(port: number): Promise<number[] | undefined> {
  const r = await run("ss", ["-ltnpH", `sport = :${port}`]);
  if (r.code !== 0 || !r.stdout.trim()) return undefined;
  return [...r.stdout.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
}

function inUnit(pid: number, unit: string): boolean {
  try {
    return readFileSync(`/proc/${pid}/cgroup`, "utf8").includes(`/${unit}.service`);
  } catch {
    return false;
  }
}

// ---------- systemd units for `run` services ----------

const unitsProblem = new WeakMap<Set<string>, string>();

/** Active stand units, from one systemctl call. When systemctl fails the set is empty and remembers why. */
export async function activeUnits(): Promise<Set<string>> {
  const r = await run("systemctl", ["--user", "list-units", "stand-*", "--plain", "--no-legend", "--no-pager"], {
    timeoutMs: 15_000,
  });
  const active = new Set<string>();
  if (r.code !== 0) {
    unitsProblem.set(
      active,
      r.code === 127 ? "systemctl is not installed" : `systemd: ${firstLine(r, "systemctl failed")}`,
    );
    return active;
  }
  for (const line of r.stdout.split("\n")) {
    const [unit, , state] = line.trim().split(/\s+/);
    if (unit && (state === "active" || state === "activating")) active.add(unit.replace(/\.service$/, ""));
  }
  return active;
}

async function unitState(unit: string): Promise<string> {
  return (await run("systemctl", ["--user", "is-active", unit])).stdout.trim() || "unknown";
}
const isUp = (state: string) => ["active", "activating", "reloading"].includes(state);

async function invocation(unit: string): Promise<string | undefined> {
  const r = await run("systemctl", ["--user", "show", "-p", "InvocationID", "--value", unit]);
  return (r.code === 0 && r.stdout.trim()) || undefined;
}

async function stopUnit(unit: string, name: string): Promise<boolean> {
  const r = await run("systemctl", ["--user", "stop", unit]);
  if (r.code !== 0) {
    fail(`${bold(name)} ${firstLine(r, `systemctl stop exited with ${r.code}`)}`);
    return false;
  }
  forgetUnit(unit);
  ok(`${bold(name)} stopped`);
  return true;
}

/** Names the stand service or other process that holds a port. */
async function whoHasPort(cfg: Config, port: number, units: Set<string>, wanted: string): Promise<string> {
  for (const client of cfg.clients.values())
    for (const repo of client.repos.values())
      for (const svc of repo.services.values())
        if (svc.kind === "run" && svc.port === port && units.has(unitName(repo, svc.name)))
          return (
            `${client.name} ${label(repo, svc.name)} (started by stand)` +
            (client.name === wanted ? "" : `. Add --from ${client.name} to stop that client first`)
          );
  return (await portOwner(port)) ?? "another process";
}

const lastLines = async (file: string, n = 20) =>
  existsSync(file) ? (await run("tail", ["-n", String(n), file])).stdout.trimEnd() : "";

// ---------- docker compose ----------

let dockerProblem: Promise<string | undefined> | undefined;

/** Why docker can't be used right now, or undefined when it works. Checked once per run. */
export function dockerUnavailable(): Promise<string | undefined> {
  dockerProblem ??= (async () => {
    const r = await run("docker", ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 15_000 });
    if (r.code === 0) return undefined;
    const err = r.stderr + r.stdout;
    if (r.code === 127) return "docker is not installed";
    if (/permission denied/i.test(err)) return "permission denied on the Docker socket";
    if (/cannot connect|is the docker daemon running|no such file/i.test(err))
      return "the Docker daemon is not running";
    return err.trim().split("\n")[0] || "docker did not answer";
  })();
  return dockerProblem;
}

type ComposeRow = { ID?: string; Service: string; State: string; Health?: string; Project?: string; ExitCode?: number };

function parseRows(text: string): ComposeRow[] {
  const t = text.trim();
  if (!t) return [];
  const rows: unknown[] = t.startsWith("[")
    ? JSON.parse(t)
    : t
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
  function valid(row: unknown): row is ComposeRow {
    return (
      !!row &&
      typeof row === "object" &&
      "Service" in row &&
      typeof row.Service === "string" &&
      "State" in row &&
      typeof row.State === "string" &&
      (!("ID" in row) || typeof row.ID === "string") &&
      (!("Project" in row) || typeof row.Project === "string") &&
      (!("Health" in row) || typeof row.Health === "string") &&
      (!("ExitCode" in row) || typeof row.ExitCode === "number")
    );
  }
  if (!rows.every(valid)) throw new Error("invalid compose ps row");
  return rows;
}

/** Every container of a repo's compose project, or why they can't be listed. */
async function composeRows(repo: Repo): Promise<ComposeRow[] | string> {
  const problem = await dockerUnavailable();
  if (problem) return problem;
  if (!existsSync(repo.path)) return `${tilde(repo.path)} does not exist`;
  if (!repo.composeFile || !existsSync(repo.composeFile))
    return `compose file ${tilde(repo.composeFile ?? "")} does not exist`;
  const r = await run("docker", ["compose", "-f", repo.composeFile, "ps", "--all", "--format", "json"], {
    cwd: repo.path,
    timeoutMs: 60_000,
  });
  if (r.code !== 0) return firstLine(r, `docker compose ps exited with ${r.code}`);
  try {
    return parseRows(r.stdout);
  } catch {
    return "docker compose ps printed something other than JSON";
  }
}

const isRunning = (row: { State: string }) => row.State === "running";

/** Running state of each compose service in a repo; a running container wins over stopped ones. */
export async function composeStates(repo: Repo): Promise<Map<string, ComposeRow> | string> {
  const rows = await composeRows(repo);
  if (typeof rows === "string") return rows;
  const out = new Map<string, ComposeRow>();
  for (const row of rows) if (!out.has(row.Service) || isRunning(row)) out.set(row.Service, row);
  return out;
}

/** A manual restart preserves the container ID but changes StartedAt. Inspect only identity fields. */
async function inspectContainer(id: string): Promise<OwnedContainer | undefined | string> {
  if (!/^(?:[a-f0-9]{12}|[a-f0-9]{64})$/.test(id)) return "invalid Docker container ID";
  const format =
    '{{.Id}}\t{{.State.StartedAt}}\t{{.State.Status}}\t{{index .Config.Labels "com.docker.compose.project"}}\t{{index .Config.Labels "com.docker.compose.service"}}';
  const r = await run("docker", ["inspect", "--type", "container", "--format", format, id], { timeoutMs: 15_000 });
  if (r.code !== 0) {
    if (/no such (container|object)/i.test(r.stderr)) return;
    return firstLine(r, "docker inspect failed");
  }
  const [full, startedAt, state, project, service] = r.stdout.trimEnd().split("\t");
  if (!full?.startsWith(id) || !/^[a-f0-9]{64}$/.test(full) || !startedAt || !state || !project || !service)
    return `cannot verify container ${id}`;
  if (state !== "running") return;
  return { id: full, project, service, startedAt };
}

async function verifyOwned(containers: OwnedContainer[]) {
  const live: OwnedContainer[] = [];
  const gone: OwnedContainer[] = [];
  for (const c of containers) {
    const current = await inspectContainer(c.id);
    if (typeof current === "string") return current;
    if (current && current.project === c.project && current.service === c.service && current.startedAt === c.startedAt)
      live.push(c);
    else gone.push(c);
  }
  return { live, gone };
}

/** Stops exactly these containers. Never a whole project, never their dependencies or dependents. */
async function stopContainers(ids: string[]): Promise<Result> {
  return run("docker", ["stop", ...ids], { timeoutMs: 300_000 });
}

// ---------- selection ----------

/** `named` is true when the pick listed services, false for a bare repo or the whole client. */
export type Target = { repo: Repo; svc: Service; named: boolean };

/** Turns picks into services. `fallback` decides what a bare repo name means for this command. */
export function targets(client: Client, picks: Pick[], fallback: "up" | "all"): Target[] {
  const chosen = picks.length ? picks : [...client.repos.values()].map((repo) => ({ repo, services: undefined }));
  const out: Target[] = [];
  for (const { repo, services } of chosen) {
    const names = services ?? (fallback === "up" ? repo.up : [...repo.services.keys()]);
    for (const n of names) {
      const svc = repo.services.get(n);
      if (svc) out.push({ repo, svc, named: !!services });
    }
  }
  return out;
}

/** Narrows targets to those running now; keeps everything that can't be checked. */
async function onlyRunning(list: Target[]): Promise<Target[]> {
  const units = list.some((t) => t.svc.kind === "run") ? await activeUnits() : new Set<string>();
  const composeByRepo = new Map<Repo, Map<string, ComposeRow> | string>();
  const out: Target[] = [];
  for (const t of list) {
    if (t.svc.kind === "run") {
      if (units.has(unitName(t.repo, t.svc.name)) || unitsProblem.has(units)) out.push(t);
      continue;
    }
    if (!composeByRepo.has(t.repo)) composeByRepo.set(t.repo, await composeStates(t.repo));
    const states = composeByRepo.get(t.repo)!;
    if (typeof states === "string" || states.get(t.svc.name)?.State === "running") out.push(t);
  }
  return out;
}

/** Targets stand started that are running now: active units and recorded containers that are still up. */
async function ownedRunning(list: Target[]): Promise<Target[]> {
  const units = list.some((t) => t.svc.kind === "run") ? await activeUnits() : new Set<string>();
  const owned = new Map<Repo, Set<string>>();
  const out: Target[] = [];
  for (const t of list) {
    if (t.svc.kind === "run") {
      if (units.has(unitName(t.repo, t.svc.name))) out.push(t);
      continue;
    }
    if (!owned.has(t.repo)) {
      const rec = composeRecord(t.repo.client, t.repo.name);
      const checked = rec ? await verifyOwned(rec.containers) : { live: [] };
      // When docker can't be asked, trust the record; the stop will report the problem.
      const live = typeof checked === "string" ? rec!.containers : checked.live;
      owned.set(t.repo, new Set(live.map((c) => c.service)));
    }
    if (owned.get(t.repo)!.has(t.svc.name)) out.push(t);
  }
  return out;
}

// ---------- up: plan ----------

/** not-started: the plan had a blocked service, so nothing was started. */
export type UpStatus = "ready" | "running" | "already-running" | "blocked" | "not-started" | "failed" | "timeout";

/** One target in `stand up`, as printed by --json. */
export type UpItem = {
  client: string;
  repo: string;
  service: string;
  kind: Service["kind"];
  action: "start" | "skip" | "blocked";
  reason?: string;
  port?: number;
  ports?: number[];
  unit?: string;
  cwd: string;
  log?: string;
  composeFile?: string;
  build?: boolean;
  result?: { status: UpStatus; detail?: string; elapsedMs?: number };
};

/** `command` stays out of the JSON: run commands can carry secrets. */
type Step = { t: Target; item: UpItem };
type ComposeGroup = { repo: Repo; steps: Step[]; before: ComposeRow[] };
type Plan = { steps: Step[]; compose: ComposeGroup[]; mise?: string };

/** Decides what `up` would do for every target without changing anything. `freed` ports count as closed. */
async function planUp(cfg: Config, list: Target[], build = false, freed = new Set<number>()): Promise<Plan> {
  const steps: Step[] = [];
  const compose: ComposeGroup[] = [];
  const claimed = new Map<number, string>();
  const units = list.some((t) => t.svc.kind === "run") ? await activeUnits() : new Set<string>();
  const mise = which("mise");
  const busy = async (port: number) => !freed.has(port) && (await portOpen(port));

  const base = (t: Target): UpItem => ({
    client: t.repo.client,
    repo: t.repo.name,
    service: t.svc.name,
    kind: t.svc.kind,
    action: "start",
    cwd: t.repo.path,
  });
  const block = (item: UpItem, reason: string) => Object.assign(item, { action: "blocked" as const, reason });

  // Compose first, one docker call per repo, so its build output stays readable.
  for (const [repo, group] of byRepo(list.filter((t) => t.svc.kind === "compose"))) {
    const rows = await composeRows(repo);
    const g: ComposeGroup = { repo, steps: [], before: typeof rows === "string" ? [] : rows };
    for (const t of group) {
      const svc = t.svc as ComposeService;
      const item: UpItem = { ...base(t), ports: svc.ports, composeFile: repo.composeFile, build: build || undefined };
      g.steps.push({ t, item });
      if (typeof rows === "string") block(item, rows);
      else if (rows.some((r) => r.Service === svc.name && isRunning(r))) {
        if (build) continue;
        // Already running isn't the same as ready: say what is still missing, and up will wait for it.
        const row = rows.find((r) => r.Service === svc.name && isRunning(r))!;
        const closed: number[] = [];
        for (const p of svc.ports) if (!(await portOpen(p))) closed.push(p);
        const missing =
          row.Health === "unhealthy" || row.Health === "starting"
            ? `it is ${row.Health}`
            : closed.length
              ? `:${closed.join(", :")} is closed`
              : "";
        Object.assign(item, {
          action: "skip",
          reason: missing ? `already running, but ${missing}` : "already running",
        });
      } else {
        for (const p of svc.ports) {
          if (claimed.has(p)) block(item, `wants :${p}, which ${claimed.get(p)} is about to use`);
          else if (await busy(p)) block(item, `:${p} is in use by ${await whoHasPort(cfg, p, units, repo.client)}`);
          if (item.action === "blocked") break;
        }
        if (item.action === "start")
          for (const p of svc.ports) claimed.set(p, `${repo.client} ${label(repo, svc.name)}`);
      }
    }
    compose.push(g);
    steps.push(...g.steps);
  }

  for (const t of list) {
    if (t.svc.kind !== "run") continue;
    const svc = t.svc;
    const unit = unitName(t.repo, svc.name);
    const item: UpItem = { ...base(t), port: svc.port, unit, log: logFile(t.repo, svc.name) };
    // mise exec picks up the repo's own tool versions (Node 20 in one repo, 26 in another).
    steps.push({ t, item });
    const port = svc.port;
    if (unitsProblem.has(units)) block(item, unitsProblem.get(units)!);
    else if (units.has(unit)) {
      const closed = port && !(await portOpen(port));
      Object.assign(item, {
        action: "skip",
        reason: closed ? `already running, but :${port} is closed` : "already running",
      });
    } else if (!which("systemd-run")) block(item, "systemd-run is missing from PATH");
    else if (!existsSync(t.repo.path)) block(item, `${tilde(t.repo.path)} does not exist`);
    else if (port && claimed.has(port)) block(item, `wants :${port}, which ${claimed.get(port)} is about to use`);
    else if (port && (await busy(port)))
      block(item, `:${port} is in use by ${await whoHasPort(cfg, port, units, t.repo.client)}`);
    else if (port) claimed.set(port, `${t.repo.client} ${label(t.repo, svc.name)}`);
  }
  return { steps, compose, mise };
}

function printPlan(plan: Plan) {
  const rows = plan.steps.map(({ item }) => {
    const name = bold(`${item.repo}:${item.service}`);
    const where = item.kind === "run" ? `unit ${item.unit}` : `docker compose ${tilde(item.composeFile ?? "")}`;
    const ports = item.port ? `:${item.port}` : item.ports?.length ? `:${item.ports.join(",")}` : "";
    if (item.action === "start") return [green(item.build ? "build + start" : "start"), name, dim(ports), dim(`${where}  in ${tilde(item.cwd)}`)];
    if (item.action === "skip") return [dim("skip"), name, dim(ports), dim(item.reason ?? "")];
    return [red("blocked"), name, dim(ports), red(item.reason ?? "")];
  });
  say(table(rows, "  "));
}

// ---------- up: run ----------

export async function up(
  cfg: Config,
  list: Target[],
  timeoutSec: number,
  options: PlanOptions & { build?: boolean; from?: Client } = { dryRun: false, json: false },
): Promise<boolean> {
  const prev = toStderr;
  toStderr = options.json;
  try {
    let items: UpItem[] = [];
    let good = true;
    const { from } = options;
    // What a plain `stand down <from>` covers, and the part of it that is running now.
    const leaving = from ? targets(from, [], "all") : [];
    const stopping = list.length ? await ownedRunning(leaving) : [];
    if (!list.length) warn("Nothing to start: no services picked. Run stand list to see them.");
    else {
      const ports = stopping.flatMap(({ svc }) => (svc.kind === "compose" ? svc.ports : (svc.port ?? [])));
      let plan = await planUp(cfg, list, options.build, new Set(ports));
      let mode = planMode(options, plan.steps.map((s) => s.item));
      let stopped = true;
      const kept = stopping.length && mode === "blocked" ? `, and ${from!.name} was left running` : "";
      if (from && mode === "execute") {
        stopped = await down(leaving);
        // Plan again now that the ports are really free, or still held by something else.
        plan = await planUp(cfg, list, options.build);
        mode = planMode(options, plan.steps.map((s) => s.item));
      }
      items = plan.steps.map((s) => s.item);
      if (!stopped) {
        good = false;
        const detail = `could not stop everything in ${from!.name}`;
        fail(`Nothing was started: ${detail}.`);
        for (const item of items) item.result = { status: "not-started", detail };
      } else if (mode === "execute") good = await execute(plan, timeoutSec);
      else {
        if (options.dryRun)
          for (const t of stopping) say(`  ${yellow("stop")}  ${bold(`${t.repo.client} ${label(t.repo, t.svc.name)}`)}`);
        printPlan(plan);
        good = mode === "preview";
        if (mode === "blocked" && !options.dryRun)
          for (const { item } of plan.steps)
            item.result =
              item.action === "blocked"
                ? { status: "blocked", detail: item.reason }
                : item.action === "skip"
                  ? { status: "already-running" }
                  : { status: "not-started", detail: "another service in this plan is blocked" };
        const fix = good ? "" : " Fix or leave out the blocked services.";
        say(dim(`${options.dryRun ? "Dry run: nothing was started." : `Nothing was started${kept}.`}${fix}`));
      }
    }
    if (options.json) {
      const services = stopping.map((t) => label(t.repo, t.svc.name));
      printResult("up", good, items, options.dryRun, from && { from: { client: from.name, services } });
    }
    return good;
  } finally {
    toStderr = prev;
  }
}

async function execute(plan: Plan, timeoutSec: number): Promise<boolean> {
  const composeWaits = new Map<Repo, Promise<void>[]>();
  const waitFor = (repo: Repo, steps: Step[]) =>
    composeWaits.set(repo, [...(composeWaits.get(repo) ?? []), waitCompose(repo, steps, timeoutSec, setResult)]);
  const setResult = (item: UpItem, status: UpStatus, detail?: string, elapsedMs?: number) =>
    (item.result = { status, ...(detail ? { detail } : {}), ...(elapsedMs !== undefined ? { elapsedMs } : {}) });
  let good = true;

  for (const g of plan.compose) {
    const existing = g.steps.filter((s) => s.item.action === "skip");
    if (existing.length) waitFor(g.repo, existing);
    const start = g.steps.filter((s) => s.item.action === "start");
    if (!start.length) continue;
    const names = start.map((s) => s.t.svc.name);
    const build = start[0].item.build;
    const flag = build ? "--build" : "--no-recreate";
    // A rebuild may replace a container. Only carry ownership forward for verified Stand services.
    if (build) {
      const record = composeRecord(g.repo.client, g.repo.name);
      const checked = await verifyOwned(record?.containers ?? []);
      if (typeof checked === "string") {
        fail(checked);
        for (const s of start) setResult(s.item, "failed", checked);
        continue;
      }
      g.before = g.before.filter((row) =>
        !row.ID || !checked.live.some((c) => sameId(c.id, row.ID!) && names.includes(c.service)),
      );
    }
    say(dim(`docker compose up -d ${flag} ${names.join(" ")}  (${tilde(g.repo.path)})`));
    const code = await attach(
      "docker",
      ["compose", "-f", g.repo.composeFile!, "up", "-d", flag, ...names],
      g.repo.path,
      toStderr ? 2 : "inherit",
    );
    // Record what came up even when compose failed part way, so down can clean up after it.
    const after = await recordStarted(g);
    if (code !== 0) {
      good = false;
      fail(`${bold(g.repo.name)} docker compose exited with ${code}`);
      // Some containers may have started anyway. Wait for those as usual.
      const up = typeof after === "string" ? [] : after.filter(isRunning).map((row) => row.Service);
      const alive = start.filter((s) => up.includes(s.t.svc.name));
      if (alive.length) waitFor(g.repo, alive);
      for (const s of start)
        if (!alive.includes(s)) setResult(s.item, "failed", `docker compose up exited with ${code}`);
      continue;
    }
    if (typeof after === "string") {
      const message = `started, but could not record container ownership: ${after}`;
      fail(`${bold(g.repo.name)} ${message}`);
      for (const s of start) setResult(s.item, "failed", message);
      continue;
    }
    ok(`${bold(g.repo.name)} containers started: ${names.join(", ")}`);
    waitFor(g.repo, start);
  }

  // Run services often need their own repo's containers, so start them once those have settled. A failed container
  // is reported but doesn't hold them back: Stand can't tell which containers a run service really needs.
  const runs = plan.steps.filter((s) => s.t.svc.kind === "run");
  const starting = runs.filter((s) => s.item.action === "start").length;
  if (starting) say(dim(`waiting for ${plural(starting, "service")}…`));
  await Promise.all([
    ...[...composeWaits.values()].flat(),
    ...runs.map(async (s) => {
      const { item, t } = s;
      if (item.action === "skip") {
        if (item.port) return waitRun(s, timeoutSec, setResult);
        ok(`${bold(label(t.repo, t.svc.name))} already running`);
        return setResult(item, "already-running");
      }
      await Promise.all(composeWaits.get(t.repo) ?? []);
      try {
        if (await startRun(s, plan.mise, setResult)) await waitRun(s, timeoutSec, setResult);
      } catch (error) {
        // Keep one service's error, such as an unwritable log, from ending up while others are still starting.
        const why = error instanceof Error ? error.message : String(error);
        fail(`${bold(label(t.repo, t.svc.name))} ${why}`);
        setResult(item, "failed", why);
      }
    }),
  ]);
  return (
    good &&
    plan.steps.every((s) => s.item.result && ["ready", "running", "already-running"].includes(s.item.result.status))
  );
}

/** Starts a run service as a transient systemd unit and records it. */
async function startRun({ t, item }: Step, mise: string | undefined, setResult: SetResult): Promise<boolean> {
  const svc = t.svc as RunService;
  const log = item.log!;
  mkdirSync(join(stateDir(), "logs"), { recursive: true });
  if (existsSync(log)) renameSync(log, log + ".1");
  writeFileSync(log, `--- stand: ${label(t.repo, svc.name)}  (${new Date().toISOString()})\n`, { mode: 0o600 });
  // A failed unit with the same name would make systemd-run refuse.
  await run("systemctl", ["--user", "reset-failed", item.unit!]);
  const r = await run("systemd-run", [
    "--user",
    "--quiet",
    "--collect",
    `--unit=${item.unit}`,
    `--description=stand ${t.repo.client} ${label(t.repo, svc.name)}`,
    `--working-directory=${t.repo.path}`,
    `--property=StandardOutput=append:${log}`,
    `--property=StandardError=append:${log}`,
    "--property=TimeoutStopSec=15",
    `--setenv=PATH=${process.env.PATH ?? ""}`,
    `--setenv=HOME=${homedir()}`,
    ...(mise ? [mise, "exec", "--"] : []),
    "sh",
    "-c",
    // systemd expands ${VAR} and turns $$ into $, so double every $ to hand the shell the original command.
    svc.run.replaceAll("$", () => "$$"),
  ]);
  if (r.code !== 0) {
    const why = firstLine(r, `systemd-run exited with ${r.code}`);
    fail(`${bold(label(t.repo, svc.name))} systemd-run failed: ${why}`);
    setResult(item, "failed", `systemd-run failed: ${why}`);
    return false;
  }
  recordUnit({
    unit: item.unit!,
    client: t.repo.client,
    repo: t.repo.name,
    service: svc.name,
    invocation: await invocation(item.unit!),
    startedAt: new Date().toISOString(),
  });
  return true;
}

/** Records containers that are running now but whose service had no running container before `up`. */
async function recordStarted(g: ComposeGroup): Promise<ComposeRow[] | string> {
  const after = await composeRows(g.repo);
  if (typeof after === "string") return after;
  if (after.some((row) => isRunning(row) && (!row.ID || !row.Project))) return "missing container ID or project";
  const wasRunning = new Set(g.before.filter(isRunning).map((r) => r.Service));
  const added: OwnedContainer[] = [];
  let problem: string | undefined;
  for (const row of after) {
    if (!isRunning(row) || wasRunning.has(row.Service) || !row.ID) continue;
    const current = await inspectContainer(row.ID);
    if (typeof current === "string") problem = current;
    else if (current && current.project === row.Project && current.service === row.Service) added.push(current);
    else problem = `could not verify ${row.Service} after startup`;
  }
  addContainers({ client: g.repo.client, repo: g.repo.name, file: g.repo.composeFile!, dir: g.repo.path }, added);
  return problem ?? after;
}

type SetResult = (item: UpItem, status: UpStatus, detail?: string, elapsedMs?: number) => void;

async function waitRun(s: Step, timeoutSec: number, setResult: SetResult): Promise<void> {
  const { t, item } = s;
  const unit = item.unit!;
  const port = item.port;
  const name = bold(label(t.repo, t.svc.name));
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const secs = () => `${Math.round(elapsed() / 1000)}s`;
  let holder: string | undefined;
  while (elapsed() < timeoutSec * 1000) {
    await sleep(500);
    const state = await unitState(unit);
    if (!isUp(state)) {
      forgetUnit(unit);
      fail(
        `${name} ${item.action === "skip" ? "stopped" : "stopped right after starting"}. Last lines of ${tilde(item.log!)}:`,
      );
      say(dim((await lastLines(item.log!)).replace(/^/gm, "    ")));
      return setResult(item, "failed", `exited (${state}) before it was ready`, elapsed());
    }
    if (!port) {
      if (elapsed() >= Math.min(2000, timeoutSec * 1000)) {
        ok(`${name} running ${dim("(no port to check)")}`);
        return setResult(item, "running", "no port to check", elapsed());
      }
      continue;
    }
    if (!(await portOpen(port))) continue;
    // Only call it ready when the listener is this unit's process, not something that grabbed the port meanwhile.
    const pids = await portPids(port);
    if (!pids || pids.some((pid) => inUnit(pid, unit))) {
      if (item.action === "skip") {
        ok(`${name} already running on :${port}`);
        return setResult(item, "already-running");
      }
      ok(`${name} ready on ${green(`http://localhost:${port}`)} ${dim(secs())}`);
      return setResult(item, "ready", `http://localhost:${port}`, elapsed());
    }
    holder = (await portOwner(port)) ?? "another process";
  }
  const why = holder ? `:${port} is open but held by ${holder}` : `:${port} is still closed`;
  fail(
    `${name} not ready after ${secs()}: ${why}. It is still running; watch it with: stand logs ${t.repo.client} ${label(t.repo, t.svc.name)}`,
  );
  setResult(item, "timeout", why, elapsed());
}

async function waitCompose(repo: Repo, steps: Step[], timeoutSec: number, setResult: SetResult): Promise<void> {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const pending = new Map(steps.map((s) => [s.t.svc.name, s]));
  const why = new Map<string, string>();
  const done = (svc: string, status: UpStatus, detail?: string) => {
    const s = pending.get(svc)!;
    pending.delete(svc);
    setResult(s.item, status, detail, elapsed());
  };
  while (pending.size && elapsed() < timeoutSec * 1000) {
    await sleep(500);
    const rows = await composeRows(repo);
    if (typeof rows === "string") {
      why.set("*", rows);
      continue;
    }
    for (const [svc, s] of [...pending]) {
      const name = bold(label(repo, svc));
      const mine = rows.filter((r) => r.Service === svc);
      const up = mine.find(isRunning);
      if (!up) {
        const dead = mine.find((r) => r.State === "exited" || r.State === "dead");
        if (dead) {
          const code = dead.ExitCode !== undefined ? ` with code ${dead.ExitCode}` : "";
          fail(`${name} container exited${code}. Last lines:`);
          const r = await run(
            "docker",
            ["compose", "-f", repo.composeFile!, "logs", "--no-color", "--tail", "20", svc],
            {
              cwd: repo.path,
              timeoutMs: 30_000,
            },
          );
          say(dim((r.stdout + r.stderr).trimEnd().replace(/^/gm, "    ")));
          done(svc, "failed", `container exited${code}`);
        } else why.set(svc, mine[0] ? `container is ${mine[0].State}` : "no container");
        continue;
      }
      if (up.Health === "unhealthy") {
        fail(`${name} container is unhealthy. See: stand logs ${repo.client} ${label(repo, svc)}`);
        done(svc, "failed", "unhealthy");
        continue;
      }
      if (up.Health === "starting") {
        why.set(svc, "health check still starting");
        continue;
      }
      const ports = (s.t.svc as ComposeService).ports;
      const closed: number[] = [];
      for (const p of ports) if (!(await portOpen(p))) closed.push(p);
      if (closed.length) {
        why.set(svc, `:${closed.join(", :")} still closed`);
        continue;
      }
      // Without a port or health check, only time shows it didn't crash on start.
      if (s.item.action === "skip") {
        ok(`${name} already running`);
        done(svc, "already-running");
        continue;
      }
      if (!ports.length && !up.Health && elapsed() < Math.min(2000, timeoutSec * 1000)) continue;
      ok(
        `${name} ready${ports.length ? ` on ${green(`http://localhost:${ports[0]}`)}` : ""} ${dim(`${Math.round(elapsed() / 1000)}s`)}`,
      );
      done(svc, ports.length || up.Health ? "ready" : "running");
    }
  }
  for (const svc of [...pending.keys()]) {
    const detail = why.get(svc) ?? why.get("*") ?? "not running";
    fail(`${bold(label(repo, svc))} not ready after ${Math.round(elapsed() / 1000)}s: ${detail}`);
    done(svc, "timeout", detail);
  }
}

// ---------- down ----------

/**
 * Stops services.
 * - run services: the unit `stand-<client>-<repo>-<service>` is stopped if active.
 * - compose services named in a pick (repo:svc) are stopped even if stand didn't start them, because you named them.
 *   Only their own containers stop; dependencies and dependents keep running.
 * - a bare repo or the whole client stops only containers stand recorded starting (including dependencies it
 *   brought up) that are still the same container. Anything else is left running and listed.
 */
export async function down(list: Target[]): Promise<boolean> {
  let good = true;
  let stopped = 0;

  const runs = list.filter((t) => t.svc.kind === "run");
  if (runs.length) {
    const units = await activeUnits();
    if (unitsProblem.has(units)) {
      fail(`can't stop ${runs.map((t) => label(t.repo, t.svc.name)).join(", ")}: ${unitsProblem.get(units)}`);
      good = false;
    } else
      for (const t of runs) {
        const unit = unitName(t.repo, t.svc.name);
        if (!units.has(unit)) continue;
        if (await stopUnit(unit, label(t.repo, t.svc.name))) stopped++;
        else good = false;
      }
  }

  for (const [repo, group] of byRepo(list.filter((t) => t.svc.kind === "compose"))) {
    const r = await downCompose(repo, group);
    good &&= r.good;
    stopped += r.stopped;
  }

  for (const problem of recordProblems.splice(0)) {
    fail(problem);
    good = false;
  }
  if (!stopped && good) say(dim("Nothing was running."));
  return good;
}

async function downCompose(repo: Repo, group: Target[]): Promise<{ good: boolean; stopped: number }> {
  const named = group.filter((t) => t.named).map((t) => t.svc.name);
  const bare = group.some((t) => !t.named);
  const owned = bare ? (composeRecord(repo.client, repo.name)?.containers ?? []) : [];
  const problem = await dockerUnavailable();
  if (problem) {
    // Nothing stand knows of could be affected, so there is nothing to report.
    if (!named.length && !owned.length) return { good: true, stopped: 0 };
    fail(`${bold(repo.name)} ${problem}`);
    return { good: false, stopped: 0 };
  }

  let good = true;
  const stop = new Map<string, string>(); // container id -> service
  const has = (id: string) => [...stop.keys()].some((k) => sameId(k, id));
  if (owned.length) {
    const checked = await verifyOwned(owned);
    if (typeof checked === "string") {
      fail(`${bold(repo.name)} ${checked}`);
      return { good: false, stopped: 0 };
    }
    for (const c of checked.live) stop.set(c.id, c.service);
    forget(repo.client, repo.name, checked.gone);
  }

  const rows = await composeRows(repo);
  if (typeof rows === "string") {
    // The compose file may be missing on this branch; recorded containers can still be stopped by id.
    if (named.length) {
      fail(`${bold(repo.name)} ${rows}`);
      good = false;
    }
  } else {
    for (const row of rows)
      if (isRunning(row) && row.ID && named.includes(row.Service) && !has(row.ID)) stop.set(row.ID, row.Service);
    const targeted = new Set(group.map((t) => t.svc.name));
    const left = rows.filter((r) => isRunning(r) && targeted.has(r.Service) && r.ID && !has(r.ID));
    if (left.length)
      say(
        dim(
          `  ${repo.name}: left running, not started by stand: ${[...new Set(left.map((r) => r.Service))].join(", ")}`,
        ),
      );
  }

  if (!stop.size) return { good, stopped: 0 };
  const res = await stopContainers([...stop.keys()]);
  if (res.code !== 0) {
    fail(`${bold(repo.name)} docker stop failed: ${firstLine(res, `exit ${res.code}`)}`);
    return { good: false, stopped: 0 };
  }
  forget(
    repo.client,
    repo.name,
    [...stop.keys()].map((id) => ({ id })),
  );
  ok(`${bold(repo.name)} containers stopped: ${[...new Set(stop.values())].join(", ")}`);
  return { good, stopped: 1 };
}

/** Drops containers from a repo's record by id. */
const forget = (client: string, repo: string, list: { id: string }[]) =>
  list.length && pruneContainers(client, repo, (c) => !list.some((x) => sameId(x.id, c.id)));

/** Stop only recorded invocations and containers, even if their config is gone. */
export async function downAll(): Promise<boolean> {
  let good = true;
  let stopped = 0;

  const records = unitRecords();
  if (records.length) {
    const units = await activeUnits();
    if (unitsProblem.has(units)) {
      fail(`can't stop services: ${unitsProblem.get(units)}`);
      good = false;
    } else
      for (const rec of records) {
        if (!units.has(rec.unit)) {
          forgetUnit(rec.unit);
          continue;
        }
        const current = await invocation(rec.unit);
        if (!current || !rec.invocation) {
          fail(`Cannot verify ownership of ${rec.unit}, left running`);
          good = false;
        } else if (current !== rec.invocation) {
          forgetUnit(rec.unit);
          warn(`${rec.unit} has been replaced, left running`);
        } else if (await stopUnit(rec.unit, `${rec.client} ${rec.repo}:${rec.service}`)) stopped++;
        else good = false;
      }
  }

  const owned = composeRecords().filter((r) => r.containers.length);
  if (owned.length) {
    const problem = await dockerUnavailable();
    if (problem) {
      fail(
        `can't check ${plural(
          owned.reduce((n, r) => n + r.containers.length, 0),
          "container",
        )} stand started: ${problem}`,
      );
      good = false;
    } else
      for (const rec of owned) {
        const checked = await verifyOwned(rec.containers);
        if (typeof checked === "string") {
          fail(`${bold(`${rec.client} ${rec.repo}`)} ${checked}`);
          good = false;
          continue;
        }
        forget(rec.client, rec.repo, checked.gone);
        if (!checked.live.length) continue;
        const res = await stopContainers(checked.live.map((c) => c.id));
        if (res.code !== 0) {
          fail(`${bold(`${rec.client} ${rec.repo}`)} docker stop failed: ${firstLine(res, `exit ${res.code}`)}`);
          good = false;
          continue;
        }
        forget(rec.client, rec.repo, checked.live);
        ok(
          `${bold(`${rec.client} ${rec.repo}`)} containers stopped: ${[...new Set(checked.live.map((c) => c.service))].join(", ")}`,
        );
        stopped++;
      }
  }

  for (const p of recordProblems.splice(0)) {
    warn(p);
    good = false;
  }
  if (!stopped && good) say(dim("Nothing stand started is running."));
  return good;
}

// ---------- restart / logs ----------

/**
 * Named services restart as named. A bare repo (or the whole client) restarts what stand started there and is
 * running now, or the repo's `up` services when none are. Services stand didn't start are not touched.
 */
export async function restart(cfg: Config, client: Client, picks: Pick[], timeoutSec: number): Promise<boolean> {
  const chosen = picks.length ? picks : [...client.repos.values()].map((repo) => ({ repo, services: undefined }));
  const list: Target[] = [];
  for (const pick of chosen) {
    if (pick.services) {
      list.push(...targets(client, [pick], "up"));
      continue;
    }
    const running = await ownedRunning(targets(client, [pick], "all"));
    list.push(...(running.length ? running : targets(client, [pick], "up")));
  }
  const stopped = await down(list);
  return stopped && (await up(cfg, list, timeoutSec));
}

export async function logs(client: Client, picks: Pick[], lines: number, follow: boolean): Promise<number> {
  const explicit = picks.some((p) => p.services);
  let list = targets(client, picks, "all");
  if (!explicit) {
    const running = await onlyRunning(list);
    list = running.length ? running : targets(client, picks, "up");
  }
  const files = list
    .filter((t) => t.svc.kind === "run")
    .map((t) => logFile(t.repo, t.svc.name))
    .filter((f) => existsSync(f));
  const composeGroups = byRepo(list.filter((t) => t.svc.kind === "compose"));
  let failed = false;
  const ready: [Repo, Target[]][] = [];
  for (const [repo, group] of composeGroups) {
    const problem =
      (await dockerUnavailable()) ??
      (repo.composeFile && !existsSync(repo.composeFile)
        ? `compose file ${tilde(repo.composeFile)} does not exist`
        : undefined);
    if (problem) {
      fail(`${bold(repo.name)} logs for ${group.map((t) => t.svc.name).join(", ")} unavailable: ${problem}`);
      failed = true;
    } else ready.push([repo, group]);
  }
  if (failed && follow) return 1;
  if (!files.length && !ready.length) {
    if (!failed) warn("No logs yet. Logs appear once a service has been started with stand up.");
    return 1;
  }
  const jobs: Promise<number>[] = [];
  if (files.length) jobs.push(attach("tail", ["-n", String(lines), ...(follow ? ["-F"] : []), ...files]));
  for (const [repo, group] of ready)
    jobs.push(
      attach(
        "docker",
        [
          "compose",
          "-f",
          repo.composeFile!,
          "logs",
          "--tail",
          String(lines),
          ...(follow ? ["-f"] : []),
          ...group.map((t) => t.svc.name),
        ],
        repo.path,
      ),
    );
  const codes = await Promise.all(jobs);
  return codes.find((c) => c !== 0 && c !== 130) ?? (failed ? 1 : 0);
}

// ---------- status ----------

export type ServiceStatus = {
  name: string;
  kind: Service["kind"];
  port?: number;
  ports?: number[];
  /** not-listening: the unit is active but its port is closed. failed: the container is restarting or dead. */
  state: "running" | "stopped" | "port-taken" | "not-listening" | "failed" | "unknown";
  detail?: string;
};

/** Running state of every service in a repo. */
export async function repoServices(repo: Repo, units: Set<string>): Promise<ServiceStatus[]> {
  const out: ServiceStatus[] = [];
  let composeInfo: ComposeRow[] | string | undefined;
  for (const svc of repo.services.values()) {
    if (svc.kind === "run") {
      const base = { name: svc.name, kind: "run" as const, port: svc.port };
      if (unitsProblem.has(units)) out.push({ ...base, state: "unknown", detail: unitsProblem.get(units) });
      else if (units.has(unitName(repo, svc.name))) {
        if (svc.port && !(await portOpen(svc.port)))
          out.push({ ...base, state: "not-listening", detail: `unit is active but :${svc.port} is closed` });
        else {
          const pids = svc.port && (await portPids(svc.port));
          if (pids && !pids.some((pid) => inUnit(pid, unitName(repo, svc.name))))
            out.push({ ...base, state: "port-taken", detail: (await portOwner(svc.port!)) ?? "another process" });
          else out.push({ ...base, state: "running" });
        }
      } else if (svc.port && (await portOpen(svc.port)))
        out.push({ ...base, state: "port-taken", detail: (await portOwner(svc.port)) ?? "another process" });
      else out.push({ ...base, state: "stopped" });
      continue;
    }
    composeInfo ??= await composeRows(repo);
    const base = { name: svc.name, kind: "compose" as const, ports: svc.ports };
    if (typeof composeInfo === "string") {
      out.push({ ...base, state: "unknown", detail: composeInfo });
      continue;
    }
    const mine = composeInfo.filter((r) => r.Service === svc.name);
    const row = mine.find(isRunning) ?? mine[0];
    if (row && isRunning(row)) {
      const closed: number[] = [];
      for (const port of svc.ports) if (!(await portOpen(port))) closed.push(port);
      if (row.Health === "unhealthy") out.push({ ...base, state: "failed", detail: row.Health });
      else if (closed.length) out.push({ ...base, state: "not-listening", detail: `:${closed.join(", :")} closed` });
      else out.push({ ...base, state: "running", detail: row.Health || undefined });
    } else if (row && (row.State === "restarting" || row.State === "dead"))
      out.push({ ...base, state: "failed", detail: row.State });
    else {
      let taken: number | undefined;
      for (const p of svc.ports) if (await portOpen(p)) taken ??= p;
      if (taken)
        out.push({
          ...base,
          state: "port-taken",
          detail: `:${taken} by ${(await portOwner(taken)) ?? "another process"}`,
        });
      else out.push({ ...base, state: "stopped" });
    }
  }
  return out;
}

/** One-line summary of a repo's services for `stand status`. */
export function formatServices(list: ServiceStatus[]): string {
  if (!list.length) return dim("no services");
  const compose = list.filter((s) => s.kind === "compose");
  const parts: string[] = [];
  const runs = list.filter((s) => s.kind === "run");
  const runUnknown = runs.find((s) => s.state === "unknown");
  if (runUnknown) parts.push(red(runUnknown.detail ?? "systemd unavailable"));
  else
    for (const s of runs) {
      const port = s.port ? `:${s.port}` : "";
      if (s.state === "running") parts.push(green(`● ${s.name}${port}`));
      else if (s.state === "not-listening") parts.push(yellow(`◐ ${s.name}${port} not listening`));
      else if (s.state === "port-taken") parts.push(yellow(`○ ${s.name}${port} taken by ${s.detail}`));
      else parts.push(dim(`· ${s.name}${port}`));
    }
  if (compose.length) {
    const unknown = compose.find((s) => s.state === "unknown");
    if (unknown) parts.push(red(`docker: ${unknown.detail?.split(". ")[0]}`));
    else {
      const running = compose.filter((s) => s.state === "running");
      for (const s of running)
        parts.push(green(`● ${s.name}`) + (s.detail && s.detail !== "healthy" ? yellow(` ${s.detail}`) : ""));
      for (const s of compose.filter((s) => s.state === "not-listening")) parts.push(yellow(`◐ ${s.name} ${s.detail}`));
      for (const s of compose.filter((s) => s.state === "failed")) parts.push(red(`✗ ${s.name} ${s.detail}`));
      for (const s of compose.filter((s) => s.state === "port-taken")) parts.push(yellow(`○ ${s.name} ${s.detail}`));
      const stopped = compose.filter((s) => s.state === "stopped").length;
      if (stopped) parts.push(dim(running.length ? `+${stopped} stopped` : `${stopped} containers stopped`));
    }
  }
  return parts.join("  ");
}

function byRepo(list: Target[]): Map<Repo, Target[]> {
  const m = new Map<Repo, Target[]>();
  for (const t of list) {
    if (!m.has(t.repo)) m.set(t.repo, []);
    m.get(t.repo)!.push(t);
  }
  return m;
}
