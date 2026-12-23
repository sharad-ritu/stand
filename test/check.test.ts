// stand check against throwaway repos with local bare remotes.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";

import { commands, fakeMise } from "./fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "stand-check-"));
const { configFile, git, stand } = commands(dir);
const work = (name: string) => join(dir, "work", name);

function commit(repo: string, file: string, text: string, message = file) {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
  git(repo, "add", ".");
  git(repo, "commit", "-qm", message);
}

/** A clone at work/<name> of origin/<name>.git with one commit on main. */
function makeRepo(name: string) {
  const seed = join(dir, "seed", name);
  git(dir, "init", "-q", "-b", "main", seed);
  commit(seed, "README", name);
  git(dir, "clone", "-q", "--bare", seed, join(dir, "origin", `${name}.git`));
  git(dir, "clone", "-q", join(dir, "origin", `${name}.git`), work(name));
  return work(name);
}

type Item = {
  repo: string;
  status: string;
  verified: boolean;
  worktree: { clean: boolean; changes: number; branch: string | null };
  target: { source: string; ref: string; behind: number | null } | null;
  feature: {
    local: { missing: number; equivalent: number } | null;
    remote: { missing: number } | null;
    localVsRemote: { ahead: number; behind: number } | null;
  };
  migrations: { since: string | null; files: string[]; missingInTarget: string[] };
  checks: { name: string; status: string; detail: string | null }[];
  notes: string[];
  error?: string;
};
function check(args: string[]) {
  const r = stand(["check", "acme", ...args, "--json"]);
  const doc = JSON.parse(r.stdout);
  const items = Object.fromEntries(doc.items.map((i: Item) => [i.repo, i])) as Record<string, Item>;
  return { code: r.code, doc, items, out: r.out };
}

before(() => {
  // merged: a real merge into main, with a migration.
  const merged = makeRepo("merged");
  git(merged, "switch", "-qc", "feat/x");
  commit(merged, "db/migrations/001_add.sql", "create table t();");
  git(merged, "push", "-qu", "origin", "feat/x");
  git(merged, "switch", "-q", "main");
  git(merged, "merge", "-q", "--no-ff", "-m", "merge", "feat/x");
  git(merged, "push", "-q", "origin", "main");

  // squashed: squash-merged into main.
  const squashed = makeRepo("squashed");
  git(squashed, "switch", "-qc", "feat/x");
  commit(squashed, "a.txt", "1");
  commit(squashed, "a.txt", "2");
  git(squashed, "push", "-qu", "origin", "feat/x");
  git(squashed, "switch", "-q", "main");
  git(squashed, "merge", "-q", "--squash", "feat/x");
  git(squashed, "commit", "-qm", "squash");

  // picked: the feature commit cherry-picked onto main.
  const picked = makeRepo("picked");
  commit(picked, "other.txt", "main moves on");
  git(picked, "switch", "-qc", "feat/x", "HEAD~1");
  commit(picked, "b.txt", "b");
  git(picked, "switch", "-q", "main");
  git(picked, "cherry-pick", "feat/x");

  // open: not merged, with a migration and one unpushed commit.
  const open = makeRepo("open");
  git(open, "switch", "-qc", "feat/x");
  commit(open, "prisma/migrations/2026_x/migration.sql", "alter table t;");
  git(open, "push", "-qu", "origin", "feat/x");
  commit(open, "c.txt", "unpushed");
  git(open, "switch", "-q", "main");
  // release exists only on origin.
  git(open, "push", "-q", "origin", "main:release");
  git(open, "fetch", "-q", "origin");

  makeRepo("plain");
  fakeMise(dir);

  writeFileSync(
    configFile,
    `clients:
  acme:
    root: ${join(dir, "work")}
    repos:
      merged:
        base: main
        checks:
          ci: echo "green for $STAND_FEATURE into $STAND_TARGET"
          db: 'test -z "$STAND_MIGRATIONS"'
          broken: exit 7
          tools: echo "$VIA_MISE"
          untrusted: echo "mise ERROR config is not trusted" >&2; exit 1
      squashed: { base: main }
      picked: { base: main }
      open:
        base: main
        migrations: ["prisma/**/*.sql"]
      plain: { base: main }
`,
  );
});

after(() => rmSync(dir, { recursive: true, force: true }));

describe("check", () => {
  test("classifies merge, squash, cherry-pick, open and absent branches", () => {
    const { code, doc, items } = check(["feat/x", "--into", "main"]);
    assert.equal(code, 1, "an open branch means not everything is included");
    assert.equal(doc.command, "check");
    assert.equal(doc.ok, false);
    assert.equal(doc.into, "main");

    assert.equal(items.merged.status, "included");
    assert.equal(items.merged.verified, true);
    assert.equal(items.merged.target?.source, "local");
    assert.deepEqual(items.merged.migrations.files, ["db/migrations/001_add.sql"]);
    assert.deepEqual(items.merged.migrations.missingInTarget, []);
    assert.match(items.merged.migrations.since ?? "", /^[0-9a-f]{40}$/);

    assert.equal(items.squashed.status, "content-present");
    assert.equal(items.squashed.verified, false);
    assert.ok(items.squashed.notes.some((n) => /squash merge; not proven/.test(n)));
    assert.equal(items.squashed.target?.behind, 0);

    assert.equal(items.picked.status, "equivalent");
    assert.equal(items.picked.feature.local?.equivalent, 1);

    assert.equal(items.open.status, "missing");
    assert.equal(items.open.feature.local?.missing, 2);
    assert.equal(items.open.feature.remote?.missing, 1);
    assert.deepEqual(items.open.feature.localVsRemote, { ahead: 1, behind: 0 });
    assert.deepEqual(items.open.migrations.missingInTarget, ["prisma/migrations/2026_x/migration.sql"]);

    assert.equal(items.plain.status, "no-branch");
    assert.equal(items.plain.feature.local, null);
  });

  test("exits 0 when every selected repo with the branch includes it", () => {
    const r = check(["merged", "plain", "feat/x", "--into", "main"]);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.doc.ok, true);
  });

  test("defaults to HEAD and reports dirty worktrees", () => {
    git(work("open"), "switch", "-q", "feat/x");
    writeFileSync(join(work("merged"), "dirty.txt"), "x");
    try {
      const { items } = check(["merged", "open", "feat/x"]);
      assert.equal(items.open.status, "included");
      assert.equal(items.open.target?.source, "head");
      assert.ok(items.open.notes.includes("HEAD is the feature branch itself"));
      assert.equal(items.merged.worktree.clean, false);
      assert.equal(items.merged.worktree.changes, 1);
      assert.ok(items.merged.notes.some((n) => /uncommitted change/.test(n)));
    } finally {
      git(work("open"), "switch", "-q", "main");
      rmSync(join(work("merged"), "dirty.txt"));
    }
  });

  test("falls back to origin for a target without a local branch", () => {
    const { items } = check(["open", "feat/x", "--into", "release"]);
    assert.equal(items.open.target?.source, "origin");
    assert.equal(items.open.target?.ref, "refs/remotes/origin/release");
    assert.equal(items.open.status, "missing");
  });

  test("an unknown target is an honest unknown, not a failure to run", () => {
    const { code, items } = check(["merged", "feat/x", "--into", "nope"]);
    assert.equal(code, 1);
    assert.equal(items.merged.status, "unknown");
    assert.match(items.merged.error ?? "", /no branch "nope"/);
  });

  test("configured checks run only with --checks", () => {
    const skipped = check(["merged", "feat/x", "--into", "main"]);
    assert.deepEqual(
      skipped.items.merged.checks.map((c) => c.status),
      Array(5).fill("not-run"),
    );
    const ran = check(["merged", "feat/x", "--into", "main", "--checks"]);
    const by = Object.fromEntries(ran.items.merged.checks.map((c) => [c.name, c]));
    assert.equal(by.ci.status, "pass");
    assert.equal(by.ci.detail, "green for feat/x into main");
    assert.equal(by.db.status, "fail");
    assert.equal(by.broken.status, "unknown");
    assert.equal(by.tools.detail, "via mise");
    assert.equal(by.untrusted.status, "unknown", "mise could not run the check");
    assert.equal(ran.code, 0, "checks are reported but do not change the Git verdict");
  });

  test("a remote-only migration is reported when the local feature is already merged", () => {
    const repo = work("plain");
    git(repo, "branch", "feature-local", "main");
    git(repo, "switch", "-qc", "other-work");
    try {
      commit(repo, "db/migrations/remote.sql", "select 1;");
      git(repo, "update-ref", "refs/remotes/origin/feature-local", "HEAD");
      const { items } = check(["plain", "feature-local", "--into", "main"]);
      assert.equal(items.plain.status, "missing");
      assert.deepEqual(items.plain.migrations.missingInTarget, ["db/migrations/remote.sql"]);
      assert.match(stand(["check", "acme", "plain", "feature-local", "--into", "main"]).out, /1 missing/);
    } finally {
      git(repo, "switch", "-q", "main");
    }
  });

  test("human output and usage errors", () => {
    const r = stand(["check", "acme", "feat/x", "--into", "main"]);
    assert.equal(r.code, 1);
    assert.match(r.out, /merged\s+included/);
    assert.match(r.out, /squashed\s+content-present/);
    assert.match(r.out, /check ci: not run/);
    assert.equal(stand(["check", "acme"]).code, 2);
    assert.equal(stand(["check", "acme", "feat/x", "--stash"]).code, 2);
    assert.match(stand(["__complete", "check", "acme"]).out, /feat\/x/);
  });
});
