import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { commands } from "./fixture.ts";

test("interactive mode requires a terminal", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "stand-picker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { configFile, stand } = commands(dir);
  writeFileSync(configFile, `clients: { demo: { root: ${dir}, repos: { web: { base: main } } } }`);
  const result = stand(["up", "demo", "-i"]);
  assert.equal(result.code, 2);
  assert.match(result.out, /needs a terminal/);
  assert.equal(stand(["down", "demo", "-i"]).code, 2);
});

test("terminal picker previews, cancels and saves explicit selections", { timeout: 20000 }, async (t) => {
  if (spawnSync("script", ["--version"]).status !== 0) return t.skip("requires util-linux script");
  const dir = mkdtempSync(join(tmpdir(), "stand-picker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "stand.yaml");
  // Missing repo directories block execution even when the picker confirms.
  const config = `# keep this comment
clients:
  demo:
    root: ${dir}
    repos:
      api:
        base: main
        services:
          server: { run: echo server }
      web:
        base: main
        services:
          school: { run: echo school }
          chalk: { run: echo chalk }
    presets:
      school: { web: [school] }
`;
  writeFileSync(file, config);
  async function interact(args: string, keys: string) {
    const child = spawn("script", ["-qec", `node src/cli.ts up demo -i ${args}`, "/dev/null"], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, STAND_CONFIG: file, NO_COLOR: "1", XDG_STATE_HOME: dir },
      timeout: 6000,
    });
    let output = "";
    let sent = false;
    child.stdout.on("data", (data) => {
      output += data;
      if (!sent && output.includes("Esc cancel")) {
        sent = true;
        child.stdin.write(keys);
      }
    });
    const [code] = await once(child, "close");
    assert.ok(sent, output);
    return { code, output, result: output.split("\x1b[?1049l").at(-1)! };
  }
  const preview = await interact("--dry-run", "\r\x1b[A s\r");
  assert.match(preview.output, /Select at least one/);
  assert.match(preview.result, /web:chalk/);
  assert.doesNotMatch(preview.result, /api:server|web:school/);
  assert.equal((await interact("school", "\x03")).code, 130);
  // Neither a dry run nor a cancelled picker counts as the last selection.
  assert.match((await interact("", "\x03")).output, /0 selected/);
  assert.equal(readFileSync(file, "utf8"), config);
  const save = await interact("school", " sschool\r2\r");
  assert.match(save.output, /Name already used/);
  assert.match(save.result, /Saved preset/);
  assert.match(readFileSync(file, "utf8"), /# keep this comment/);
  const presets = loadConfig(file).clients.get("demo")!.presets;
  assert.deepEqual(presets.get("school"), new Map([["web", ["school"]]]));
  assert.deepEqual(presets.get("school2"), new Map([["web", ["school"]], ["api", ["server"]]]));

  writeFileSync(file, config.replace("    presets:", `      backend:
        path: .
        base: main
        compose: compose.yaml
    presets:`));
  writeFileSync(join(dir, "compose.yaml"), "services: { redis: { image: redis } }");
  writeFileSync(join(dir, "docker"), `#!/bin/sh
echo '{"Service":"redis","State":"running"}'
`, { mode: 0o755 });
  writeFileSync(join(dir, "systemctl"), "#!/bin/sh\necho 'stand-demo-api-server.service loaded active running'\n", { mode: 0o755 });
  const running = await interact("", "\x1b[A q");
  assert.match(running.output, /2 selected/);
  assert.match(running.output, /Restored your last selection/);
  assert.match(running.output, /◉ server \(already running\)/);
  assert.match(running.output, /◉ redis \(already running\)/);
  assert.doesNotMatch(running.output, /school \(already running\)/);

  // A remembered service that is gone from this branch is left out, and an explicit pick wins over the memory.
  writeFileSync(file, config.replace("          chalk: { run: echo chalk }\n", "").replace("school: { run", "shop: { run").replace("[school]", "[shop]"));
  assert.match((await interact("", "\x03")).output, /1 selected/);
  assert.match((await interact("web:shop", "\x03")).output, /1 selected[^]*○ server[^]*◉ shop/);
});
