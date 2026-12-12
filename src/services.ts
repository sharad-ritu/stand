import { existsSync, mkdirSync, readlinkSync, renameSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Client, ComposeService, Config, Pick, Repo, RunService, Service } from "./config.ts";
import { attach, run, sleep, which } from "./sh.ts";
import { bold, dim, fail, green, ok, red, tilde, warn, yellow } from "./ui.ts";

const stateDir = () => join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "stand");
export const logFile = (repo: Repo, svc: string) => join(stateDir(), "logs", `${repo.client}-${repo.name}-${svc}.log`);
export const unitName = (repo: Repo, svc: string) => `stand-${repo.client}-${repo.name}-${svc}`;
const label = (repo: Repo, svc: string) => `${repo.name}:${svc}`;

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

// ---------- systemd units for `run` services ----------

/** Active stand units, from one systemctl call. */
export async function activeUnits(): Promise<Set<string>> {
  const r = await run("systemctl", ["--user", "list-units", "stand-*", "--plain", "--no-legend", "--no-pager"]);
  const active = new Set<string>();
  for (const line of r.stdout.split("\n")) {
    const [unit, , state] = line.trim().split(/\s+/);
    if (unit && (state === "active" || state === "activating")) active.add(unit.replace(/\.service$/, ""));
  }
  return active;
}

async function unitActive(unit: string): Promise<boolean> {
  const r = await run("systemctl", ["--user", "is-active", unit]);
  return ["active", "activating", "reloading"].includes(r.stdout.trim());
}

/** Names the stand service or other process that holds a port. */
async function whoHasPort(cfg: Config, port: number, units: Set<string>): Promise<string> {
  for (const client of cfg.clients.values())
    for (const repo of client.repos.values())
      for (const svc of repo.services.values())
        if (svc.kind === "run" && svc.port === port && units.has(unitName(repo, svc.name)))
          return `${client.name} ${label(repo, svc.name)} (started by stand)`;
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
    if (/permission denied/i.test(err))
      return (
        "permission denied on the Docker socket. Fix once with: sudo usermod -aG docker $USER " +
        "and then log out and back in"
      );
    if (/cannot connect|is the docker daemon running|no such file/i.test(err)) return "the Docker daemon is not running";
    return err.trim().split("\n")[0] || "docker is not available";
  })();
  return dockerProblem;
}

type ComposeRow = { Service: string; State: string; Health?: string };

/** Running state of each compose service in a repo. */
export async function composeStates(repo: Repo): Promise<Map<string, ComposeRow> | string> {
  const problem = await dockerUnavailable();
  if (problem) return problem;
  const r = await run("docker", ["compose", "-f", repo.composeFile!, "ps", "--all", "--format", "json"], {
    cwd: repo.path,
  });
  if (r.code !== 0) return r.stderr.trim().split("\n")[0] ?? "docker compose ps failed";
  const rows: ComposeRow[] = [];
  const text = r.stdout.trim();
  if (text.startsWith("[")) rows.push(...JSON.parse(text));
  else for (const line of text.split("\n")) if (line.trim()) rows.push(JSON.parse(line));
  return new Map(rows.map((row) => [row.Service, row]));
}

const compose = (repo: Repo, args: string[]) => attach("docker", ["compose", "-f", repo.composeFile!, ...args], repo.path);

// ---------- selection ----------

type Target = { repo: Repo; svc: Service };

/** Turns picks into services. `fallback` decides what a bare repo name means for this command. */
export function targets(client: Client, picks: Pick[], fallback: "up" | "all"): Target[] {
  const chosen = picks.length ? picks : [...client.repos.values()].map((repo) => ({ repo, services: undefined }));
  const out: Target[] = [];
  for (const { repo, services } of chosen) {
    const names = services ?? (fallback === "up" ? repo.up : [...repo.services.keys()]);
    for (const n of names) out.push({ repo, svc: repo.services.get(n)! });
  }
  return out;
}

/** Narrows targets to those running now; keeps everything that can't be checked. */
async function onlyRunning(list: Target[]): Promise<Target[]> {
  const units = await activeUnits();
  const composeByRepo = new Map<Repo, Map<string, ComposeRow> | string>();
  const out: Target[] = [];
  for (const t of list) {
    if (t.svc.kind === "run") {
      if (units.has(unitName(t.repo, t.svc.name))) out.push(t);
      continue;
    }
    if (!composeByRepo.has(t.repo)) composeByRepo.set(t.repo, await composeStates(t.repo));
    const states = composeByRepo.get(t.repo)!;
    if (typeof states === "string" || states.get(t.svc.name)?.State === "running") out.push(t);
  }
  return out;
}

// ---------- up / down / restart / logs ----------

export async function up(cfg: Config, list: Target[], timeoutSec: number): Promise<boolean> {
  if (!list.length) {
    warn("Nothing to start: no services picked. Run stand list to see them.");
    return true;
  }
  let good = true;

  // Compose services first, one docker call per repo, so its build output stays readable.
  const composeGroups = groupByRepo(list.filter((t) => t.svc.kind === "compose"));
  for (const [repo, svcs] of composeGroups) {
    const problem = await dockerUnavailable();
    if (problem) {
      fail(`${bold(repo.name)} ${svcs.map((s) => s.name).join(", ")}: ${problem}`);
      good = false;
      continue;
    }
    console.log(dim(`docker compose up -d ${svcs.map((s) => s.name).join(" ")}  (${tilde(repo.path)})`));
    const code = await compose(repo, ["up", "-d", ...svcs.map((s) => s.name)]);
    if (code === 0) ok(`${bold(repo.name)} containers started: ${svcs.map((s) => s.name).join(", ")}`);
    else {
      fail(`${bold(repo.name)} docker compose exited with ${code}`);
      good = false;
    }
  }

  const runs = list.filter((t): t is Target & { svc: RunService } => t.svc.kind === "run");
  if (!runs.length) return good;

  const units = await activeUnits();
  const mise = which("mise");
  const started: (Target & { svc: RunService; unit: string; log: string })[] = [];
  const claimed = new Map<number, string>();

  for (const t of runs) {
    const unit = unitName(t.repo, t.svc.name);
    const name = bold(label(t.repo, t.svc.name));
    const port = t.svc.port;
    if (units.has(unit)) {
      ok(`${name} already running${port ? dim(`  :${port}`) : ""}`);
      continue;
    }
    if (port && claimed.has(port)) {
      fail(`${name} wants :${port}, which ${claimed.get(port)} is about to use`);
      good = false;
      continue;
    }
    if (port && (await portOpen(port))) {
      fail(`${name} can't start: :${port} is in use by ${await whoHasPort(cfg, port, units)}`);
      good = false;
      continue;
    }
    if (!existsSync(t.repo.path)) {
      fail(`${name} can't start: ${tilde(t.repo.path)} does not exist`);
      good = false;
      continue;
    }
    const log = logFile(t.repo, t.svc.name);
    mkdirSync(join(stateDir(), "logs"), { recursive: true });
    if (existsSync(log)) renameSync(log, log + ".1");
    writeFileSync(log, `--- stand: ${t.svc.run}  (${new Date().toISOString()})\n`);

    // mise exec picks up the repo's own tool versions (Node 20 in one repo, 26 in another).
    const command = mise ? [mise, "exec", "--", "sh", "-c", t.svc.run] : ["sh", "-c", t.svc.run];
    const r = await run("systemd-run", [
      "--user",
      "--quiet",
      "--collect",
      `--unit=${unit}`,
      `--description=stand ${t.repo.client} ${label(t.repo, t.svc.name)}`,
      `--working-directory=${t.repo.path}`,
      `--property=StandardOutput=append:${log}`,
      `--property=StandardError=append:${log}`,
      "--property=TimeoutStopSec=15",
      `--setenv=PATH=${process.env.PATH ?? ""}`,
      `--setenv=HOME=${homedir()}`,
      ...command,
    ]);
    if (r.code !== 0) {
      fail(`${name} systemd-run failed: ${r.stderr.trim()}`);
      good = false;
      continue;
    }
    if (port) claimed.set(port, `${t.repo.client} ${label(t.repo, t.svc.name)}`);
    started.push({ ...t, unit, log });
  }

  if (started.length) console.log(dim(`waiting for ${started.length} service${started.length === 1 ? "" : "s"}…`));
  const results = await Promise.all(started.map((s) => waitReady(s, timeoutSec)));
  return good && results.every(Boolean);
}

async function waitReady(
  t: { repo: Repo; svc: RunService; unit: string; log: string },
  timeoutSec: number,
): Promise<boolean> {
  const name = bold(label(t.repo, t.svc.name));
  const startedAt = Date.now();
  const elapsed = () => `${Math.round((Date.now() - startedAt) / 1000)}s`;
  while (Date.now() - startedAt < timeoutSec * 1000) {
    await sleep(500);
    if (!(await unitActive(t.unit))) {
      fail(`${name} stopped right after starting. Last lines of ${tilde(t.log)}:`);
      console.log(dim((await lastLines(t.log)).replace(/^/gm, "    ")));
      return false;
    }
    if (!t.svc.port) {
      if (Date.now() - startedAt > 2000) {
        ok(`${name} running ${dim("(no port to check)")}`);
        return true;
      }
      continue;
    }
    if (await portOpen(t.svc.port)) {
      ok(`${name} ready on ${green(`http://localhost:${t.svc.port}`)} ${dim(elapsed())}`);
      return true;
    }
  }
  warn(`${name} still starting after ${elapsed()}. Watch it with: stand logs ${t.repo.client} ${label(t.repo, t.svc.name)}`);
  return true;
}

export async function down(list: Target[], explicit: boolean): Promise<boolean> {
  let good = true;
  const units = await activeUnits();
  let stopped = 0;

  for (const t of list.filter((t) => t.svc.kind === "run")) {
    const unit = unitName(t.repo, t.svc.name);
    if (!units.has(unit)) continue;
    const r = await run("systemctl", ["--user", "stop", unit]);
    if (r.code === 0) {
      ok(`${bold(label(t.repo, t.svc.name))} stopped`);
      stopped++;
    } else {
      fail(`${bold(label(t.repo, t.svc.name))} ${r.stderr.trim()}`);
      good = false;
    }
  }

  for (const [repo, svcs] of groupByRepo(list.filter((t) => t.svc.kind === "compose"))) {
    const states = await composeStates(repo);
    if (typeof states === "string") {
      fail(`${bold(repo.name)} ${states}`);
      good = false;
      continue;
    }
    const running = svcs.filter((s) => states.get(s.name)?.State === "running").map((s) => s.name);
    // A whole-repo stop also stops dependencies such as redis that were never named.
    const wholeRepo = !explicit || svcs.length === repo.services.size;
    const extra = wholeRepo
      ? [...states.values()].filter((r) => r.State === "running" && !running.includes(r.Service)).map((r) => r.Service)
      : [];
    if (!running.length && !extra.length) continue;
    const code = await compose(repo, ["stop", ...(wholeRepo ? [] : running)]);
    if (code === 0) {
      ok(`${bold(repo.name)} containers stopped: ${[...running, ...extra].join(", ")}`);
      stopped++;
    } else {
      fail(`${bold(repo.name)} docker compose stop exited with ${code}`);
      good = false;
    }
  }

  if (!stopped && good) console.log(dim("Nothing was running."));
  return good;
}

/** Stops every service stand started, in all clients. */
export async function downAll(cfg: Config): Promise<boolean> {
  const all: Target[] = [];
  for (const client of cfg.clients.values()) all.push(...targets(client, [], "all"));
  const composeRepos = new Set(all.filter((t) => t.svc.kind === "compose").map((t) => t.repo));
  const reachable = !(await dockerUnavailable());
  return down(
    all.filter((t) => t.svc.kind === "run" || (reachable && composeRepos.has(t.repo))),
    false,
  );
}

export async function restart(cfg: Config, client: Client, picks: Pick[], timeoutSec: number): Promise<boolean> {
  const explicit = picks.some((p) => p.services);
  let list = explicit ? targets(client, picks, "up") : await onlyRunning(targets(client, picks, "all"));
  if (!list.length) list = targets(client, picks, "up");
  const stopped = await down(list, true);
  return (await up(cfg, list, timeoutSec)) && stopped;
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
  const composeGroups = groupByRepo(list.filter((t) => t.svc.kind === "compose"));
  if (!files.length && !composeGroups.size) {
    warn("No logs yet. Logs appear once a service has been started with stand up.");
    return 1;
  }
  const jobs: Promise<number>[] = [];
  if (files.length) jobs.push(attach("tail", ["-n", String(lines), ...(follow ? ["-F"] : []), ...files]));
  for (const [repo, svcs] of composeGroups) {
    if (await dockerUnavailable()) continue;
    jobs.push(compose(repo, ["logs", "--tail", String(lines), ...(follow ? ["-f"] : []), ...svcs.map((s) => s.name)]));
  }
  const codes = await Promise.all(jobs);
  return codes.find((c) => c !== 0 && c !== 130) ?? 0;
}

// ---------- status ----------

export type ServiceStatus = {
  name: string;
  kind: Service["kind"];
  port?: number;
  ports?: number[];
  state: "running" | "stopped" | "port-taken" | "unknown";
  detail?: string;
};

/** Running state of every service in a repo. */
export async function repoServices(repo: Repo, units: Set<string>): Promise<ServiceStatus[]> {
  const out: ServiceStatus[] = [];
  let composeInfo: Map<string, ComposeRow> | string | undefined;
  for (const svc of repo.services.values()) {
    if (svc.kind === "run") {
      if (units.has(unitName(repo, svc.name))) out.push({ name: svc.name, kind: "run", port: svc.port, state: "running" });
      else if (svc.port && (await portOpen(svc.port)))
        out.push({
          name: svc.name,
          kind: "run",
          port: svc.port,
          state: "port-taken",
          detail: (await portOwner(svc.port)) ?? "another process",
        });
      else out.push({ name: svc.name, kind: "run", port: svc.port, state: "stopped" });
    } else {
      composeInfo ??= await composeStates(repo);
      if (typeof composeInfo === "string")
        out.push({ name: svc.name, kind: "compose", ports: svc.ports, state: "unknown", detail: composeInfo });
      else {
        const row = composeInfo.get(svc.name);
        out.push({
          name: svc.name,
          kind: "compose",
          ports: svc.ports,
          state: row?.State === "running" ? "running" : "stopped",
          detail: row?.Health || undefined,
        });
      }
    }
  }
  return out;
}

/** One-line summary of a repo's services for `stand status`. */
export function formatServices(list: ServiceStatus[]): string {
  if (!list.length) return dim("no services");
  const compose = list.filter((s) => s.kind === "compose");
  const parts: string[] = [];
  for (const s of list.filter((s) => s.kind === "run")) {
    const port = s.port ? `:${s.port}` : "";
    if (s.state === "running") parts.push(green(`● ${s.name}${port}`));
    else if (s.state === "port-taken") parts.push(yellow(`○ ${s.name}${port} taken by ${s.detail}`));
    else parts.push(dim(`· ${s.name}${port}`));
  }
  if (compose.length) {
    const unknown = compose.find((s) => s.state === "unknown");
    if (unknown) parts.push(red(`docker: ${unknown.detail?.split(".")[0]}`));
    else {
      const running = compose.filter((s) => s.state === "running");
      for (const s of running) parts.push(green(`● ${s.name}`) + (s.detail && s.detail !== "healthy" ? yellow(` ${s.detail}`) : ""));
      const stopped = compose.length - running.length;
      if (stopped) parts.push(dim(running.length ? `+${stopped} stopped` : `${stopped} containers stopped`));
    }
  }
  return parts.join("  ");
}

function groupByRepo(list: Target[]): Map<Repo, ComposeService[]> {
  const m = new Map<Repo, ComposeService[]>();
  for (const t of list) {
    if (t.svc.kind !== "compose") continue;
    if (!m.has(t.repo)) m.set(t.repo, []);
    m.get(t.repo)!.push(t.svc);
  }
  return m;
}
