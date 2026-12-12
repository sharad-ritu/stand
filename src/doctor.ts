import { type Config, type Repo, resolveServices } from "./config.ts";
import { repoState, requireBranch } from "./git.ts";
import { dockerUnavailable } from "./services.ts";
import { printResult } from "./plan.ts";
import { run, which } from "./sh.ts";
import { UserError, fail, ok } from "./ui.ts";

/** Read-only checks for the selected repos and the backends they actually need. */
export async function doctor(cfg: Config, repos: Repo[], json: boolean): Promise<number> {
  const items: { check: string; ok: boolean; detail: string }[] = [];
  function check(name: string, good: boolean, detail: string) {
    items.push({ check: name, ok: good, detail });
    if (!json) (good ? ok : fail)(`${name}  ${detail}`);
  }
  check("config", true, cfg.file);
  const git = which("git");
  check("git", !!git, git ?? "Git is missing from PATH");
  let needsSystemd = false;
  for (const repo of repos) {
    const name = `${repo.client} ${repo.name}`;
    const state = await repoState(repo);
    check(
      name,
      state.exists,
      state.exists ? `${repo.path} (${state.branch})` : `${repo.path} is missing or not a Git worktree root`,
    );
    needsSystemd ||= [...repo.services.values()].some((svc) => svc.kind === "run");
    try {
      if (git) await requireBranch(repo.base);
      if (!repo.composeFile) continue;
      resolveServices(repo);
      for (const [preset, picks] of cfg.clients.get(repo.client)?.presets ?? []) {
        for (const svc of picks.get(repo.name) ?? [])
          if (!repo.services.has(svc)) throw new UserError(`preset ${preset} references unknown service ${svc}`);
      }
      const problem = await dockerUnavailable();
      if (problem) {
        check(`${name} docker`, false, problem);
        continue;
      }
      const result = await run("docker", ["compose", "-f", repo.composeFile, "config", "--quiet"], {
        cwd: repo.path,
        timeoutMs: 15_000,
      });
      check(
        `${name} compose`,
        result.code === 0,
        result.code ? result.stderr.trim() || "docker compose config failed" : repo.composeFile,
      );
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      check(`${name} config`, false, error.message);
    }
  }
  if (needsSystemd) {
    const mise = which("mise");
    check("mise", !!mise, mise ?? "missing from PATH, services will use the caller's PATH");
    const systemd = await run("systemctl", ["--user", "show", "--property=Version", "--value"], { timeoutMs: 5000 });
    const runner = which("systemd-run");
    check(
      "systemd --user",
      systemd.code === 0 && !!runner,
      systemd.code ? systemd.stderr.trim() || "cannot reach user manager" : (runner ?? "systemd-run is missing"),
    );
  }
  const good = items.every((item) => item.ok);
  if (json) printResult("doctor", good, items);
  return good ? 0 : 1;
}
