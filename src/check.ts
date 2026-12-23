import { statSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import type { Repo } from "./config.ts";
import { git, isRoot, repoState } from "./git.ts";
import { run, which } from "./sh.ts";
import { bold, cyan, dim, green, red, table, yellow } from "./ui.ts";

/** Best first. A repo reports the worst status among its local and origin feature refs. */
const RANK = ["included", "equivalent", "content-present", "partial", "missing", "unknown"] as const;
type RefStatus = (typeof RANK)[number];
export type CheckStatus = RefStatus | "no-branch";

type Eval = {
  ref: string;
  oid: string;
  status: RefStatus;
  /** Feature commits not reachable from the target. */
  missing: number;
  /** Of the missing commits, those with a patch-equivalent commit in the target (cherry-pick or rebase). */
  equivalent: number;
  /** Target commits not in the feature. */
  targetAhead: number;
  mergeBase: string | null;
};

type Target = {
  spec: string;
  source: "head" | "local" | "origin";
  ref: string;
  oid: string;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
};

type CheckResult = { name: string; status: "pass" | "fail" | "unknown" | "not-run"; detail: string | null };

export type CheckItem = {
  client: string;
  repo: string;
  path: string;
  status: CheckStatus;
  verified: boolean;
  worktree: { exists: boolean; branch: string | null; detached: boolean; changes: number; clean: boolean };
  target: Target | null;
  feature: { local: Eval | null; remote: Eval | null; localVsRemote: { ahead: number; behind: number } | null };
  /** since: the commit the feature's changes are measured from, or null when Stand cannot tell. */
  migrations: { since: string | null; files: string[]; missingInTarget: string[] };
  checks: CheckResult[];
  lastFetch: string | null;
  notes: string[];
  error?: string;
};

const MIGRATION = [/(^|\/)(migrations?|migrate)\//i, /(^|\/)alembic\/versions\//i];
const isMigration = (repo: Repo, file: string) =>
  repo.migrations ? repo.migrations.some((g) => matchesGlob(file, g)) : MIGRATION.some((re) => re.test(file));

async function out(repo: Repo, args: string[]): Promise<string | undefined> {
  const r = await git(repo, args);
  return r.code === 0 ? r.stdout.trim() : undefined;
}
const oidOf = (repo: Repo, ref: string) => out(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
const lines = (text: string | undefined) => (text ? text.split("\n").filter(Boolean) : []);

/** Commits only in a, and only in b. */
async function counts(repo: Repo, a: string, b: string): Promise<[number, number] | undefined> {
  const r = await out(repo, ["rev-list", "--left-right", "--count", `${a}...${b}`]);
  if (!r) return undefined;
  const [left, right] = r.split(/\s+/).map(Number);
  return [left, right];
}

async function resolveTarget(repo: Repo, into: string | undefined): Promise<Target | string> {
  if (!into) {
    const oid = await oidOf(repo, "HEAD");
    if (!oid) return "HEAD has no commits";
    const s = await repoState(repo);
    return {
      spec: "HEAD",
      source: "head",
      ref: s.detached ? "HEAD" : `refs/heads/${s.branch}`,
      oid,
      upstream: s.upstream ?? null,
      ahead: s.upstream ? (s.ahead ?? null) : null,
      behind: s.upstream ? (s.behind ?? null) : null,
    };
  }
  const local = `refs/heads/${into}`;
  const localOid = await oidOf(repo, local);
  if (localOid) {
    const upstream = (await out(repo, ["for-each-ref", "--format=%(upstream)", local])) || null;
    const ab = upstream && (await oidOf(repo, upstream)) ? await counts(repo, local, upstream) : undefined;
    return {
      spec: into,
      source: "local",
      ref: local,
      oid: localOid,
      upstream: upstream?.replace(/^refs\/remotes\//, "") ?? null,
      ahead: ab?.[0] ?? null,
      behind: ab?.[1] ?? null,
    };
  }
  const remote = `refs/remotes/origin/${into}`;
  const remoteOid = await oidOf(repo, remote);
  if (remoteOid) return { spec: into, source: "origin", ref: remote, oid: remoteOid, upstream: null, ahead: null, behind: null };
  return `no branch "${into}" locally or in origin's last fetched refs`;
}

/** Feature files that differ between the merge base and the feature tip. */
async function featureFiles(repo: Repo, base: string, feature: string): Promise<string[] | undefined> {
  const r = await git(repo, ["diff", "--name-only", "--no-renames", "-z", base, feature, "--"]);
  return r.code === 0 ? r.stdout.split("\0").filter(Boolean) : undefined;
}

async function evaluate(repo: Repo, ref: string, oid: string, target: Target): Promise<Eval> {
  const e: Eval = { ref, oid, status: "unknown", missing: 0, equivalent: 0, targetAhead: 0, mergeBase: null };
  const ab = await counts(repo, oid, target.oid);
  if (!ab) return e;
  [e.missing, e.targetAhead] = ab;
  e.mergeBase = (await out(repo, ["merge-base", oid, target.oid])) ?? null;
  if (e.missing === 0) return { ...e, status: "included" };
  // "-" lines are feature commits whose patch already exists in the target.
  const cherry = await git(repo, ["cherry", target.oid, oid]);
  if (cherry.code !== 0) return e;
  e.equivalent = lines(cherry.stdout).filter((l) => l.startsWith("-")).length;
  if (e.equivalent === e.missing) return { ...e, status: "equivalent" };
  // A squash merge leaves no ancestry or per-commit patch match. Compare the files the feature touched.
  if (e.mergeBase) {
    const files = await featureFiles(repo, e.mergeBase, oid);
    if (files?.length) {
      const same = await git(repo, ["diff", "--quiet", "--no-renames", target.oid, oid, "--", ...files.map((f) => `:(literal)${f}`)]);
      if (same.code === 0) return { ...e, status: "content-present" };
    }
  }
  return { ...e, status: e.equivalent ? "partial" : "missing" };
}

/**
 * Where the feature's own changes start. For an included feature the merge base is the tip itself,
 * so look for the merge commit that brought it in, then for the repo's base branch.
 */
async function forkPoint(repo: Repo, e: Eval, target: Target): Promise<string | null> {
  if (e.mergeBase && e.mergeBase !== e.oid) return e.mergeBase;
  const path = lines(await out(repo, ["rev-list", "--first-parent", "--ancestry-path", `${e.oid}..${target.oid}`]));
  const merge = path.at(-1);
  if (merge && (await oidOf(repo, `${merge}^2`))) {
    const base = await out(repo, ["merge-base", `${merge}^1`, e.oid]);
    if (base && base !== e.oid) return base;
  }
  for (const ref of [`refs/heads/${repo.base}`, `refs/remotes/origin/${repo.base}`]) {
    const base = (await oidOf(repo, ref)) && (await out(repo, ["merge-base", ref, e.oid]));
    if (base && base !== e.oid) return base;
  }
  return null;
}

async function lastFetch(repo: Repo): Promise<string | null> {
  const dir = await out(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!dir) return null;
  try {
    return statSync(join(dir, "FETCH_HEAD")).mtime.toISOString();
  } catch {
    return null;
  }
}

/** Exit 0 passes, 1 fails, anything else (including a timeout or missing tool) is unknown. */
async function runCheck(repo: Repo, name: string, command: string, env: Record<string, string>): Promise<CheckResult> {
  // Like services and installs, use the tool versions the repo pins and not Stand's own Node.
  const mise = which("mise");
  const [cmd, ...args] = [...(mise ? [mise, "exec", "--"] : []), "sh", "-c", command];
  const timeoutMs = 30_000;
  const r = await run(cmd, args, { cwd: repo.path, env: { ...process.env, ...env }, timeoutMs });
  // Neither a timeout nor mise failing to start says anything about the check itself.
  const unanswered = r.stderr === `${cmd} timed out after ${timeoutMs}ms` || /^mise ERROR/m.test(r.stderr);
  const detail = (r.stdout.trim() || r.stderr.trim()).split("\n")[0]?.slice(0, 200) || null;
  return { name, status: r.code === 0 ? "pass" : r.code === 1 && !unanswered ? "fail" : "unknown", detail };
}

export async function checkRepo(repo: Repo, feature: string, into: string | undefined, runChecks: boolean): Promise<CheckItem> {
  const item: CheckItem = {
    client: repo.client,
    repo: repo.name,
    path: repo.path,
    status: "unknown",
    verified: false,
    worktree: { exists: false, branch: null, detached: false, changes: 0, clean: false },
    target: null,
    feature: { local: null, remote: null, localVsRemote: null },
    migrations: { since: null, files: [], missingInTarget: [] },
    checks: [...repo.checks.keys()].map((name) => ({ name, status: "not-run", detail: null })),
    lastFetch: null,
    notes: [],
  };
  if (!(await isRoot(repo))) return { ...item, error: "missing or not a Git worktree root" };
  const s = await repoState(repo);
  item.worktree = {
    exists: s.exists,
    branch: s.detached ? null : (s.branch ?? null),
    detached: !!s.detached,
    changes: s.changes,
    clean: s.exists && s.changes === 0,
  };
  item.lastFetch = await lastFetch(repo);

  const target = await resolveTarget(repo, into);
  if (typeof target === "string") return { ...item, error: target };
  item.target = target;

  const localRef = `refs/heads/${feature}`;
  const remoteRef = `refs/remotes/origin/${feature}`;
  const [localOid, remoteOid] = await Promise.all([oidOf(repo, localRef), oidOf(repo, remoteRef)]);
  if (localOid) item.feature.local = await evaluate(repo, localRef, localOid, target);
  if (remoteOid) item.feature.remote = await evaluate(repo, remoteRef, remoteOid, target);
  if (localOid && remoteOid && localOid !== remoteOid) {
    const ab = await counts(repo, localOid, remoteOid);
    if (ab) item.feature.localVsRemote = { ahead: ab[0], behind: ab[1] };
  } else if (localOid && remoteOid) item.feature.localVsRemote = { ahead: 0, behind: 0 };

  const evals = [item.feature.local, item.feature.remote].filter((e) => e !== null);
  if (!evals.length) {
    item.status = "no-branch";
    item.notes.push(`no "${feature}" locally or in origin's last fetched refs; a merged and deleted branch looks the same`);
  } else {
    item.status = evals.map((e) => e.status).reduce((a, b) => (RANK.indexOf(a) >= RANK.indexOf(b) ? a : b));
    item.verified = item.status === "included";
  }

  // Notes that change how far the answer can be trusted.
  if (target.source === "head" && !item.worktree.clean && item.worktree.exists)
    item.notes.push(`${s.changes} uncommitted change${s.changes === 1 ? "" : "s"} are not part of the check`);
  if (target.source === "head" && item.worktree.branch === feature) item.notes.push("HEAD is the feature branch itself");
  if (target.behind) item.notes.push(`${target.spec === "HEAD" ? "HEAD" : target.spec} is ${target.behind} behind ${target.upstream} (as of last fetch)`);
  if (item.feature.localVsRemote && (item.feature.localVsRemote.ahead || item.feature.localVsRemote.behind))
    item.notes.push(`local ${feature} differs from origin/${feature}: ${item.feature.localVsRemote.ahead} ahead, ${item.feature.localVsRemote.behind} behind`);
  if (localOid && !remoteOid) item.notes.push(`${feature} is not on origin (as of last fetch)`);
  if (item.status === "equivalent") item.notes.push("every missing commit has a matching patch in the target (cherry-pick or rebase); not proven by ancestry");
  if (item.status === "content-present")
    item.notes.push("files changed by the feature are identical in the target, likely a squash merge; not proven by ancestry");
  if (item.status === "missing" || item.status === "partial")
    item.notes.push("a squash merge followed by later edits to the same files cannot be detected");
  if (remoteOid) item.notes.push(item.lastFetch ? `origin refs as of last fetch ${item.lastFetch}` : "no fetch recorded, so origin refs may only reflect pushes from this clone");

  // Migration files the feature adds or changes, from the primary feature ref.
  const primary = evals.find((e) => e.status === item.status);
  if (primary && localOid && remoteOid && localOid !== remoteOid)
    item.notes.push(`commit counts and migration files use ${primary.ref}`);
  const since = primary && (await forkPoint(repo, primary, target));
  if (primary && since) {
    item.migrations.since = since;
    const files = await featureFiles(repo, since, primary.oid);
    if (!files) {
      item.migrations.since = null;
      item.notes.push("cannot read the feature diff, so migration files are unknown");
    } else item.migrations.files = files.filter((f) => isMigration(repo, f));
    if (item.migrations.files.length) {
      const specs = item.migrations.files.map((f) => `:(literal)${f}`);
      const tree = async (oid: string) => {
        const result = await git(repo, ["ls-tree", "-rz", "--name-only", oid, "--", ...specs]);
        return result.code === 0 ? new Set(result.stdout.split("\0")) : undefined;
      };
      const [present, exists] = await Promise.all([tree(target.oid), tree(primary.oid)]);
      // A migration the feature deletes is not expected in the target.
      if (present && exists)
        item.migrations.missingInTarget = item.migrations.files.filter((f) => exists.has(f) && !present.has(f));
      else item.notes.push("cannot determine which migrations exist in the target");
    }
  } else if (primary) item.notes.push("cannot tell where the feature started (fast-forward merge?), so migration files are unknown");

  if (runChecks && repo.checks.size) {
    const env = {
      STAND_CLIENT: repo.client,
      STAND_REPO: repo.name,
      STAND_FEATURE: feature,
      STAND_FEATURE_OID: primary?.oid ?? "",
      STAND_TARGET: target.spec,
      STAND_TARGET_REF: target.ref,
      STAND_TARGET_OID: target.oid,
      STAND_STATUS: item.status,
      STAND_MIGRATIONS: item.migrations.files.join("\n"),
    };
    item.checks = await Promise.all([...repo.checks].map(([name, cmd]) => runCheck(repo, name, cmd, env)));
  }
  return item;
}

const LABEL: Record<CheckStatus, (s: string) => string> = {
  included: green,
  equivalent: yellow,
  "content-present": yellow,
  partial: red,
  missing: red,
  unknown: red,
  "no-branch": dim,
};

function detail(item: CheckItem): string {
  if (item.error) return red(item.error);
  const e = [item.feature.local, item.feature.remote].find((ref) => ref?.status === item.status);
  const parts: string[] = [];
  const t = item.target;
  if (!t) return red("target unavailable");
  parts.push(`into ${t.source === "head" ? (item.worktree.branch ?? `detached ${t.oid.slice(0, 8)}`) : t.source === "origin" ? `origin/${t.spec}` : t.spec}`);
  if (e && e.missing) parts.push(`${e.missing} missing${e.equivalent ? `, ${e.equivalent} patch-equivalent` : ""}`);
  if (e && e.targetAhead) parts.push(`target ${e.targetAhead} ahead`);
  parts.push(item.worktree.clean ? "clean" : `${item.worktree.changes} changed`);
  return parts.join(", ");
}

/** Whether the feature is in each repo's target. Read-only: never fetches. */
export async function checkRepos(
  repos: Repo[],
  feature: string,
  opts: { into?: string; checks: boolean; json: boolean },
): Promise<boolean> {
  const items = await Promise.all(repos.map((repo) => checkRepo(repo, feature, opts.into, opts.checks)));
  const good =
    items.every((i) => i.status === "included" || i.status === "no-branch") && items.some((i) => i.status === "included");
  if (opts.json) {
    console.log(JSON.stringify({ command: "check", ok: good, feature, into: opts.into ?? null, items }, null, 2));
    return good;
  }
  const rows = items.map((i) => [bold(i.repo), LABEL[i.status](i.status), detail(i)]);
  console.log(`${bold(feature)} ${dim(`in ${opts.into ?? "current HEAD"} of each repo`)}`);
  console.log(table(rows));
  for (const i of items) {
    const extra: string[] = [];
    if (i.migrations.files.length)
      extra.push(
        `migrations: ${i.migrations.files.join(", ")}` +
          (i.migrations.missingInTarget.length ? yellow(` (${i.migrations.missingInTarget.length} not in target)`) : ""),
      );
    for (const c of i.checks)
      extra.push(`check ${cyan(c.name)}: ${c.status === "pass" ? green(c.status) : c.status === "not-run" ? dim("not run (use --checks)") : red(c.status)}${c.detail ? dim(` ${c.detail}`) : ""}`);
    extra.push(...i.notes.map(dim));
    if (extra.length) console.log(`  ${bold(i.repo)}\n${extra.map((l) => `    ${l}`).join("\n")}`);
  }
  if (!items.some((i) => i.status !== "no-branch")) console.log(yellow(`No repo has a branch named "${feature}".`));
  return good;
}
