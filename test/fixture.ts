import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";

const cli = join(import.meta.dirname, "..", "src", "cli.ts");

/** Keep Git hooks, the caller's index, signing settings and real Stand state out of fixtures. */
export function commands(dir: string) {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"));
  const configFile = join(dir, "stand.yaml");
  const env = {
    ...Object.fromEntries(inherited),
    PATH: `${dir}:${process.env.PATH}`,
    STAND_CONFIG: configFile,
    XDG_STATE_HOME: join(dir, "state"),
    NO_COLOR: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Example",
    GIT_AUTHOR_EMAIL: "t@example.org",
    GIT_COMMITTER_NAME: "Example",
    GIT_COMMITTER_EMAIL: "t@example.org",
  };
  function stand(args: string[], cwd = dir) {
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.ifError(r.error);
    return { code: r.status, stdout: r.stdout, out: r.stdout + r.stderr };
  }
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  return { configFile, git, stand };
}
