// End-to-end tests against throwaway git repos and a real systemd user session.
// Run with: pnpm test
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");
const dir = mkdtempSync(join(tmpdir(), "stand-test-"));
const configFile = join(dir, "stand.yaml");
const env = { ...process.env, STAND_CONFIG: configFile, XDG_STATE_HOME: join(dir, "state"), NO_COLOR: "1" };

function stand(args: string[], cwd = dir) {
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout + r.stderr };
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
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
      const port = (s.address() as { port: number }).port;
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
  standtest:
    root: ${join(dir, "work")}
    repos:
      api:
        base: development
        services:
          server: { run: "${server.replace(/"/g, '\\"')}", port: ${port} }
          crash: { run: "echo boom; exit 3", port: ${port + 1} }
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
  spawnSync("systemctl", ["--user", "stop", "stand-standtest-*"]);
  rmSync(dir, { recursive: true, force: true });
});

describe("switch", () => {
  test("client-wide: local, from origin, and base fallback", () => {
    const r = stand(["switch", "standtest", "feat/x"]);
    assert.equal(r.code, 0, r.out);
    assert.equal(branchOf("api"), "feat/x");
    assert.equal(branchOf("web"), "feat/x");
    assert.equal(branchOf("app"), "main");
    assert.match(r.out, /new local branch from origin/);
    assert.match(r.out, /run pnpm install/);
    assert.match(r.out, /already on main/);
  });

  test("status warns only when non-base branches differ", () => {
    assert.doesNotMatch(stand(["status", "standtest"]).out, /different branches/);
    git(join(dir, "work", "web"), "switch", "-qc", "other");
    assert.match(stand(["status", "standtest"]).out, /different branches: api=feat\/x, web=other/);
  });

  test("refuses everything when one repo has uncommitted changes", () => {
    writeFileSync(join(dir, "work", "web", "dirty.txt"), "x");
    const r = stand(["switch", "standtest", "--base"]);
    assert.equal(r.code, 1);
    assert.match(r.out, /Nothing switched/);
    assert.match(r.out, /1 uncommitted change on other/);
    assert.equal(branchOf("api"), "feat/x", "api must not move when web is blocked");
  });

  test("--stash stashes and switches", () => {
    const r = stand(["switch", "standtest", "--base", "--stash"]);
    assert.equal(r.code, 0, r.out);
    assert.equal(branchOf("api"), "development");
    assert.equal(branchOf("web"), "development");
    assert.match(git(join(dir, "work", "web"), "stash", "list"), /stand: before switching to development/);
  });

  test("a named repo must have the branch", () => {
    const r = stand(["switch", "standtest", "app", "feat/x"]);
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
    const r = stand(["switch", "standtest", "nope", "main"]);
    assert.equal(r.code, 2);
    assert.match(r.out, /Choose from: api, web, app, both/);
  });
});

describe("sync", () => {
  test("fast-forwards a clean repo that is behind and leaves diverged ones", () => {
    stand(["switch", "standtest", "--base"]);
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

    const r = stand(["sync", "standtest"]);
    assert.equal(r.code, 1, "diverged repo makes sync report a problem");
    assert.match(r.out, /api\s+development: pulled 1 commit/);
    assert.match(r.out, /app\s+main: diverged \(1 ahead, 1 behind\), left alone/);
    assert.ok(existsSync(join(dir, "work", "api", "new.txt")));
  });
});

describe("services", () => {
  test("up waits for the port, status shows it, a second up is a no-op", () => {
    const r = stand(["up", "standtest"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, new RegExp(`api:server ready on http://localhost:${port}`));
    assert.match(stand(["status", "standtest"]).out, new RegExp(`● server:${port}`));
    assert.match(stand(["up", "standtest", "api:server"]).out, /already running/);
  });

  test("logs show the service output", () => {
    const r = stand(["logs", "standtest", "--no-follow"]);
    assert.match(r.out, new RegExp(`listening ${port}`));
  });

  test("restart brings it back", () => {
    const r = stand(["restart", "standtest", "api"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /api:server stopped/);
    assert.match(r.out, /api:server ready/);
  });

  test("down stops it and frees the port", () => {
    const r = stand(["down", "standtest"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /api:server stopped/);
    assert.match(stand(["status", "standtest"]).out, new RegExp(`· server:${port}`));
    assert.match(stand(["down", "standtest"]).out, /Nothing was running/);
  });

  test("a busy port is reported instead of starting", async () => {
    const blocker = createServer().listen(port, "127.0.0.1");
    await new Promise((r) => blocker.once("listening", r));
    try {
      const r = stand(["up", "standtest", "both"]);
      assert.equal(r.code, 1);
      assert.match(r.out, new RegExp(`:${port} is in use by node \\(pid ${process.pid}\\) in `));
    } finally {
      blocker.close();
    }
  });

  test("a service that exits shows its log", () => {
    const r = stand(["up", "standtest", "api:crash"]);
    assert.equal(r.code, 1);
    assert.match(r.out, /stopped right after starting/);
    assert.match(r.out, /boom/);
  });

  test("unknown service lists the choices", () => {
    const r = stand(["up", "standtest", "api:nope"]);
    assert.equal(r.code, 2);
    assert.match(r.out, /Choose from: server, crash/);
  });
});
