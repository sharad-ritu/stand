import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { Repo } from "./config.ts";
import { type PlanOptions, planMode, printResult } from "./plan.ts";
import { run, type Result } from "./sh.ts";
import { UserError, bold, dim, fail, green, ok, red, tilde, warn, yellow } from "./ui.ts";

// Ignore repository overrides inherited from callers such as Git hooks.
const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
for (const key of [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
])
  delete gitEnv[key];

export const git = (repo: Repo, args: string[], timeoutMs?: number) =>
  run("git", ["-C", repo.path, ...args], { timeoutMs, env: gitEnv });

const reason = (r: Result) => r.stderr.trim() || r.stdout.trim() || `git exited with ${r.code}`;

export async function isRoot(repo: Repo): Promise<boolean> {
  const r = await git(repo, ["rev-parse", "--is-inside-work-tree", "--show-prefix"]);
  return r.code === 0 && r.stdout === "true\n\n";
}

export type RepoState = {
  exists: boolean;
  branch?: string;
  detached?: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
  changes: number;
};

/** Branch, upstream distance and uncommitted change count from one `git status` call. */
export async function repoState(repo: Repo): Promise<RepoState> {
  if (!existsSync(repo.path) || !(await isRoot(repo))) return { exists: false, changes: 0 };
  const r = await git(repo, ["status", "--porcelain=v2", "--branch", "--untracked-files=normal"]);
  if (r.code !== 0) return { exists: false, changes: 0 };
  const s: RepoState = { exists: true, changes: 0 };
  let oid = "";
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("# branch.oid ")) oid = line.slice(13);
    else if (line.startsWith("# branch.head ")) {
      const head = line.slice(14);
      if (head === "(detached)") s.detached = true;
      else s.branch = head;
    } else if (line.startsWith("# branch.upstream ")) s.upstream = line.slice(18);
    else if (line.startsWith("# branch.ab ")) {
      const [a, b] = line.slice(12).split(" ");
      s.ahead = Number(a);
      s.behind = -Number(b);
    } else if (line && !line.startsWith("#")) s.changes++;
  }
  if (s.detached) s.branch = oid.slice(0, 8);
  return s;
}

const LOCKFILES = new Map([
  ["package-lock.json", "npm install"],
  ["pnpm-lock.yaml", "pnpm install"],
  ["yarn.lock", "yarn install"],
  ["pubspec.lock", "flutter pub get"],
]);

/** Lockfiles that differ between two commits, with the install command each needs. */
async function changedLockfiles(repo: Repo, from: string, to: string): Promise<string[]> {
  if (!from || !to || from === to) return [];
  const r = await git(repo, ["diff", "--name-only", from, to, "--"]);
  const cmds = new Set<string>();
  for (const file of r.stdout.split("\n")) {
    const command = LOCKFILES.get(basename(file));
    if (command) cmds.add(command);
  }
  return [...cmds];
}

type Source = "local" | "origin";
type Target = { target: string; source: Source; fallback: boolean };
type Decision =
  | { action: "blocked"; error: string }
  | (Target & { action: "stay"; stash: false })
  | (Target & { action: "switch"; stash: boolean; mainWorktree: string });
type Plan = { repo: Repo; state: RepoState; decision: Decision };
type SwitchOptions = PlanOptions & { explicit: boolean; stash: boolean };

export async function requireBranch(branch: string | undefined): Promise<string> {
  if (!branch) throw new UserError("Which branch? e.g. stand switch acme feat/invoices");
  // --branch expands @{-1} against the caller's repo. Only accept literal branch names.
  if (
    branch.startsWith("-") ||
    branch === "@" ||
    branch.includes("@{") ||
    (await run("git", ["check-ref-format", "--branch", branch], { env: gitEnv })).code !== 0
  )
    throw new UserError(`Invalid branch name "${branch}"`);
  return branch;
}

/** No writes, including to FETCH_HEAD. Only ls-remote exit 2 confirms a missing remote ref. */
async function findBranch(repo: Repo, name: string): Promise<Source | undefined> {
  const ref = `refs/heads/${name}`;
  const local = await git(repo, ["show-ref", "--verify", "--quiet", ref]);
  if (local.code === 0) return "local";
  if (local.code !== 1) throw new UserError(reason(local));
  const remotes = await git(repo, ["remote"]);
  if (remotes.code !== 0) throw new UserError(reason(remotes));
  if (!remotes.stdout.split("\n").includes("origin")) return;
  const remote = await git(repo, ["ls-remote", "--exit-code", "--heads", "origin", ref], 20_000);
  if (remote.code === 2) return;
  if (remote.code !== 0) throw new UserError(`cannot check origin for "${name}": ${reason(remote)}`);
  return "origin";
}

async function decide(
  repo: Repo,
  state: RepoState,
  branch: string | undefined,
  opts: SwitchOptions,
): Promise<Decision> {
  if (!state.exists) return { action: "blocked", error: `${tilde(repo.path)} is missing or not a Git worktree root` };
  const want = branch ?? repo.base;
  let target = want;
  let source = await findBranch(repo, want);
  const fallback = !source;
  if (!source && branch && !opts.explicit && want !== repo.base) {
    target = repo.base;
    source = await findBranch(repo, target);
  }
  if (!source) return { action: "blocked", error: `no branch "${target}" here or on origin` };
  if (state.branch === target && !state.detached) return { action: "stay", target, source, fallback, stash: false };

  const trees = await git(repo, ["worktree", "list", "--porcelain", "-z"]);
  if (trees.code !== 0) return { action: "blocked", error: reason(trees) };
  const fields = trees.stdout.split("\0");
  const mainWorktree = fields[0].slice("worktree ".length);
  let path = "";
  for (const field of fields) {
    if (field.startsWith("worktree ")) path = field.slice(9);
    if (field === `branch refs/heads/${target}`)
      return { action: "blocked", error: `"${target}" is already checked out in worktree ${tilde(path)}` };
  }

  const dir = await git(repo, ["rev-parse", "--absolute-git-dir"]);
  if (dir.code !== 0) return { action: "blocked", error: reason(dir) };
  for (const marker of [
    "MERGE_HEAD",
    "rebase-merge",
    "rebase-apply",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "sequencer",
    "index.lock",
  ]) {
    if (existsSync(resolve(dir.stdout.trimEnd(), marker)))
      return { action: "blocked", error: `Git operation in progress (${marker})` };
  }
  if (state.changes && !opts.stash)
    return {
      action: "blocked",
      error: `${state.changes} uncommitted change${state.changes === 1 ? "" : "s"} on ${state.branch}. Commit or use --stash.`,
    };
  return { action: "switch", target, source, fallback, mainWorktree, stash: state.changes > 0 };
}

type Outcome =
  | { result: "skipped" | "planned" | "unchanged" }
  | { result: "switched"; stashOid?: string; installs: string[]; behind?: number }
  | { result: "failed"; error: string; stashOid?: string; current?: string };

const oid = async (repo: Repo, ref: string) =>
  (await git(repo, ["rev-parse", "--verify", "--quiet", ref])).stdout.trim();

async function executeSwitch(repo: Repo, step: Extract<Decision, { action: "switch" }>): Promise<Outcome> {
  const before = await oid(repo, "HEAD");
  let stashOid: string | undefined;
  if (step.stash) {
    const prev = await oid(repo, "refs/stash");
    const saved = await git(repo, [
      "stash",
      "push",
      "--include-untracked",
      "-m",
      `stand: before switching to ${step.target}`,
    ]);
    const next = await oid(repo, "refs/stash");
    if (next && prev !== next) stashOid = next;
    if (saved.code !== 0 || !stashOid)
      return { result: "failed", stashOid, error: `could not stash: ${reason(saved)}` };
  }
  const args =
    step.source === "origin"
      ? ["switch", "-c", step.target, "--track", `refs/remotes/origin/${step.target}`]
      : ["switch", "--no-guess", step.target];
  const r = await git(repo, args);
  const state = await repoState(repo);
  if (r.code !== 0 || state.branch !== step.target || state.detached)
    return {
      result: "failed",
      stashOid,
      current: state.branch,
      error: r.code ? reason(r) : "branch verification failed",
    };
  const installs = await changedLockfiles(repo, before, await oid(repo, "HEAD"));
  return { result: "switched", stashOid, installs, behind: state.behind };
}

function reportSwitch(plan: Plan, outcome: Outcome, branch?: string) {
  const { repo, state, decision } = plan;
  const name = bold(repo.name.padEnd(10));
  if (decision.action === "blocked") fail(`${name} ${decision.error}`);
  else if (outcome.result === "failed") {
    fail(`${name} ${outcome.error}`);
    if (outcome.current) console.log(`  Now on ${outcome.current}`);
  } else if (outcome.result === "skipped") console.log(dim(`${name} skipped`));
  else {
    const notes = [];
    if (decision.source === "origin") notes.push("new local branch from origin");
    if (decision.fallback) notes.push(`no "${branch}" here, using base`);
    if (outcome.result === "switched" && outcome.behind)
      notes.push(yellow(`${outcome.behind} behind upstream, run stand sync`));
    const action =
      decision.action === "stay"
        ? `already on ${decision.target}`
        : `${dim(state.branch ?? "?")} → ${green(decision.target)}`;
    const prefix =
      outcome.result === "planned" && decision.action === "switch"
        ? decision.stash
          ? "would stash and switch "
          : "would switch "
        : "";
    ok(`${name} ${prefix}${action}${notes.length ? dim("  " + notes.join(", ")) : ""}`);
    if (outcome.result === "switched")
      for (const cmd of outcome.installs) warn(`dependencies changed, run ${bold(cmd)} in ${tilde(repo.path)}`);
  }
  if ("stashOid" in outcome && outcome.stashOid) {
    const path = repo.path.replaceAll("'", "'\\''");
    warn(
      `${repo.name} changes stashed. To restore on the intended branch: git -C '${path}' stash apply --index ${outcome.stashOid}`,
    );
  }
}

export async function switchRepos(repos: Repo[], branch: string | undefined, opts: SwitchOptions): Promise<boolean> {
  for (const base of new Set(repos.map((repo) => repo.base))) await requireBranch(base);
  const plans: Plan[] = await Promise.all(
    repos.map(async (repo) => {
      const state = await repoState(repo);
      try {
        return { repo, state, decision: await decide(repo, state, branch, opts) };
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        return { repo, state, decision: { action: "blocked", error: error.message } };
      }
    }),
  );
  if (branch && plans.every((p) => p.decision.action !== "blocked" && p.decision.fallback)) {
    for (const p of plans) p.decision = { action: "blocked", error: `no branch "${branch}" in any selected repo` };
  }
  // Two selected worktrees may both target a branch that is currently free.
  const checkouts = new Map<string, string>();
  for (const plan of plans) {
    const step = plan.decision;
    if (step.action !== "switch") continue;
    const key = `${step.mainWorktree}\0${step.target}`;
    const other = checkouts.get(key);
    if (other) plan.decision = { action: "blocked", error: `"${step.target}" also selected in worktree ${other}` };
    checkouts.set(key, plan.repo.name);
  }
  const mode = () =>
    planMode(
      opts,
      plans.map((p) => p.decision),
    );
  // Fetch all required remote branches before the first stash or checkout.
  if (mode() === "execute") {
    await Promise.all(
      plans.map(async (plan) => {
        const step = plan.decision;
        if (step.action !== "switch" || step.source !== "origin") return;
        const ref = `+refs/heads/${step.target}:refs/remotes/origin/${step.target}`;
        const r = await git(plan.repo, ["fetch", "--quiet", "--no-tags", "origin", ref], 20_000);
        if (r.code !== 0) plan.decision = { action: "blocked", error: `fetch failed: ${reason(r)}` };
      }),
    );
  }

  const operation = mode();
  let good = operation !== "blocked";
  if (!good && !opts.json) console.log(red(bold("Nothing switched.")) + " Fix these first:");
  const items = [];
  for (const plan of plans) {
    const { repo, state, decision } = plan;
    let outcome: Outcome;
    if (!good || decision.action === "blocked") outcome = { result: "skipped" };
    else if (operation === "preview") outcome = { result: "planned" };
    else if (decision.action === "stay") outcome = { result: "unchanged" };
    else outcome = await executeSwitch(repo, decision);
    if (outcome.result === "failed") good = false;
    if (!opts.json) reportSwitch(plan, outcome, branch);
    items.push({ client: repo.client, repo: repo.name, path: repo.path, from: state.branch, ...decision, ...outcome });
  }
  if (opts.json) printResult("switch", good, items, opts.dryRun);
  else if (!good && operation === "execute")
    warn("Switch failed. Earlier changes were kept. Remaining repos were skipped.");
  return good;
}

async function syncRepo(repo: Repo) {
  if (!(await isRoot(repo))) return { ok: false, message: "missing or not a Git worktree root" };
  const f = await git(repo, ["fetch", "--prune", "--quiet", "origin"], 60_000);
  if (f.code !== 0) return { ok: false, message: `fetch failed: ${reason(f)}` };
  const s = await repoState(repo);
  if (!s.exists) return { ok: false, message: "cannot read Git status" };
  const branch = s.branch;
  if (s.detached) return { ok: true, branch, message: "detached HEAD, left alone" };
  if (!s.upstream) return { ok: true, branch, message: "no upstream branch" };
  const ahead = s.ahead ?? 0;
  const behind = s.behind ?? 0;
  if (s.behind === undefined) return { ok: false, branch, message: "upstream missing, left alone" };
  if (!behind) return { ok: true, branch, message: ahead ? `up to date, ${ahead} to push` : "up to date" };
  if (ahead) return { ok: false, branch, message: `diverged (${ahead} ahead, ${behind} behind), left alone` };
  if (s.changes) return { ok: false, branch, message: `${behind} behind but has uncommitted changes, left alone` };
  const m = await git(repo, ["merge", "--ff-only", "--quiet", "@{u}"]);
  if (m.code !== 0) return { ok: false, branch, message: reason(m) };
  return { ok: true, branch, message: `pulled ${behind} commit${behind === 1 ? "" : "s"}` };
}

export async function syncRepos(repos: Repo[], json: boolean): Promise<boolean> {
  const items = await Promise.all(
    repos.map(async (repo) => ({ client: repo.client, repo: repo.name, ...(await syncRepo(repo)) })),
  );
  const good = items.every((item) => item.ok);
  if (json) printResult("sync", good, items);
  else
    for (const item of items) {
      const branch = item.branch ? dim(`${item.branch}: `) : "";
      (item.ok ? ok : warn)(`${item.client} ${bold(item.repo.padEnd(10))} ${branch}${item.message}`);
    }
  return good;
}
