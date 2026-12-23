// Service regression tests. Docker is a fake on PATH that keeps its containers in a JSON file, so no real
// Docker is touched. Run services use real systemd user units, scoped to this test process.
// Every test gets its own config, XDG_STATE_HOME and fake Docker state.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type { ComposeRecord, UnitRecord } from "../src/ownership.ts";
import type { UpItem, ServiceStatus } from "../src/services.ts";

const SRC = join(import.meta.dirname, "..", "src");
const root = mkdtempSync(join(tmpdir(), "stand-services-"));
const bin = join(root, "bin");
mkdirSync(bin);

// ---------- fake docker ----------

type Container = {
  id: string;
  project: string;
  service: string;
  state: string;
  startedAt?: string;
  health?: string;
  /** Reports "starting" until this time in milliseconds, then "healthy". */
  readyAt?: number;
  exitCode?: number;
};
type DockerState = {
  mode: "ok" | "down" | "denied";
  projects: Record<string, string>;
  deps: Record<string, string[]>;
  behavior: Record<string, "exit" | "unhealthy" | "healthy" | "slow" | "error">;
  garbagePs?: boolean;
  containers: Container[];
  seq: number;
  calls: string[][];
};

writeFileSync(
  join(bin, "docker"),
  `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const file = process.env.FAKE_DOCKER_STATE;
const s = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2);
s.calls.push(args);
const save = () => fs.writeFileSync(file, JSON.stringify(s, null, 2));
const exit = (code, err) => { save(); if (err) process.stderr.write(err + "\\n"); process.exit(code); };
const same = (a, b) => a.startsWith(b) || b.startsWith(a);
if (s.mode === "down") exit(1, "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?");
if (s.mode === "denied") exit(1, "permission denied while trying to connect to the Docker daemon socket");
if (args[0] === "info") { console.log("27.0.0-fake"); exit(0); }
if (args[0] === "compose") {
  const f = args[args.indexOf("-f") + 1];
  const project = s.projects[f] ?? path.basename(path.dirname(f)).toLowerCase();
  const [sub, ...rest] = args.slice(args.indexOf("-f") + 2);
  const mine = s.containers.filter((c) => c.project === project);
  if (sub === "ps") {
    if (s.garbagePs) { console.log("<html>not json</html>"); exit(0); }
    for (const c of mine)
      console.log(JSON.stringify({ ID: c.id.slice(0, 12), Name: project + "-" + c.service + "-1", Project: project,
        Service: c.service, State: c.state, Health: c.readyAt ? (Date.now() < c.readyAt ? "starting" : "healthy") : (c.health ?? ""), ExitCode: c.exitCode ?? 0 }));
    exit(0);
  }
  if (sub === "up") {
    const want = []; const add = (n) => { for (const d of s.deps[n] ?? []) add(d); if (!want.includes(n)) want.push(n); };
    rest.filter((a) => !a.startsWith("-")).forEach(add);
    let failed = false;
    for (const n of want) {
      if (!rest.includes("--build") && mine.some((c) => c.service === n && c.state === "running")) continue;
      for (const c of mine) if (c.service === n) c.state = "removed";
      s.containers = s.containers.filter((c) => c.state !== "removed");
      const id = (++s.seq).toString(16).padStart(8, "0") + "f".repeat(56);
      const b = s.behavior[n];
      if (b === "error") { failed = true; continue; }
      s.containers.push(b === "exit" ? { id, project, service: n, state: "exited", exitCode: 3 }
        : { id, project, service: n, state: "running", health: b === "unhealthy" ? "unhealthy" : b === "healthy" ? "healthy" : undefined,
            readyAt: b === "slow" ? Date.now() + 3000 : undefined });
      console.log("Container " + project + "-" + n + "-1 Started");
    }
    if (failed) exit(1, "Error response from daemon");
    exit(0);
  }
  if (sub === "stop") { for (const c of mine) if (!rest.length || rest.includes(c.service)) c.state = "exited"; exit(0); }
  if (sub === "logs") { const svcs = rest.filter((a) => !a.startsWith("-") && !/^\\d+$/.test(a)); for (const n of svcs) console.log(n + " | fake log line"); exit(0); }
  exit(2, "fake docker: unsupported compose " + sub);
}
if (args[0] === "inspect") {
  const c = s.containers.find((c) => same(c.id, args.at(-1)));
  if (!c) exit(1, "No such container: " + args.at(-1));
  console.log([c.id, c.startedAt ?? "2026-01-01T00:00:00Z", c.state, c.project, c.service].join("\\t"));
  exit(0);
}
if (args[0] === "stop") {
  for (const id of args.slice(1)) {
    const c = s.containers.find((c) => same(c.id, id));
    if (!c) exit(1, "Error response from daemon: No such container: " + id);
    c.state = "exited";
    console.log(id);
  }
  exit(0);
}
exit(2, "fake docker: unsupported " + args.join(" "));
`,
);
chmodSync(join(bin, "docker"), 0o755);

const cli = join(SRC, "cli.ts");
const client = `servicetest${process.pid}`;
const systemd = spawnSync("systemctl", ["--user", "show", "--property=Version"]).status === 0;
const needsSystemd = { skip: !systemd && "requires a systemd user session" };
type Options = { dryRun?: boolean; json?: boolean; timeout?: number };

// ---------- fixtures ----------

type Fixture = {
  dir: string;
  env: NodeJS.ProcessEnv;
  docker(): DockerState;
  setDocker(change: (s: DockerState) => void): void;
  run(args: string[], opts?: Options): { code: number | null; stdout: string; stderr: string; out: string };
  owned(): { compose: ComposeRecord[]; units: UnitRecord[] };
};

/** A fresh config, state home and fake Docker. `repos` is the YAML under the test client. */
function fixture(repos: string, docker: Partial<DockerState> = {}, files: Record<string, string> = {}): Fixture {
  const dir = mkdtempSync(join(root, "fx-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  const configFile = join(dir, "stand.yaml");
  writeFileSync(
    configFile,
    `clients:\n  ${client}:\n    root: ${dir}\n    repos:\n${repos.replace(/^/gm, "      ")}\n`,
  );
  const stateFile = join(dir, "docker.json");
  const initial: DockerState = {
    mode: "ok",
    projects: {},
    deps: {},
    behavior: {},
    containers: [],
    seq: 0,
    calls: [],
    ...docker,
  };
  writeFileSync(stateFile, JSON.stringify(initial));
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    STAND_CONFIG: configFile,
    XDG_STATE_HOME: join(dir, "state"),
    FAKE_DOCKER_STATE: stateFile,
    NO_COLOR: "1",
  };
  const docker_ = () => JSON.parse(readFileSync(stateFile, "utf8")) as DockerState;
  const readDir = (sub: string) => {
    const d = join(dir, "state", "stand", "owned", sub);
    return existsSync(d) ? readdirSync(d).map((f) => JSON.parse(readFileSync(join(d, f), "utf8"))) : [];
  };
  return {
    dir,
    env,
    docker: docker_,
    setDocker(change) {
      const s = docker_();
      change(s);
      writeFileSync(stateFile, JSON.stringify(s));
    },
    run(args, opts = {}) {
      const [command, ...selectors] = args;
      const argv = command === "down-all" ? ["down", "--all"] : [command, client, ...selectors];
      if (opts.dryRun) argv.push("--dry-run");
      if (opts.json) argv.push("--json");
      if (opts.timeout || ["up", "restart"].includes(command)) argv.push("--timeout", String(opts.timeout ?? 10));
      if (command === "logs") argv.push("-n", "5", "--no-follow");
      const r = spawnSync(process.execPath, [cli, ...argv], { env, encoding: "utf8", cwd: dir, timeout: 20_000 });
      assert.ifError(r.error);
      return { code: r.status, stdout: r.stdout, stderr: r.stderr, out: r.stdout + r.stderr };
    },
    owned: () => ({ compose: readDir("compose"), units: readDir("units") }),
  };
}

const COMPOSE = `services:\n  web: { image: x, depends_on: [redis] }\n  redis: { image: redis }\n  worker: { image: x }\n`;
const composeRepo = (name = "app") => `${name}:\n  base: main\n  compose: true\n  up: [web]`;
const composeFiles = (name = "app") => ({ [`${name}/docker-compose.yaml`]: COMPOSE });
const running = (s: DockerState, service: string) =>
  s.containers.filter((c) => c.service === service && c.state === "running");
const composeCalls = (s: DockerState, sub: string) => s.calls.filter((c) => c[0] === "compose" && c.includes(sub));
const idOf = (s: DockerState, service: string) => running(s, service)[0]?.id;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

after(() => {
  if (systemd) {
    const units = ["slow", "grab", "gone", "foreign", "web"].map((repo) => `stand-${client}-${repo}-srv.service`);
    spawnSync("systemctl", ["--user", "stop", ...units]);
  }
  rmSync(root, { recursive: true, force: true });
});

// ---------- compose ownership ----------

describe("compose ownership", () => {
  test("--build previews and rebuilds running Compose services, retaining ownership", () => {
    const fx = fixture(composeRepo(), {}, composeFiles());
    assert.equal(fx.run(["up"]).code, 0);
    const first = idOf(fx.docker(), "web");
    const preview = fx.run(["up", "--build"], { dryRun: true, json: true });
    assert.equal(JSON.parse(preview.stdout).items[0].build, true);
    assert.equal(composeCalls(fx.docker(), "up").length, 1);
    const rebuilt = fx.run(["up", "--build"]);
    assert.equal(rebuilt.code, 0, rebuilt.out);
    const call = composeCalls(fx.docker(), "up").at(-1)!;
    assert.ok(call.includes("--build") && !call.includes("--no-recreate"));
    assert.notEqual(idOf(fx.docker(), "web"), first);
    assert.equal(fx.run(["down-all"]).code, 0);
    assert.equal(running(fx.docker(), "web").length, 0);
  });

  test("down --all stops only what stand started, never dependencies or neighbours that were already running", () => {
    const fx = fixture(
      composeRepo(),
      {
        deps: { web: ["redis"] },
        containers: [
          { id: "aaaa".repeat(16), project: "app", service: "redis", state: "running" },
          { id: "bbbb".repeat(16), project: "app", service: "worker", state: "running" },
        ],
      },
      composeFiles(),
    );
    const up = fx.run(["up"]);
    assert.equal(up.code, 0, up.out);
    const webId = idOf(fx.docker(), "web");
    assert.ok(webId);
    const rec = fx.owned().compose;
    assert.equal(rec.length, 1);
    assert.deepEqual(
      rec[0].containers.map((c) => c.service),
      ["web"],
      "redis was already running, so it isn't stand's",
    );

    const r = fx.run(["down-all"]);
    assert.equal(r.code, 0, r.out);
    const s = fx.docker();
    assert.equal(running(s, "web").length, 0);
    assert.equal(running(s, "redis").length, 1, "independent dependency keeps running");
    assert.equal(running(s, "worker").length, 1, "independent neighbour keeps running");
    assert.deepEqual(
      s.calls.filter((c) => c[0] === "stop"),
      [["stop", webId]],
    );
    assert.equal(composeCalls(s, "stop").length, 0, "never docker compose stop");
    assert.deepEqual(fx.owned().compose, [], "record is cleared once its containers stop");
  });

  test("a dependency stand brought up is stand's and stops with a bare repo", () => {
    const fx = fixture(composeRepo(), { deps: { web: ["redis"] } }, composeFiles());
    assert.equal(fx.run(["up"]).code, 0);
    assert.deepEqual(
      fx
        .owned()
        .compose[0].containers.map((c) => c.service)
        .sort(),
      ["redis", "web"],
    );
    fx.setDocker((s) =>
      s.containers.push({ id: "cccc".repeat(16), project: "app", service: "worker", state: "running" }),
    );

    const r = fx.run(["down", "app"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /containers stopped: (web, redis|redis, web)/);
    assert.match(r.out, /left running, not started by stand: worker/);
    const s = fx.docker();
    assert.equal(running(s, "web").length + running(s, "redis").length, 0);
    assert.equal(running(s, "worker").length, 1);
    assert.equal(composeCalls(s, "stop").length, 0);
  });

  test("a manual restart of the same container ends ownership", () => {
    const fx = fixture(composeRepo(), { behavior: { web: "healthy" } }, composeFiles());
    const started = fx.run(["up"]);
    assert.equal(started.code, 0, started.out);
    const before = idOf(fx.docker(), "web");
    fx.setDocker((s) => {
      s.containers[0].startedAt = "2026-01-02T00:00:00Z";
    });
    const result = fx.run(["down-all"]);
    assert.equal(result.code, 0, result.out);
    assert.equal(idOf(fx.docker(), "web"), before);
    assert.equal(
      fx.docker().calls.some((args) => args[0] === "stop"),
      false,
    );
  });

  test("a container replaced outside stand is not stopped", () => {
    const fx = fixture(composeRepo(), {}, composeFiles());
    assert.equal(fx.run(["up"]).code, 0);
    // Someone ran docker compose up --force-recreate web: same service, new container.
    fx.setDocker((s) => {
      for (const c of s.containers) c.state = "exited";
      s.containers.push({ id: "dddd".repeat(16), project: "app", service: "web", state: "running" });
    });
    const r = fx.run(["down-all"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Nothing stand started is running/);
    assert.equal(idOf(fx.docker(), "web"), "dddd".repeat(16));
    assert.equal(fx.docker().calls.filter((c) => c[0] === "stop").length, 0);
    assert.deepEqual(fx.owned().compose, [], "stale ownership is dropped");
  });

  test("down --all uses the record even after the repo left the config", () => {
    const fx = fixture(composeRepo(), {}, composeFiles());
    assert.equal(fx.run(["up"]).code, 0);
    writeFileSync(
      fx.env.STAND_CONFIG!,
      `clients:\n  other:\n    root: ${fx.dir}\n    repos:\n      x: { base: main }\n`,
    );
    const r = fx.run(["down-all"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /app containers stopped: web/);
    assert.equal(running(fx.docker(), "web").length, 0);
  });

  test("a named compose service stops even if stand didn't start it, without its dependencies", () => {
    const fx = fixture(
      composeRepo(),
      {
        containers: [
          { id: "eeee".repeat(16), project: "app", service: "redis", state: "running" },
          { id: "ffff".repeat(16), project: "app", service: "web", state: "running" },
        ],
      },
      composeFiles(),
    );
    const bare = fx.run(["down", "app"]);
    assert.equal(bare.code, 0, bare.out);
    assert.match(bare.out, /left running, not started by stand: (web, redis|redis, web)/);
    assert.equal(running(fx.docker(), "web").length, 1);

    const named = fx.run(["down", "app:web"]);
    assert.equal(named.code, 0, named.out);
    const s = fx.docker();
    assert.equal(running(s, "web").length, 0);
    assert.equal(running(s, "redis").length, 1);
    assert.equal(composeCalls(s, "stop").length, 0);
  });

  test("restart of a bare repo touches only what stand started", () => {
    const fx = fixture(
      composeRepo(),
      {
        containers: [{ id: "abab".repeat(16), project: "app", service: "worker", state: "running" }],
      },
      composeFiles(),
    );
    assert.equal(fx.run(["up"]).code, 0);
    const before = idOf(fx.docker(), "web");
    const r = fx.run(["restart", "app"], { timeout: 5 });
    assert.equal(r.code, 0, r.out);
    const s = fx.docker();
    assert.notEqual(idOf(s, "web"), before, "web was recreated");
    assert.equal(idOf(s, "worker"), "abab".repeat(16), "worker untouched");
    assert.deepEqual(
      fx.owned().compose[0].containers.map((c) => c.service),
      ["web"],
    );
  });
});

// ---------- compose readiness and errors ----------

describe("compose readiness and backend errors", () => {
  test("a container that exits fails up and shows its logs", () => {
    const fx = fixture(composeRepo(), { behavior: { web: "exit" } }, composeFiles());
    const r = fx.run(["up"], { json: true, timeout: 5 });
    assert.equal(r.code, 1, r.out);
    const doc = JSON.parse(r.stdout);
    assert.equal(doc.ok, false);
    assert.equal(doc.items[0].result.status, "failed");
    assert.match(doc.items[0].result.detail, /exited with code 3/);
    assert.match(r.stderr, /web \| fake log line/);
  });

  test("an unhealthy container fails up", () => {
    const fx = fixture(composeRepo(), { behavior: { web: "unhealthy" } }, composeFiles());
    const r = fx.run(["up"], { timeout: 5 });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /app:web container is unhealthy/);
  });

  test("docker unavailable blocks up, fails logs, and shows in status", () => {
    const fx = fixture(composeRepo(), { mode: "down" }, composeFiles());
    const up = fx.run(["up"], { json: true });
    assert.equal(up.code, 1);
    const doc = JSON.parse(up.stdout);
    assert.equal(doc.items[0].action, "blocked");
    assert.match(doc.items[0].reason, /Docker daemon is not running/);

    const logs = fx.run(["logs", "app:web"]);
    assert.equal(logs.code, 1, logs.out);
    assert.match(logs.out, /logs for web unavailable: the Docker daemon is not running/);

    const st = JSON.parse(fx.run(["status"], { json: true }).stdout)[0].repos[0];
    assert.equal(st.services[0].state, "unknown");
    assert.match(fx.run(["status"]).stdout, /docker: the Docker daemon is not running/);
  });

  test("non-JSON output from docker compose ps is an error, not a crash", () => {
    const fx = fixture(composeRepo(), { garbagePs: true }, composeFiles());
    const r = fx.run(["up"]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /printed something other than JSON/);
    assert.doesNotMatch(r.out, /SyntaxError/);
  });

  test("a restarting container is reported as failed in status", () => {
    const fx = fixture(
      composeRepo(),
      {
        containers: [{ id: "1234".repeat(16), project: "app", service: "web", state: "restarting" }],
      },
      composeFiles(),
    );
    const st = JSON.parse(fx.run(["status"], { json: true }).stdout)[0].repos[0];
    const web = st.services.find((s: ServiceStatus) => s.name === "web");
    assert.equal(web.state, "failed");
    assert.match(fx.run(["status"]).stdout, /✗ web restarting/);
  });
});

// ---------- plan, dry run and JSON ----------

describe("up plan", needsSystemd, () => {
  test("--dry-run --json plans without side effects and prints only JSON on stdout", async () => {
    const port = await freePort();
    const fx = fixture(
      `${composeRepo()}\napi:\n  base: main\n  services:\n    server: { run: "sleep 30", port: ${port} }`,
      { containers: [{ id: "9999".repeat(16), project: "app", service: "web", state: "running" }] },
      { ...composeFiles(), "api/README": "x" },
    );
    const r = fx.run(["up", "app:worker", "api"], { dryRun: true, json: true });
    assert.equal(r.code, 0, r.out);
    const doc = JSON.parse(r.stdout);
    assert.equal(doc.command, "up");
    assert.equal(doc.dryRun, true);
    assert.equal(doc.ok, true);
    const by = Object.fromEntries(doc.items.map((i: UpItem) => [`${i.repo}:${i.service}`, i]));
    assert.equal(by["app:worker"].action, "start");
    assert.equal(by["api:server"].action, "start");
    assert.equal(by["api:server"].unit, `stand-${client}-api-server`);
    assert.equal(by["api:server"].port, port);
    assert.equal(by["api:server"].result, undefined);
    assert.equal(composeCalls(fx.docker(), "up").length, 0);
    assert.equal(existsSync(join(fx.dir, "state")), false, "no logs or records written");
    assert.equal(
      spawnSync("systemctl", ["--user", "is-active", `stand-${client}-api-server`], {
        encoding: "utf8",
      }).stdout.trim() === "active",
      false,
    );
  });

  test("one blocked service means nothing starts, compose included", async () => {
    const port = await freePort();
    const blocker = createServer().listen(port, "127.0.0.1");
    await new Promise((r) => blocker.once("listening", r));
    try {
      const fx = fixture(
        `${composeRepo()}\napi:\n  base: main\n  services:\n    server: { run: "sleep 30", port: ${port} }`,
        {},
        { ...composeFiles(), "api/README": "x" },
      );
      const r = fx.run(["up"], { json: true });
      assert.equal(r.code, 1, r.out);
      const by = Object.fromEntries(JSON.parse(r.stdout).items.map((i: UpItem) => [`${i.repo}:${i.service}`, i]));
      assert.equal(by["api:server"].result.status, "blocked");
      assert.equal(by["app:web"].result.status, "not-started");
      assert.equal(composeCalls(fx.docker(), "up").length, 0);
      assert.doesNotMatch(r.stdout, /sleep 30/, "run commands stay out of JSON");
    } finally {
      blocker.close();
    }
  });

  test("dry run reports a busy port as blocked and exits non-zero", async () => {
    const port = await freePort();
    const blocker = createServer().listen(port, "127.0.0.1");
    await new Promise((r) => blocker.once("listening", r));
    try {
      const fx = fixture(
        `api:\n  base: main\n  services:\n    server: { run: "sleep 30", port: ${port} }`,
        {},
        { "api/README": "x" },
      );
      const r = fx.run(["up"], { dryRun: true });
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, new RegExp(`blocked.*:${port} is in use by node \\(pid ${process.pid}\\)`));
      assert.match(r.out, /Dry run: nothing was started/);
    } finally {
      blocker.close();
    }
  });
});

// ---------- run services (real systemd user units) ----------

describe("run services", needsSystemd, () => {
  test("a port that never opens is a timeout failure; status says the unit is up but not listening", async () => {
    const port = await freePort();
    const fx = fixture(
      `slow:\n  base: main\n  services:\n    srv: { run: "sleep 60", port: ${port} }`,
      {},
      { "slow/README": "x" },
    );
    const r = fx.run(["up"], { json: true, timeout: 2 });
    assert.equal(r.code, 1, r.out);
    const doc = JSON.parse(r.stdout);
    assert.equal(doc.items[0].result.status, "timeout");
    assert.match(doc.items[0].result.detail, new RegExp(`:${port} is still closed`));
    assert.match(r.stderr, /not ready after/);

    const st = JSON.parse(fx.run(["status"], { json: true }).stdout)[0].repos[0];
    assert.equal(st.services[0].state, "not-listening");
    assert.match(fx.run(["status"]).stdout, new RegExp(`◐ srv:${port} not listening`));
    assert.equal(fx.owned().units[0]?.unit, `stand-${client}-slow-srv`);

    // Running again doesn't call an active but closed unit "already running" and succeed.
    const again = fx.run(["up"], { json: true, timeout: 1 });
    assert.equal(again.code, 1, again.out);
    const item = JSON.parse(again.stdout).items[0];
    assert.equal(item.action, "skip");
    assert.match(item.reason, new RegExp(`already running, but :${port} is closed`));
    assert.equal(item.result.status, "timeout");

    const d = fx.run(["down"]);
    assert.equal(d.code, 0, d.out);
    assert.match(d.out, /slow:srv stopped/);
    assert.deepEqual(fx.owned().units, []);
  });

  test("a port taken by someone else while starting is not reported as ready", async () => {
    const port = await freePort();
    const fx = fixture(
      `grab:\n  base: main\n  services:\n    srv: { run: "sleep 60", port: ${port} }`,
      {},
      { "grab/README": "x" },
    );
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cli, "up", client, "--json", "--timeout", "4"],
      {
        env: fx.env,
        cwd: fx.dir,
        timeout: 15000,
      },
    );
    let stdout = "";
    let stderr = "";
    const blocker = createServer();
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => {
      stderr += d;
      if (/waiting for/.test(stderr) && !blocker.listening) blocker.listen(port, "127.0.0.1");
    });
    const code = await new Promise((r) => child.on("exit", r));
    blocker.close();
    fx.run(["down"]);
    assert.equal(code, 1, stdout + stderr);
    const doc = JSON.parse(stdout);
    assert.equal(doc.items[0].result.status, "timeout");
    assert.match(doc.items[0].result.detail, /held by node/);
  });

  test("a server that opens its port through mise is ready", async () => {
    const port = await freePort();
    const server = `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(${port},'127.0.0.1')"`;
    const fx = fixture(
      `web:\n  base: main\n  services:\n    srv: { run: "${server.replace(/"/g, '\\"')}", port: ${port} }`,
      {},
      { "web/README": "x" },
    );
    const r = fx.run(["up"], { json: true, timeout: 20 });
    fx.run(["down"]);
    assert.equal(r.code, 0, r.out);
    const doc = JSON.parse(r.stdout);
    assert.equal(doc.ok, true);
    assert.equal(doc.items[0].result.status, "ready");
    assert.equal(doc.items[0].result.detail, `http://localhost:${port}`);
  });

  test("a run service waits for its own repo's containers, and other repos don't", () => {
    const stamp = `run: "date +%s%3N > started; sleep 60"`;
    const fx = fixture(
      `app:\n  base: main\n  compose: true\n  up: [redis, srv]\n  services:\n    srv: { ${stamp} }\n` +
        `ui:\n  base: main\n  services:\n    dev: { ${stamp} }`,
      { behavior: { redis: "slow" } },
      { ...composeFiles(), "ui/README": "x" },
    );
    const r = fx.run(["up"], { json: true });
    fx.run(["down"]);
    assert.equal(r.code, 0, r.out);
    const readyAt = fx.docker().containers.find((c) => c.service === "redis")!.readyAt!;
    const started = (repo: string) => Number(readFileSync(join(fx.dir, repo, "started"), "utf8"));
    assert.ok(started("app") >= readyAt, "app:srv started before redis was healthy");
    assert.ok(started("ui") < readyAt, "ui:dev waited for another repo's containers");
  });

  test("a failed container is reported without holding back the repo's run services", () => {
    const fx = fixture(
      `app:\n  base: main\n  compose: true\n  up: [redis, srv]\n  services:\n    srv: { run: "sleep 60" }`,
      { behavior: { redis: "unhealthy" } },
      composeFiles(),
    );
    const r = fx.run(["up"], { json: true });
    fx.run(["down"]);
    assert.equal(r.code, 1, r.out);
    assert.deepEqual(
      JSON.parse(r.stdout).items.map((i: UpItem) => i.result?.status),
      ["failed", "running"],
    );
  });

  test("containers that started despite a compose error are still waited for", () => {
    const fx = fixture(
      `app:\n  base: main\n  compose: true\n  up: [redis, worker, srv]\n  services:\n    srv: { run: "date +%s%3N > started; sleep 60" }`,
      { behavior: { redis: "slow", worker: "error" } },
      composeFiles(),
    );
    const r = fx.run(["up"], { json: true });
    fx.run(["down"]);
    assert.equal(r.code, 1, r.out);
    assert.deepEqual(
      JSON.parse(r.stdout).items.map((i: UpItem) => i.result?.status),
      ["ready", "failed", "running"],
    );
    const readyAt = fx.docker().containers.find((c) => c.service === "redis")!.readyAt!;
    assert.ok(Number(readFileSync(join(fx.dir, "app", "started"), "utf8")) >= readyAt);
  });

  test("an error starting one service leaves the others and the JSON intact", () => {
    const fx = fixture(
      `app:\n  base: main\n  services:\n    bad: { run: "sleep 60" }\n    srv: { run: "sleep 60" }`,
      {},
      { "app/README": "x" },
    );
    // Rotating bad's log fails because its destination is a folder.
    const log = join(fx.dir, "state", "stand", "logs", `${client}-app-bad.log`);
    mkdirSync(`${log}.1`, { recursive: true });
    writeFileSync(log, "old");
    const r = fx.run(["up"], { json: true });
    fx.run(["down"]);
    assert.equal(r.code, 1, r.out);
    assert.deepEqual(
      JSON.parse(r.stdout).items.map((i: UpItem) => i.result?.status),
      ["failed", "running"],
    );
  });

  test("shell variables in a run command reach the shell unexpanded", () => {
    const fx = fixture(
      `app:\n  base: main\n  services:\n    srv: { run: 'x=hello; echo "value=[\${x}] pid=[$$]"; sleep 60' }`,
      {},
      { "app/README": "x" },
    );
    const up = fx.run(["up"]);
    const logs = fx.run(["logs"]);
    fx.run(["down"]);
    assert.equal(up.code, 0, up.out);
    assert.match(logs.out, /value=\[hello\] pid=\[\d+\]/);
  });

  test("systemd unavailable is reported by up, down and status instead of looking stopped", () => {
    const fx = fixture(
      `api:\n  base: main\n  services:\n    srv: { run: "sleep 60", port: 1 }`,
      {},
      { "api/README": "x" },
    );
    const fake = join(fx.dir, "nosystemd");
    mkdirSync(fake);
    writeFileSync(join(fake, "systemctl"), "#!/bin/sh\necho 'Failed to connect to bus: No medium found' >&2\nexit 1\n");
    chmodSync(join(fake, "systemctl"), 0o755);
    fx.env.PATH = `${fake}:${fx.env.PATH}`;
    const up = fx.run(["up"], { json: true });
    assert.equal(up.code, 1, up.out);
    assert.match(JSON.parse(up.stdout).items[0].reason, /systemd: Failed to connect to bus/);
    const st = JSON.parse(fx.run(["status"], { json: true }).stdout)[0].repos[0];
    assert.equal(st.services[0].state, "unknown");
    const d = fx.run(["down"]);
    assert.equal(d.code, 1, d.out);
    assert.match(d.out, /can't stop api:srv: systemd: Failed to connect to bus/);
  });

  test("down --all leaves stand-* units that aren't configured or recorded, and stops recorded ones", async () => {
    const fx = fixture(`gone:\n  base: main\n  services:\n    srv: { run: "sleep 60" }`, {}, { "gone/README": "x" });
    const up = fx.run(["up"], { timeout: 5 });
    assert.equal(up.code, 0, up.out);
    // A unit in stand's namespace that this stand never started (another config, another state dir).
    const foreign = `stand-${client}-foreign-srv`;
    const sr = spawnSync("systemd-run", ["--user", "--quiet", "--collect", `--unit=${foreign}`, "sleep", "60"], {
      encoding: "utf8",
    });
    assert.equal(sr.status, 0, sr.stderr);
    try {
      // The service leaves the config; the record still identifies the unit stand started.
      writeFileSync(
        fx.env.STAND_CONFIG!,
        `clients:\n  ${client}:\n    root: ${fx.dir}\n    repos:\n      gone: { base: main }\n`,
      );
      const r = fx.run(["down-all"]);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /gone:srv stopped/);
      const state = (u: string) =>
        spawnSync("systemctl", ["--user", "is-active", u], { encoding: "utf8" }).stdout.trim();
      assert.notEqual(state(`stand-${client}-gone-srv`), "active");
      assert.equal(state(foreign), "active", "foreign unit untouched");
    } finally {
      spawnSync("systemctl", ["--user", "stop", foreign]);
    }
  });
});

describe("up --from", needsSystemd, () => {
  const other = `${client}b`;
  const listen = (port: number) => `node -e 'require("http").createServer().listen(${port},"127.0.0.1")'`;
  const active = (repo: string) =>
    spawnSync("systemctl", ["--user", "is-active", `stand-${repo}`], { encoding: "utf8" }).stdout.trim() === "active";

  /** Two clients whose servers want the same port, with the first one running. */
  async function pair(extra = "") {
    const port = await freePort();
    const fx = fixture(
      `app:\n  base: main\n  compose: true\n  up: [web, srv]\n  services:\n    srv: { run: ${JSON.stringify(listen(port))}, port: ${port} }`,
      { deps: { web: ["redis"] } },
      { ...composeFiles(), "ui/README": "x" },
    );
    writeFileSync(
      fx.env.STAND_CONFIG!,
      readFileSync(fx.env.STAND_CONFIG!, "utf8") +
        `  ${other}:\n    root: ${fx.dir}\n    repos:\n      ui:\n        base: main\n        services:\n` +
        `          dev: { run: ${JSON.stringify(listen(port))}, port: ${port} }\n${extra}`,
    );
    const first = fx.run(["up"]);
    assert.equal(first.code, 0, first.out);
    const swap = (...args: string[]) => {
      const r = spawnSync(process.execPath, [cli, "up", other, "--timeout", "10", "--json", ...args], {
        env: fx.env,
        encoding: "utf8",
        cwd: fx.dir,
        timeout: 20_000,
      });
      return { code: r.status, doc: JSON.parse(r.stdout), out: r.stdout + r.stderr };
    };
    return { fx, port, swap };
  }

  test("previews, then stops one client's services and containers and starts the other on the same port", async () => {
    const { fx, swap } = await pair();
    try {
      const plain = swap();
      assert.equal(plain.code, 1);
      assert.match(plain.doc.items[0].reason, new RegExp(`Add --from ${client} to stop`));

      const preview = swap("--from", client, "--dry-run");
      assert.equal(preview.code, 0, preview.out);
      assert.deepEqual(preview.doc.from, { client, services: ["app:web", "app:redis", "app:srv"] });
      assert.ok(active(`${client}-app-srv`), "a dry run stops nothing");

      const done = swap("--from", client);
      assert.equal(done.code, 0, done.out);
      assert.equal(done.doc.items[0].result.status, "ready");
      assert.ok(!active(`${client}-app-srv`));
      assert.equal(running(fx.docker(), "web").length + running(fx.docker(), "redis").length, 0);
      assert.ok(active(`${other}-ui-dev`));
    } finally {
      fx.run(["down-all"]);
    }
  });

  test("leaves the first client running when the second is blocked by something else", async () => {
    const taken = createServer();
    await new Promise<void>((r) => taken.listen(0, "127.0.0.1", r));
    const { port } = taken.address() as { port: number };
    const { fx, swap } = await pair(`          extra: { run: "sleep 60", port: ${port} }\n`);
    try {
      const r = swap("--from", client);
      assert.equal(r.code, 1, r.out);
      assert.deepEqual(
        r.doc.items.map((i: UpItem) => i.result?.status),
        ["not-started", "blocked"],
      );
      assert.ok(active(`${client}-app-srv`));
      assert.equal(running(fx.docker(), "web").length, 1);
    } finally {
      taken.close();
      fx.run(["down-all"]);
    }
  });

  test("starts nothing when the first client cannot be fully stopped", async () => {
    const { fx, swap } = await pair();
    try {
      fx.setDocker((s) => (s.mode = "down"));
      const r = swap("--from", client);
      assert.equal(r.code, 1, r.out);
      assert.equal(r.doc.items[0].result.status, "not-started");
      assert.ok(!active(`${other}-ui-dev`));
    } finally {
      fx.setDocker((s) => (s.mode = "ok"));
      fx.run(["down-all"]);
    }
  });

  test("needs another known client", () => {
    const fx = fixture(`app:\n  base: main\n  services:\n    srv: { run: "sleep 60" }`, {}, { "app/README": "x" });
    assert.match(fx.run(["up", "--from", client]).out, /needs a different client/);
    assert.match(fx.run(["up", "--from", "nope"]).out, /unknown client "nope"/);
  });
});
