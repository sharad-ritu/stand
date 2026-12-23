import { basename, dirname, join } from "node:path";
import { lstatSync, realpathSync } from "node:fs";
import type { Repo } from "./config.ts";
import { attach, type Result, which } from "./sh.ts";
import { fail, ok, tilde } from "./ui.ts";

const LOCKFILES = new Map([
  ["package-lock.json", "npm install"],
  ["pnpm-lock.yaml", "pnpm install"],
  ["yarn.lock", "yarn install"],
  ["pubspec.lock", "flutter pub get"],
]);

export type Install = { cwd: string; command: string; code?: number };
export type InstallPlan = { tasks: Install[]; error?: string };

export function planInstalls(repo: Repo, files: Result): InstallPlan {
  if (files.code) return { tasks: [], error: files.stderr.trim() || "Could not list lockfiles" };
  const tasks: Install[] = [];
  const root = realpathSync(repo.path);
  for (const file of files.stdout.split("\0")) {
    const command = LOCKFILES.get(basename(file));
    if (!command) continue;
    const path = join(repo.path, file);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    if (realpathSync(path) !== join(root, file))
      return { tasks: [], error: `Refusing to install through a symlink: ${file}` };
    tasks.push({ cwd: dirname(path), command });
  }
  return { tasks };
}

export async function runInstalls(plan: InstallPlan, json: boolean): Promise<boolean> {
  let good = !plan.error;
  // Stand itself runs on Node 26. mise exec restores the versions the repo pins, as it does for services.
  const mise = which("mise");
  for (const task of plan.tasks) {
    const [cmd, ...args] = [...(mise ? [mise, "exec", "--"] : []), ...task.command.split(" ")];
    const label = `${task.command} in ${tilde(task.cwd)}`;
    if (!json) console.log(label);
    task.code = await attach(cmd, args, task.cwd, json ? 2 : "inherit");
    if (task.code) {
      good = false;
      if (!json) fail(`${label} failed (exit ${task.code})`);
      if (task.code === 130) break;
    } else if (!json) ok(label);
  }
  return good;
}
