// End-to-end tests against throwaway git repos and a real systemd user session.
// Run with: pnpm test
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

import { commands } from "./fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "stand-test-"));
const client = `standtest${process.pid}`;
const { configFile, git, stand } = commands(dir);
const branchOf = (repo: string) => git(join(dir, "work", repo), "branch", "--show-current");

/** Makes origin/<name>.git with a base branch, plus a clone at work/<name>. */
function makeRepo(name: string, base: string) {
  const seed = join(dir, "seed", name);
  git(dir, "init", "-q", "-b", base, seed);
  writeFileSync(join(seed, "README"), name);
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "init");
  git(dir, "clone", "-q", "--bare", seed, join(dir, "origin", `${name}.git`));
  git(dir, "clone", "-q", join(dir, "origin", `${name}.git`), join(dir, "work", name));
  return seed;
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const addr = s.address();
      assert.ok(addr && typeof addr === "object");
      const port = addr.port;
      s.close(() => resolve(port));
    });
  });
}

let port = 0;
let seedApi = "";

before(async () => {
  port = await freePort();
  seedApi = makeRepo("api", "development");
  makeRepo("web", "development");
  makeRepo("app", "main");
  const server = `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(${port},'127.0.0.1',()=>console.log('listening ${port}'))"`;
  writeFileSync(
    configFile,
    `clients:
  ${client}:
    root: ${join(dir, "work")}
    repos:
      api:
        base: development
        services:
          server: { run: "${server.replace(/"/g, '\\"')}", port: ${port} }
          slow: { run: "sleep 45", port: ${await freePort()} }
          crash: { run: "echo boom; exit 3", port: ${await freePort()} }
        up: [server]
      web:
        base: development
      app:
        base: main
    presets:
      both:
        api: [server]
`,
  );

  // feat/x: local branch in api, only on origin in web, absent in app.
  git(join(dir, "work", "api"), "switch", "-qc", "feat/x");
  git(join(dir, "work", "api"), "switch", "-q", "development");
  const webSeed = join(dir, "seed", "web");
  git(webSeed, "switch", "-qc", "feat/x");
  writeFileSync(join(webSeed, "pnpm-lock.yaml"), "lock: 1\n");
  git(webSeed, "add", ".");
  git(webSeed, "commit", "-qm", "deps");
  git(webSeed, "push", "-q", join(dir, "origin", "web.git"), "feat/x");
});

after(() => {
  spawnSync("systemctl", [
    "--user",
    "stop",
    `stand-${client}-api-server.service`,
    `stand-${client}-api-crash.service`,
    `stand-${client}-api-slow.service`,
  ]);
  rmSync(dir, { recursive: true, force: true });
});

describe("switch", () => {
  beforeEach(() => {
    for (const name of ["api", "web", "app"]) {
      const repo = join(dir, "work", name);
      git(repo, "switch", "-q", name === "app" ? "main" : "development");
      rmSync(join(repo, "dirty.txt"), { force: true });
    }
  });
  test("client-wide: local, from origin, and base fallback", () => {
    const r = stand(["switch", client, "feat/x"]);
    assert.equal(r.code, 0, r.out);
    assert.equal(branchOf("api"), "feat/x");
    assert.equal(branchOf("web"), "feat/x");
    assert.equal(branchOf("app"), "main");
    assert.match(r.out, /new local branch from origin/);
    assert.match(r.out, /run pnpm install/);
    assert.match(r.out, /already on main/);
  });

  test("status warns only when non-base branches differ", () => {
    git(join(dir, "work", "api"), "switch", "-q", "feat/x");
    assert.doesNotMatch(stand(["status", client]).out, /different branches/);
    git(join(dir, "work", "web"), "switch", "-qc", "other");
    assert.match(stand(["status", client]).out, /different branches: api=feat\/x, web=other/);
    const config = readFileSync(configFile, "utf8");
    try {
      writeFileSync(configFile, config.replace("      web:\n", "      web:\n        branchWarning: false\n"));
      const quiet = stand(["status", client]).out;
      assert.doesNotMatch(quiet, /different branches/);
      assert.match(quiet, /web\s+other/, "the branch itself is still shown");
      writeFileSync(configFile, config.replace("      web:\n", "      web:\n        branchWarning: nope\n"));
      assert.match(stand(["status", client]).out, /branchWarning must be true or false/);
    } finally {
      writeFileSync(configFile, config);
    }
  });

  test("completion offers what can come next", () => {
    const complete = (...words: string[]) => stand(["__complete", "--", ...words]).stdout.trim().split("\n");
    // feat/x exists only on origin in web, and not at all in app.
    git(join(dir, "work", "web"), "switch", "-q", "development");
    git(join(dir, "work", "web"), "branch", "-qD", "feat/x");
    assert.ok(complete("switch", client, "web").includes("feat/x"));
    assert.ok(!complete("switch", client, "app").includes("feat/x"));
    assert.ok(!complete("switch", client).includes("HEAD"));
    assert.ok(complete("check", client, "feat/x", "--into").includes("development"));

    const up = complete("up", "-i", client, "--timeout", "30");
    for (const item of ["api", "both", "api:server", "--build"]) assert.ok(up.includes(item), item);
    for (const item of ["--timeout", "--interactive", client]) assert.ok(!up.includes(item), item);
    assert.deepEqual(complete("up", client, "--timeout"), [""]);
    assert.ok(!complete("switch", client, "--base").includes("feat/x"));
    assert.deepEqual(complete("down", "--all"), [""]);
  });

  test("refuses everything when one repo has uncommitted changes", () => {
    git(join(dir, "work", "api"), "switch", "-q", "feat/x");
    git(join(dir, "work", "web"), "switch", "-qC", "other");
    writeFileSync(join(dir, "work", "web", "dirty.txt"), "x");
    const r = stand(["switch", client, "--base"]);
    assert.equal(r.code, 1);
    assert.match(r.out, /Nothing switched/);
    assert.match(r.out, /1 uncommitted change on other/);
    assert.equal(branchOf("api"), "feat/x", "api must not move when web is blocked");
  });

  test("--stash stashes and switches", () => {
    git(join(dir, "work", "web"), "switch", "-qC", "other");
    writeFileSync(join(dir, "work", "web", "dirty.txt"), "x");
    const r = stand(["switch", client, "--base", "--stash"]);
    assert.equal(r.code, 0, r.out);
    assert.equal(branchOf("api"), "development");
    assert.equal(branchOf("web"), "development");
    assert.match(git(join(dir, "work", "web"), "stash", "list"), /stand: before switching to development/);
  });

  test("a named repo must have the branch", () => {
    const r = stand(["switch", client, "app", "feat/x"]);
    assert.equal(r.code, 1);
    assert.match(r.out, /no branch "feat\/x" here or on origin/);
  });

  test("infers the client from the current folder and switches one repo", () => {
    const r = stand(["switch", "api", "feat/x"], join(dir, "work", "web"));
    assert.equal(r.code, 0, r.out);
    assert.equal(branchOf("api"), "feat/x");
    assert.equal(branchOf("web"), "development");
  });

  test("unknown repo lists the choices", () => {
    const r = stand(["switch", client, "nope", "main"]);
    assert.equal(r.code, 2);
    assert.match(r.out, /Choose from: api, web, app, both/);
  });
});

describe("sync", () => {
  test("fast-forwards a clean repo that is behind and leaves diverged ones", () => {
    stand(["switch", client, "--base"]);
    writeFileSync(join(seedApi, "new.txt"), "1");
    git(seedApi, "add", ".");
    git(seedApi, "commit", "-qm", "upstream work");
    git(seedApi, "push", "-q", join(dir, "origin", "api.git"), "development");

    const appWork = join(dir, "work", "app");
    const appSeed = join(dir, "seed", "app");
    writeFileSync(join(appSeed, "a.txt"), "remote");
    git(appSeed, "add", ".");
    git(appSeed, "commit", "-qm", "remote");
    git(appSeed, "push", "-q", "--force", join(dir, "origin", "app.git"), "main");
    writeFileSync(join(appWork, "b.txt"), "local");
    git(appWork, "add", ".");
    git(appWork, "commit", "-qm", "local");

    const r = stand(["sync", client]);
    assert.equal(r.code, 1, "diverged repo makes sync report a problem");
    assert.match(r.out, /api\s+development: pulled 1 commit/);
    assert.match(r.out, /app\s+main: diverged \(1 ahead, 1 behind\), left alone/);
    assert.ok(existsSync(join(dir, "work", "api", "new.txt")));
  });
});

const hasSystemd = spawnSync("systemctl", ["--user", "show", "--property=Version"]).status === 0;
describe("services", { skip: !hasSystemd && "requires a systemd user session" }, () => {
  test("a dry run is read-only and a never-ready unit fails visibly", () => {
    const plan = stand(["up", client, "api:slow", "--dry-run", "--json"]);
    assert.equal(plan.code, 0, plan.out);
    assert.equal(JSON.parse(plan.stdout).dryRun, true);
    assert.equal(existsSync(join(dir, "state", "stand", "logs", `${client}-api-slow.log`)), false);
    const active = () =>
      spawnSync("systemctl", ["--user", "is-active", "--quiet", `stand-${client}-api-slow`]).status === 0;
    assert.equal(active(), false);
    try {
      const result = stand(["up", client, "api:slow", "--timeout", "1", "--json"]);
      assert.equal(result.code, 1, result.out);
      assert.equal(JSON.parse(result.stdout).ok, false);
      assert.equal(active(), true);
      const status = stand(["status", client, "api", "--json"]);
      const services = JSON.parse(status.stdout)[0].repos[0].services;
      const slow = services.find((svc: { name: string }) => svc.name === "slow");
      assert.ok(slow);
      assert.notEqual(slow.state, "running");
      assert.notEqual(slow.state, "stopped");
      assert.equal(stand(["up", client, "api:slow", "--timeout", "1"]).code, 1);
    } finally {
      const stopped = stand(["down", "--all"]);
      assert.equal(stopped.code, 0, stopped.out);
      assert.equal(active(), false);
    }
  });

  test("up waits for the port, status shows it, a second up is a no-op", () => {
    const r = stand(["up", client]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, new RegExp(`api:server ready on http://localhost:${port}`));
    assert.match(stand(["status", client]).out, new RegExp(`● server:${port}`));
    assert.match(stand(["up", client, "api:server"]).out, /already running/);
  });

  test("logs show the service output", () => {
    assert.equal(stand(["up", client, "api:server"]).code, 0);
    const r = stand(["logs", client, "--no-follow"]);
    assert.match(r.out, new RegExp(`listening ${port}`));
  });

  test("restart brings it back", () => {
    assert.equal(stand(["up", client, "api:server"]).code, 0);
    const r = stand(["restart", client, "api"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /api:server stopped/);
    assert.match(r.out, /api:server ready/);
  });

  test("down stops it and frees the port", () => {
    assert.equal(stand(["up", client, "api:server"]).code, 0);
    const r = stand(["down", client]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /api:server stopped/);
    assert.match(stand(["status", client]).out, new RegExp(`· server:${port}`));
    assert.match(stand(["down", client]).out, /Nothing was running/);
  });

  test("a busy port is reported instead of starting", async () => {
    assert.equal(stand(["down", client]).code, 0);
    const blocker = createServer().listen(port, "127.0.0.1");
    await new Promise((r) => blocker.once("listening", r));
    try {
      const r = stand(["up", client, "both"]);
      assert.equal(r.code, 1);
      assert.match(r.out, new RegExp(`:${port} is in use by node \\(pid ${process.pid}\\) in `));
    } finally {
      blocker.close();
    }
  });

  test("a service that exits shows its log", () => {
    const r = stand(["up", client, "api:crash"]);
    assert.equal(r.code, 1);
    assert.match(r.out, /stopped right after starting/);
    assert.match(r.out, /boom/);
  });

  test("unknown service lists the choices", () => {
    const r = stand(["up", client, "api:nope"]);
    assert.equal(r.code, 2);
    assert.match(r.out, /Choose from: server, slow, crash/);
  });
});
