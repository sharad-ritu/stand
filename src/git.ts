import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { Client, Repo } from "./config.ts";
import { run } from "./sh.ts";
import { UserError, bold, dim, fail, green, ok, red, tilde, warn, yellow } from "./ui.ts";

const git = (repo: Repo, args: string[], timeoutMs?: number) => run("git", ["-C", repo.path, ...args], { timeoutMs });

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
  if (!existsSync(repo.path)) return { exists: false, changes: 0 };
  const r = await git(repo, ["status", "--porcelain=v2", "--branch"]);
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

const hasRef = async (repo: Repo, ref: string) =>
  (await git(repo, ["rev-parse", "--verify", "--quiet", ref])).code === 0;
const head = async (repo: Repo) => (await git(repo, ["rev-parse", "HEAD"])).stdout.trim();

const LOCKFILES: Record<string, string> = {
  "package-lock.json": "npm install",
  "pnpm-lock.yaml": "pnpm install",
  "yarn.lock": "yarn install",
  "pubspec.lock": "flutter pub get",
};

/** Lockfiles that differ between two commits, with the install command each needs. */
async function changedLockfiles(repo: Repo, from: string, to: string): Promise<string[]> {
  if (!from || !to || from === to) return [];
  const r = await git(repo, ["diff", "--name-only", from, to]);
  const cmds = new Set<string>();
  for (const f of r.stdout.split("\n")) if (LOCKFILES[basename(f)]) cmds.add(LOCKFILES[basename(f)]!);
  return [...cmds];
}

type Plan = {
  repo: Repo;
  state: RepoState;
  target?: string;
  how?: "local" | "origin" | "base";
  blocker?: string;
};

/**
 * Switches the picked repos to `branch`. With no repos named, repos without the branch move to
 * their base branch. Nothing changes if any repo would lose uncommitted work.
 */
export async function switchRepos(
  client: Client,
  repos: Repo[],
  branch: string | undefined,
  opts: { explicit: boolean; stash: boolean; toBase: boolean },
): Promise<boolean> {
  const plans: Plan[] = await Promise.all(
    repos.map(async (repo): Promise<Plan> => {
      const state = await repoState(repo);
      if (!state.exists) return { repo, state, blocker: `${tilde(repo.path)} is missing or not a git repo` };
      const want = opts.toBase ? repo.base : branch!;
      // Refresh origin/<want> so a branch pushed from elsewhere is found; offline is fine.
      await git(repo, ["fetch", "--quiet", "--no-tags", "origin", want], 20_000);
      let target: string | undefined = want;
      let how: Plan["how"];
      if (await hasRef(repo, `refs/heads/${want}`)) how = "local";
      else if (await hasRef(repo, `refs/remotes/origin/${want}`)) how = "origin";
      else if (opts.explicit || opts.toBase) return { repo, state, blocker: `no branch "${want}" here or on origin` };
      else {
        target = repo.base;
        how = (await hasRef(repo, `refs/heads/${target}`)) ? "base" : undefined;
        if (!how) return { repo, state, blocker: `no "${want}", and base branch "${target}" is missing too` };
      }
      if (state.branch === target && !state.detached) return { repo, state, how };
      if (state.changes > 0 && !opts.stash)
        return {
          repo,
          state,
          target,
          how,
          blocker: `${state.changes} uncommitted change${state.changes === 1 ? "" : "s"} on ${state.branch}`,
        };
      return { repo, state, target, how };
    }),
  );

  const blocked = plans.filter((p) => p.blocker);
  if (blocked.length) {
    console.log(red(bold("Nothing switched.")) + " Fix these first:");
    for (const p of blocked) fail(`${bold(p.repo.name)}  ${p.blocker}`);
    if (blocked.some((p) => p.blocker?.includes("uncommitted")))
      console.log(dim("  Commit the changes, or rerun with --stash to stash them."));
    return false;
  }

  let allOk = true;
  for (const p of plans) {
    const name = bold(p.repo.name.padEnd(10));
    if (!p.target) {
      ok(`${name} already on ${p.state.branch}${p.how === "base" ? dim(" (base; no such branch here)") : ""}`);
      continue;
    }
    const before = await head(p.repo);
    let stashed = false;
    if (p.state.changes > 0) {
      const s = await git(p.repo, ["stash", "push", "--include-untracked", "-m", `stand: before switching to ${p.target}`]);
      if (s.code !== 0) {
        fail(`${name} could not stash: ${s.stderr.trim()}`);
        allOk = false;
        continue;
      }
      stashed = true;
    }
    const args = p.how === "origin" ? ["switch", "--track", `origin/${p.target}`] : ["switch", p.target];
    const r = await git(p.repo, args);
    if (r.code !== 0) {
      fail(`${name} ${r.stderr.trim()}`);
      allOk = false;
      continue;
    }
    const after = await head(p.repo);
    const notes: string[] = [];
    if (p.how === "origin") notes.push("new local branch from origin");
    if (p.how === "base") notes.push(`no "${branch}" here, so its base`);
    if (stashed) notes.push(yellow("changes stashed"));
    const st = await repoState(p.repo);
    if (st.behind) notes.push(yellow(`${st.behind} behind origin, run stand sync`));
    ok(`${name} ${dim(p.state.branch ?? "?")} → ${green(p.target)}${notes.length ? dim("  " + notes.join(", ")) : ""}`);
    for (const cmd of await changedLockfiles(p.repo, before, after))
      warn(`${" ".repeat(11)}dependencies changed, run ${bold(cmd)} in ${tilde(p.repo.path)}`);
  }
  return allOk;
}

/** Fetches every picked repo and fast-forwards the clean ones that are only behind. */
export async function syncRepos(repos: Repo[]): Promise<boolean> {
  const results = await Promise.all(
    repos.map(async (repo) => {
      if (!existsSync(repo.path)) return { repo, good: false, msg: red("missing") };
      const f = await git(repo, ["fetch", "--prune", "--quiet", "origin"], 60_000);
      if (f.code !== 0) return { repo, good: false, msg: red(`fetch failed: ${f.stderr.trim().split("\n")[0]}`) };
      const s = await repoState(repo);
      const on = dim(`${s.branch}: `);
      if (s.detached) return { repo, good: true, msg: on + "detached HEAD, left alone" };
      if (!s.upstream) return { repo, good: true, msg: on + "no upstream branch" };
      const ahead = s.ahead ?? 0;
      const behind = s.behind ?? 0;
      if (behind === 0) return { repo, good: true, msg: on + (ahead ? `up to date, ${ahead} to push` : "up to date") };
      if (ahead > 0)
        return { repo, good: false, msg: on + yellow(`diverged (${ahead} ahead, ${behind} behind), left alone`) };
      if (s.changes > 0)
        return { repo, good: false, msg: on + yellow(`${behind} behind but has uncommitted changes, left alone`) };
      const m = await git(repo, ["merge", "--ff-only", "--quiet", "@{u}"]);
      if (m.code !== 0) return { repo, good: false, msg: on + red(m.stderr.trim()) };
      return { repo, good: true, msg: on + green(`pulled ${behind} commit${behind === 1 ? "" : "s"}`) };
    }),
  );
  for (const r of results) (r.good ? ok : warn)(`${bold(r.repo.name.padEnd(10))} ${r.msg}`);
  return results.every((r) => r.good);
}

export function requireBranch(branch: string | undefined): string {
  if (!branch) throw new UserError("Which branch? e.g. stand switch eacademy feat/vouchers");
  return branch;
}
