import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { commands, fakeMise } from "./fixture.ts";

test("install targets tracked lockfile directories and switch installs only changes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "stand-install-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { git, stand, configFile } = commands(dir);
  writeFileSync(configFile, `clients:
  demo:
    root: ${dir}
    repos:
      api: { base: main }
      web: { base: main }
`);
  const log = join(dir, "calls");
  fakeMise(dir);
  for (const cmd of ["pnpm", "npm", "flutter", "yarn"]) {
    writeFileSync(join(dir, cmd), `#!/bin/sh
echo "installer output"
echo "$PWD ${cmd} $* $VIA_MISE" >> "${log}"
if [ -f "${dir}/fail" ]; then exit 7; fi
`, { mode: 0o755 });
  }
  const api = join(dir, "api");
  const nested = join(api, "service a");
  const web = join(dir, "web");
  for (const repo of [api, web]) {
    git(dir, "init", "-qb", "main", repo);
    writeFileSync(join(repo, repo === api ? "pnpm-lock.yaml" : "package-lock.json"), "original");
    if (repo === api) {
      mkdirSync(nested);
      writeFileSync(join(nested, "pnpm-lock.yaml"), "old");
    }
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "base");
    git(repo, "switch", "-qc", "feature");
    if (repo === api) {
      writeFileSync(join(nested, "pnpm-lock.yaml"), "new");
      git(repo, "commit", "-qam", "deps");
    }
    git(repo, "switch", "-q", "main");
  }
  writeFileSync(join(web, "yarn.lock"), "untracked");
  const preview = stand(["install", "demo", "--dry-run", "--json"]);
  assert.equal(preview.code, 0, preview.out);
  assert.deepEqual(JSON.parse(preview.stdout).items.map((i: { tasks: unknown[] }) => i.tasks.length), [2, 1]);
  assert.equal(stand(["switch", "demo", "feature", "--install"]).code, 1);
  assert.ok(!existsSync(log));
  rmSync(join(web, "yarn.lock"));
  assert.equal(stand(["switch", "demo", "feature", "--install", "--dry-run"]).code, 0);
  assert.ok(!existsSync(log));
  const switched = stand(["switch", "demo", "feature", "--install", "--json"]);
  assert.equal(switched.code, 0, switched.out);
  assert.equal(JSON.parse(switched.stdout).items[0].dependencies.tasks[0].code, 0);
  assert.equal(stand(["switch", "demo", "feature", "--install"]).code, 0);
  assert.equal(readFileSync(log, "utf8"), `${nested} pnpm install via mise\n`);
  const install = stand(["install", "demo", "web"]);
  assert.equal(install.code, 0, install.out);
  assert.equal(readFileSync(log, "utf8"), `${nested} pnpm install via mise\n${web} npm install via mise\n`);
  writeFileSync(join(dir, "fail"), "");
  const failed = stand(["switch", "demo", "--base", "--install", "--json"]);
  assert.equal(failed.code, 1, failed.out);
  assert.equal(JSON.parse(failed.stdout).items[0].dependencies.tasks[0].code, 7);
  assert.equal(git(web, "branch", "--show-current"), "main");
  assert.equal(stand(["install", "demo", "api"]).code, 1);
});

test("switch --sync installs the final diff once, sync follows upstream, update merges base safely", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "stand-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { git, stand, configFile } = commands(dir);
  const repo = join(dir, "app");
  const seed = join(dir, "seed");
  writeFileSync(configFile, `clients:
  demo:
    root: ${dir}
    repos:
      app: { base: main }
`);
  const log = join(dir, "calls");
  fakeMise(dir);
  writeFileSync(join(dir, "pnpm"), `#!/bin/sh
cat pnpm-lock.yaml >> "${log}"
`, { mode: 0o755 });
  function commit(cwd: string, file: string, value: string) {
    writeFileSync(join(cwd, file), value);
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", value);
  }
  git(dir, "init", "-qb", "main", seed);
  commit(seed, "pnpm-lock.yaml", "a");
  git(seed, "switch", "-qc", "feature");
  commit(seed, "pnpm-lock.yaml", "b");
  git(dir, "clone", "-q", seed, repo);
  git(repo, "switch", "-q", "main");
  commit(seed, "pnpm-lock.yaml", "c");
  assert.equal(stand(["st", "demo", "--json"]).stdout, stand(["status", "demo", "--json"]).stdout);
  assert.equal(stand(["switch", "demo", "feature", "--sync", "--install", "--dry-run"]).code, 0);
  assert.equal(git(repo, "branch", "--show-current"), "main");
  assert.ok(!existsSync(log));
  const switched = stand(["switch", "demo", "feature", "--sync", "--install", "--json"]);
  assert.equal(switched.code, 0, switched.out);
  assert.equal(JSON.parse(switched.stdout).items[0].sync.ok, true);
  assert.equal(readFileSync(log, "utf8"), "c");
  commit(seed, "pnpm-lock.yaml", "d");
  assert.equal(stand(["switch", "demo", "feature", "--sync", "--install"]).code, 0);
  commit(seed, "pnpm-lock.yaml", "e");
  assert.equal(stand(["sync", "demo", "--install"]).code, 0);
  assert.equal(readFileSync(log, "utf8"), "cde");
  git(seed, "switch", "-q", "main");
  commit(seed, "base.txt", "from main");
  const feature = git(repo, "rev-parse", "HEAD");
  const update = stand(["update", "demo", "--json"]);
  assert.equal(update.code, 0, update.out);
  assert.equal(git(repo, "branch", "--show-current"), "feature");
  assert.equal(git(repo, "rev-parse", "HEAD^1"), feature);
  assert.equal(git(repo, "rev-parse", "HEAD^2"), git(seed, "rev-parse", "HEAD"));
  commit(seed, "pnpm-lock.yaml", "conflict");
  const merged = git(repo, "rev-parse", "HEAD");
  const blocked = stand(["update", "demo"]);
  assert.equal(blocked.code, 1);
  assert.match(blocked.out, /conflicts with origin\/main/);
  assert.equal(git(repo, "rev-parse", "HEAD"), merged);
  assert.equal(git(repo, "status", "--porcelain"), "");
});
