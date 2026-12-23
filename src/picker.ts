import { randomUUID } from "node:crypto";
import { chmodSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emitKeypressEvents, type Key } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { parse, parseDocument } from "yaml";
import { type Client, type Config, type Pick, NAME, loadConfig, parsePicks, resolveServices } from "./config.ts";
import { stateDir, writeJson } from "./ownership.ts";
import { activeUnits, composeStates, unitName } from "./services.ts";
import { UserError, bold, cyan, dim, green, yellow } from "./ui.ts";

function savePreset(cfg: Config, client: Client, name: string, picks: Pick[], original: string) {
  const file = realpathSync(cfg.file);
  const path = ["clients", client.name, "presets", name];
  const value = Object.fromEntries(picks.map((p) => [p.repo.name, p.services!]));
  const doc = parseDocument(original, { merge: true });
  doc.setIn(path, value);
  const updated = doc.toString({ lineWidth: 0 });
  // Reject YAML alias or merge-key edits that would affect other settings.
  const expected = parse(original, { merge: true });
  const target = expected.clients[client.name];
  if (target.presets && Object.hasOwn(target.presets, name)) throw new UserError("Preset already exists.");
  target.presets = { ...target.presets, [name]: value };
  if (!isDeepStrictEqual(parse(updated, { merge: true }), expected))
    throw new UserError("Cannot save this preset without changing other settings.");
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, updated, { flag: "wx", mode: 0o600 });
  try {
    const saved = loadConfig(tmp).clients.get(client.name)?.presets.get(name);
    if (!saved || !isDeepStrictEqual(Object.fromEntries(saved), value))
      throw new UserError("Could not verify the saved preset.");
    if (readFileSync(file, "utf8") !== original)
      throw new UserError("Config changed while picking services. Please try again.");
    chmodSync(tmp, statSync(file).mode & 0o777);
    renameSync(tmp, file);
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
}

const lastFile = (client: Client) => join(stateDir(), "last", `${client.name}.json`);

/** The services confirmed last time as repo:service, or none when there is no readable record. */
function lastSelection(client: Client): string[] {
  try {
    const ids: unknown = JSON.parse(readFileSync(lastFile(client), "utf8"));
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export async function pickServices(cfg: Config, client: Client, tokens: string[], dryRun: boolean) {
  const { stdin: input, stderr: output } = process;
  if (!input.isTTY || !output.isTTY)
    throw new UserError("Interactive selection needs a terminal. Use repo:service selectors instead.");
  const original = readFileSync(cfg.file, "utf8");
  const selected = new Set<string>();
  if (tokens.length) {
    for (const { repo, services } of parsePicks(client, tokens))
      for (const name of services ?? repo.up) selected.add(`${repo.name}:${name}`);
  }
  const rows: { repo: string; name: string; id: string; ports: number[]; running: boolean }[] = [];
  let units: Set<string> | undefined;
  const unavailable: string[] = [];
  for (const repo of client.repos.values()) {
    try {
      resolveServices(repo);
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      unavailable.push(repo.name);
      continue;
    }
    const states = repo.composeFile ? await composeStates(repo) : undefined;
    for (const svc of repo.services.values()) {
      const ports = svc.kind === "compose" ? svc.ports : svc.port ? [svc.port] : [];
      const running = svc.kind === "compose"
        ? states instanceof Map && states.get(svc.name)?.State === "running"
        : (units ??= await activeUnits()).has(unitName(repo, svc.name));
      rows.push({ repo: repo.name, name: svc.name, id: `${repo.name}:${svc.name}`, ports, running });
    }
  }
  if (!rows.length) throw new UserError("No available services. Run stand list " + client.name);
  if (!tokens.length) {
    // Services can disappear with the branch, so only restore the ones on offer.
    const last = lastSelection(client);
    for (const { id } of rows) if (last.includes(id)) selected.add(id);
  }
  let cursor = 0;
  let name: string | undefined;
  let message = !tokens.length && selected.size ? "Restored your last selection." : "";
  function draw() {
    const width = Math.max(1, (output.columns || 80) - 1);
    const lines = [bold(`${client.name}   ${selected.size} selected`.slice(0, width))];
    const available = (output.rows || 24) - 5;
    const groups = new Set(rows.map((r) => r.repo)).size;
    const capacity = rows.length + groups <= available ? rows.length : Math.max(1, Math.floor(available / 2));
    const start = Math.max(0, Math.min(cursor - Math.floor(capacity / 2), rows.length - capacity));
    let group = "";
    for (const [i, row] of rows.slice(start, start + capacity).entries()) {
      if (row.repo !== group) {
        group = row.repo;
        lines.push(cyan(group.slice(0, width)));
      }
      const active = start + i === cursor;
      const checked = selected.has(row.id);
      const ports = row.ports.map((p) => " :" + p).join("");
      const status = row.running ? " (already running)" : "";
      const label = `${active ? "›" : " "} ${checked ? "◉" : "○"} ${row.name}${ports}${status}`.slice(0, width);
      lines.push(active ? bold(cyan(label)) : checked ? green(label) : label);
    }
    const hint = name !== undefined
      ? `Preset name: ${name}▏  Enter save & start   Esc back`
      : `↑↓ move   Space toggle   Enter ${dryRun ? "preview" : "start   S save & start"}   Esc cancel`;
    lines.push("", dim(hint.slice(0, width)));
    const note = unavailable.length ? `Unavailable: ${unavailable.join(", ")}. See stand list.` : "";
    lines.push(yellow((message || note).slice(0, width)));
    output.write("\x1b[H\x1b[2J" + lines.join("\n"));
  }
  const raw = input.isRaw;
  emitKeypressEvents(input);
  input.setRawMode(true);
  output.write("\x1b[?1049h\x1b[?25l");
  let onKey: (str: string, key: Key) => void;
  try {
    const confirmed = await new Promise<boolean>((done) => {
      const finish = (value: boolean) => {
        input.off("keypress", onKey);
        done(value);
      };
      onKey = (str, key) => {
        message = "";
        if (key.ctrl && key.name === "c") return finish(false);
        if (name !== undefined) {
          if (key.name === "escape") name = undefined;
          else if (key.name === "backspace") name = name.slice(0, -1);
          else if (key.name === "return" || key.name === "enter") {
            if (!NAME.test(name)) message = "Start with a letter or digit. Use letters, digits, _ or -.";
            else if (client.presets.has(name) || client.repos.has(name)) message = "Name already used. Choose another.";
            else return finish(true);
          } else if (/^[a-z0-9_-]$/i.test(str)) name += str;
        } else if (key.name === "escape" || str === "q") return finish(false);
        else if (key.name === "up" || str === "k") cursor = (cursor + rows.length - 1) % rows.length;
        else if (key.name === "down" || str === "j") cursor = (cursor + 1) % rows.length;
        else if (key.name === "space") {
          const id = rows[cursor].id;
          if (!selected.delete(id)) selected.add(id);
        } else if (key.name === "return" || key.name === "enter" || (!dryRun && key.name === "s")) {
          if (!selected.size) message = "Select at least one service with Space.";
          else if (key.name === "s") name = "";
          else return finish(true);
        }
        draw();
      };
      input.on("keypress", onKey);
      output.on("resize", draw);
      draw();
    });
    if (!confirmed) return;
  } finally {
    input.off("keypress", onKey!);
    output.off("resize", draw);
    input.setRawMode(raw);
    input.pause();
    output.write("\x1b[?25h\x1b[?1049l");
  }
  const picks = parsePicks(client, [...selected]);
  if (!dryRun) writeJson(lastFile(client), [...selected]);
  if (name) {
    savePreset(cfg, client, name, picks, original);
    output.write(`Saved preset. Run stand up ${client.name} ${name}\n`);
  }
  return picks;
}
