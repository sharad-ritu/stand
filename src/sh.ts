import { execFile, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

export type Result = { code: number; stdout: string; stderr: string };

/** Runs a command and collects its output. Never throws: a missing command returns code 127. */
export function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<Result> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        timeout: opts.timeoutMs ?? 0,
        maxBuffer: 32 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        let code = 0;
        if (err) {
          const c = err.code;
          code = typeof c === "number" ? c : c === "ENOENT" ? 127 : 1;
          if (c === "ENOENT") stderr = `${cmd}: command or working directory not found`;
          else if (err.killed && opts.timeoutMs) stderr = `${cmd} timed out after ${opts.timeoutMs}ms`;
          else if (!stderr && err.signal) stderr = `${cmd} exited on signal ${err.signal}`;
        }
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

/** Runs a command attached to this terminal and resolves with its exit code. */
export function attach(
  cmd: string,
  args: string[],
  cwd?: string,
  stdout: "inherit" | number = "inherit",
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: ["inherit", stdout, "inherit"] });
    child.on("error", () => resolve(127));
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 130 : 1)));
  });
}

/** Finds an executable on PATH, skipping shell functions such as the one mise installs. */
export function which(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, name);
    try {
      accessSync(full, constants.X_OK);
      return full;
    } catch {}
  }
  return undefined;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
