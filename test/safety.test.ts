import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";

import { commands } from "./fixture.ts";

function fixture(t: TestContext, names = ["api", "web"]) {
  const dir = mkdtempSync(join(tmpdir(), "stand-safety-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "work");
  const { stand, configFile, git: gitAt } = commands(dir);
  const repo = (name: string) => join(root, name);
  const git = (name: string, ...args: string[]) => gitAt(repo(name), ...args);
  for (const name of names) {
    mkdirSync(repo(name), { recursive: true });
    git(name, "init", "-qb", "main");
    git(name, "commit", "--allow-empty", "-qm", "init");
    git(name, "switch", "-qc", "old");
  }
  const config = (clients: unknown) => writeFileSync(configFile, stringify({ clients }));
  config({ acme: { root: "work", repos: Object.fromEntries(names.map((n) => [n, { base: "main" }])) } });
  const branches = () => names.map((name) => git(name, "branch", "--show-current"));
  return { dir, root, repo, git, config, stand, branches };
}

test("malformed selectors and incompatible flags cannot reach Git, Docker or systemd", (t) => {
  const { dir, config, stand } = fixture(t);
  config({
    acme: {
      root: "work",
      repos: { api: { base: "main", services: { dev: { run: "false" } } } },
      presets: { p: { api: ["dev"] } },
    },
    beta: { root: "elsewhere", repos: { other: { base: "main" } } },
  });
  const touched = join(dir, "touched");
  for (const tool of ["git", "systemctl", "systemd-run", "docker"])
    writeFileSync(join(dir, tool), `#!/bin/sh\ntouch "${touched}"\nexit 1\n`, { mode: 0o755 });
  for (const args of [
    ["sync", "acm"],
    ["sync", "acme", "api", "oops"],
    ["sync", "acme", "api:dev"],
    ["sync", "--all"],
    ["down", "--all", "acme"],
    ["down", "acme", "api", "p"],
    ["up", "acme", "api:"],
    ["up", "acme", "api:dev,"],
    ["up", "acme", "api:dev:other"],
    ["up", "acme", "--timeout=1e3"],
    ["restart", "acme", "--timeout=1", "--timeout=2"],
    ["logs", "acme", "--lines", "-1"],
    ["path", "acme", "p"],
    ["list", "acm"],
    ["list", "acme", "api"],
    ["switch", "acme", "--base", "typo"],
    ["switch", "acme", "--", "--detach"],
    ["switch", "acme", "@{-1}"],
    ["down", "acme", "--dry-run"],
    ["up", "acme", "--stash"],
  ]) {
    const r = stand(args);
    assert.equal(r.code, 2, `${args.join(" ")}: ${r.out}`);
    assert.equal(existsSync(touched), false, args.join(" "));
  }
  const r = stand(["sync", "typo", "--json"]);
  assert.equal(r.code, 2);
  assert.match(JSON.parse(r.stdout).error, /Unknown client/);
});

test("a client-wide typo cannot reset any repo to base, even with --stash", (t) => {
  const { stand, branches, repo, git } = fixture(t);
  writeFileSync(join(repo("api"), "keep"), "work");
  const r = stand(["switch", "acme", "missing", "--stash", "--json"]);
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.stdout).ok, false);
  assert.deepEqual(branches(), ["old", "old"]);
  assert.equal(git("api", "stash", "list"), "");
  assert.equal(readFileSync(join(repo("api"), "keep"), "utf8"), "work");
});

test("dry-run sees origin and base fallback without fetching, stashing or switching", (t) => {
  const { stand, branches, repo, git, dir } = fixture(t);
  const origin = join(dir, "origin.git");
  git("api", "clone", "-q", "--bare", ".", origin);
  git("api", "remote", "add", "origin", origin);
  git("api", "--git-dir", origin, "branch", "feature");
  writeFileSync(join(repo("api"), "keep"), "work");
  const refs = git("api", "show-ref");
  const r = stand(["switch", "acme", "feature", "--stash", "--dry-run", "--json"]);
  assert.equal(r.code, 0, r.out);
  const plan = JSON.parse(r.stdout);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.items[0].source, "origin");
  assert.equal(plan.items[0].stash, true);
  assert.equal(plan.items[1].fallback, true);
  assert.equal(git("api", "show-ref"), refs);
  assert.equal(existsSync(join(repo("api"), ".git", "FETCH_HEAD")), false);
  assert.deepEqual(branches(), ["old", "old"]);
  assert.equal(stand(["switch", "acme", "feature", "--stash"]).code, 0);
  assert.deepEqual(branches(), ["feature", "main"]);
});

test("unreachable origin blocks all changes even with a stale tracking ref", (t) => {
  const { stand, branches, git, dir } = fixture(t);
  git("api", "branch", "feature");
  git("web", "remote", "add", "origin", join(dir, "missing.git"));
  git("web", "update-ref", "refs/remotes/origin/feature", "HEAD");
  const r = stand(["switch", "acme", "feature"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /cannot check origin/);
  assert.deepEqual(branches(), ["old", "old"]);
});

test("a failed fetch after remote discovery blocks all stashes and switches", (t) => {
  const { stand, branches, git, repo, dir } = fixture(t);
  git("api", "branch", "feature");
  writeFileSync(join(repo("api"), "keep"), "work");
  const origin = join(dir, "origin.git");
  git("web", "clone", "-q", "--bare", ".", origin);
  git("web", "remote", "add", "origin", origin);
  git("web", "--git-dir", origin, "branch", "feature");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(dir, "git"), `#!/bin/sh\nif [ "$3" = fetch ]; then exit 42; fi\nexec "${realGit}" "$@"\n`, {
    mode: 0o755,
  });
  const r = stand(["switch", "acme", "feature", "--stash"]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /fetch failed/);
  assert.deepEqual(branches(), ["old", "old"]);
  assert.equal(git("api", "stash", "list"), "");
});

test("linked worktree conflicts are checked across the entire plan before stash", (t) => {
  const { stand, branches, git, repo, dir } = fixture(t);
  writeFileSync(join(repo("api"), "dirty"), "1");
  git("web", "worktree", "add", "-q", join(dir, "other tree"), "main");
  const r = stand(["switch", "acme", "--base", "--stash"]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /already checked out in worktree .*other tree/);
  assert.deepEqual(branches(), ["old", "old"]);
  assert.equal(git("api", "stash", "list"), "");
});

test("a checkout hook failure reports partial progress and the recoverable stash", (t) => {
  const { stand, git, repo } = fixture(t, ["api", "web", "last"]);
  writeFileSync(join(repo("web"), ".git", "hooks", "post-checkout"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(repo("web"), "work"), "keep");
  const r = stand(["switch", "acme", "--base", "--stash", "--json"]);
  assert.equal(r.code, 1, r.out);
  const { items } = JSON.parse(r.stdout);
  assert.equal(items[0].result, "switched");
  assert.equal(items[1].result, "failed");
  assert.equal(items[2].result, "skipped");
  assert.equal(git("last", "branch", "--show-current"), "old");
  assert.equal(items[1].stashOid, git("web", "rev-parse", "refs/stash"));
  git("web", "stash", "apply", "--index", items[1].stashOid);
  assert.equal(readFileSync(join(repo("web"), "work"), "utf8"), "keep");
});

test("a broken Compose branch is isolated from path, Git and unrelated service selection", (t) => {
  const { stand, config, repo } = fixture(t);
  config({
    acme: { root: "work", repos: { api: { base: "main" } } },
    beta: { root: "work/web", repos: { web: { path: ".", base: "main", compose: true, up: ["db"] } } },
  });
  for (const text of [undefined, "[", "services: {db: {ports: nope}}"]) {
    if (text) writeFileSync(join(repo("web"), "docker-compose.yaml"), text);
    assert.equal(stand(["path", "beta", "web"]).stdout.trim(), repo("web"));
    assert.equal(stand(["path", "web"], repo("web")).stdout.trim(), repo("web"));
    assert.equal(stand(["switch", "beta", "--base"]).code, 0);
    assert.equal(stand(["list", "acme"]).code, 0);
    const result = stand(["doctor", "beta", "--json"]);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /compose file/);
    assert.equal(JSON.parse(result.stdout).ok, false);
    assert.equal(stand(["up", "beta", "web:db", "--dry-run"]).code, 2);
    const status = JSON.parse(stand(["status", "--json"]).stdout);
    assert.match(status[1].repos[0].serviceError, /compose file/);
  }
  writeFileSync(
    join(repo("web"), "docker-compose.yaml"),
    "services: {db: {ports: ['127.0.0.1:1234:5432', {published: 2222}]}}",
  );
  const listed = JSON.parse(stand(["list", "beta", "--json"]).stdout);
  assert.deepEqual(listed.items[0].repos[0].services[0].ports, [1234, 2222]);
  const doctor = stand(["doctor", "acme", "--json"]);
  assert.equal(doctor.code, 0, doctor.out);
  assert.equal(JSON.parse(doctor.stdout).ok, true);
});

test("invalid config shapes, empty presets and invalid ports are usage errors", (t) => {
  const { config, stand } = fixture(t);
  const valid = { root: "work", repos: { api: { base: "main" } } };
  for (const raw of [
    [],
    null,
    { ...valid, root: 7 },
    { ...valid, repos: [] },
    { ...valid, presets: { p: {} } },
    { ...valid, presets: { p: { api: [] } } },
    { ...valid, presets: { "api:run": {} } },
    ...[
      { base: 123 },
      { path: false },
      { compose: {} },
      { up: "server" },
      { upp: [] },
      { services: { dev: { run: true } } },
      ...[0, 65536, "12", 1.2].map((port) => ({ services: { dev: { run: "echo", port } } })),
    ].map((opts) => ({ root: "work", repos: { api: { base: "main", ...opts } } })),
  ]) {
    config({ acme: raw });
    const result = stand(["list", "--json"]);
    assert.equal(result.code, 2, JSON.stringify(raw));
    assert.equal(JSON.parse(result.stdout).ok, false);
  }
});

test("a mistaken subdirectory cannot switch the parent worktree", (t) => {
  const { config, repo, stand, branches } = fixture(t);
  mkdirSync(join(repo("api"), "child"));
  config({ acme: { root: "work/api", repos: { child: { base: "main" } } } });
  assert.equal(stand(["switch", "acme", "--base"]).code, 1);
  assert.deepEqual(branches(), ["old", "old"]);
});

test("two selected worktrees cannot claim the same free branch", (t) => {
  const { config, repo, stand, git } = fixture(t, ["api"]);
  git("api", "worktree", "add", "-q", "-b", "second", repo("second"));
  config({ acme: { root: "work", repos: { api: { base: "main" }, second: { base: "main" } } } });
  writeFileSync(join(repo("api"), "keep"), "work");
  const result = stand(["switch", "acme", "--base", "--stash"]);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /also selected in worktree/);
  assert.equal(git("api", "stash", "list"), "");
  assert.equal(git("api", "branch", "--show-current"), "old");
});

test("sync JSON identifies just the inferred repo and requires an empty selection for global sync", (t) => {
  const { config, stand, git, repo, dir } = fixture(t);
  config({
    acme: { root: "work/api", repos: { api: { path: ".", base: "main" } } },
    beta: { root: "work/web", repos: { web: { path: ".", base: "main" } } },
  });
  for (const name of ["api", "web"]) {
    const remote = join(dir, name + ".git");
    git(name, "clone", "--bare", "-q", ".", remote);
    git(name, "remote", "add", "origin", remote);
  }
  const scoped = stand(["sync", "api", "--json"], repo("api"));
  assert.equal(scoped.code, 0, scoped.out);
  const { items } = JSON.parse(scoped.stdout);
  assert.equal(items.length, 1);
  assert.equal(items[0].client, "acme");
  assert.equal(existsSync(join(repo("web"), ".git", "FETCH_HEAD")), false);
  const all = stand(["sync", "--json"]);
  assert.equal(all.code, 0, all.out);
  assert.equal(JSON.parse(all.stdout).items.length, 2);
  assert.equal(existsSync(join(repo("web"), ".git", "FETCH_HEAD")), true);
});

test("a failed switch prints the exact stash recovery command in text mode", (t) => {
  const { stand, git, repo } = fixture(t, ["api"]);
  writeFileSync(join(repo("api"), ".git", "hooks", "post-checkout"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(repo("api"), "work"), "recover me");
  const result = stand(["switch", "acme", "--base", "--stash"]);
  assert.equal(result.code, 1, result.out);
  const oid = git("api", "rev-parse", "refs/stash");
  assert.ok(result.out.includes(`git -C '${repo("api")}' stash apply --index ${oid}`), result.out);
});

test("a blocked up plan cannot partially launch another service or print its command", (t) => {
  const { config, dir, stand } = fixture(t);
  config({
    acme: {
      root: "work",
      repos: {
        api: { base: "main", services: { server: { run: "echo private-value", port: 35577 } } },
        web: { base: "main", services: { server: { run: "false", port: 35577 } } },
      },
    },
  });
  const started = join(dir, "started");
  writeFileSync(join(dir, "systemctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(dir, "systemd-run"), `#!/bin/sh\ntouch "${started}"\nexit 1\n`, { mode: 0o755 });
  for (const extra of [["--dry-run"], []]) {
    const r = stand(["up", "acme", "--json", ...extra]);
    assert.equal(r.code, 1, r.out);
    assert.equal(JSON.parse(r.stdout).ok, false);
    assert.equal(existsSync(started), false);
    assert.doesNotMatch(r.stdout, /private-value/);
  }
});

test("down --all preserves a different invocation of an identically named unit", (t) => {
  const { config, dir, stand } = fixture(t);
  config({ acme: { root: "work", repos: { api: { base: "main", services: { dev: { run: "false" } } } } } });
  const units = join(dir, "state", "stand", "owned", "units");
  mkdirSync(units, { recursive: true });
  const unit = "stand-acme-api-dev";
  writeFileSync(
    join(units, unit + ".json"),
    JSON.stringify({
      client: "acme",
      repo: "api",
      service: "dev",
      unit,
      invocation: "earlier",
      startedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(
    join(dir, "systemctl"),
    `#!/bin/sh
case "$2" in
  list-units) echo "${unit}.service loaded active running" ;;
  show) echo replacement ;;
  stop) touch "${dir}/stopped" ;;
esac
`,
    { mode: 0o755 },
  );
  const result = stand(["down", "--all"]);
  assert.equal(result.code, 0, result.out);
  assert.equal(existsSync(join(dir, "stopped")), false, result.out);
});

test("corrupt ownership records fail closed without calling a stop command", (t) => {
  const { dir, stand } = fixture(t);
  const owned = join(dir, "state", "stand", "owned");
  mkdirSync(join(owned, "units"), { recursive: true });
  mkdirSync(join(owned, "compose"), { recursive: true });
  writeFileSync(join(owned, "units", "broken.json"), '{"unit":"../other"}');
  writeFileSync(join(owned, "compose", "broken.json"), '{"containers":[{"id":"x"}]}');
  for (const tool of ["systemctl", "docker"])
    writeFileSync(join(dir, tool), `#!/bin/sh\ntouch "${dir}/called"\nexit 1\n`, { mode: 0o755 });
  const result = stand(["down", "--all"]);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /unreadable ownership record/);
  assert.equal(existsSync(join(dir, "called")), false);
});

test("up --json emits a single error document even before service planning", (t) => {
  const { stand, config } = fixture(t);
  for (const args of [["api:unknown"], ["api:"], ["--timeout", "zero"]]) {
    const result = stand(["up", "--json", "acme", ...args]);
    assert.equal(result.code, 2, result.out);
    const doc = JSON.parse(result.stdout);
    assert.equal(doc.ok, false);
    assert.ok(doc.error);
  }
  config({ acme: { root: "work", repos: { api: { base: "main", compose: true } } } });
  const result = stand(["up", "acme", "--json"]);
  assert.equal(result.code, 2);
  assert.match(JSON.parse(result.stdout).error, /compose file/);
});
