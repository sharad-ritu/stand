// What stand started, kept under $XDG_STATE_HOME/stand/owned so `down` can tell its own
// services apart from ones started by hand, even after the config or the branch changed.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const stateDir = () => join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "stand");
const ownedDir = (kind: "compose" | "units") => join(stateDir(), "owned", kind);

/** A container stand brought up. Ownership ends when that exact container stops. */
export type OwnedContainer = { id: string; project: string; service: string; startedAt: string };

/** Compose containers stand started for one repo. Each keeps its own project, which can change with the branch. */
export type ComposeRecord = { client: string; repo: string; file: string; dir: string; containers: OwnedContainer[] };

/** A systemd unit stand started. The invocation id tells it apart from a later unit with the same name. */
export type UnitRecord = {
  unit: string;
  client: string;
  repo: string;
  service: string;
  invocation?: string;
  startedAt: string;
};

/** Problems reading records, reported instead of silently dropping ownership. */
export const recordProblems: string[] = [];

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const name = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9][a-z0-9_-]*$/i.test(value);

function isUnit(value: unknown): value is UnitRecord {
  return (
    object(value) &&
    name(value.client) &&
    name(value.repo) &&
    name(value.service) &&
    value.unit === `stand-${value.client}-${value.repo}-${value.service}` &&
    typeof value.startedAt === "string" &&
    (value.invocation === undefined || typeof value.invocation === "string")
  );
}

function isCompose(value: unknown): value is ComposeRecord {
  return (
    object(value) &&
    name(value.client) &&
    name(value.repo) &&
    typeof value.file === "string" &&
    typeof value.dir === "string" &&
    Array.isArray(value.containers) &&
    value.containers.every(
      (c: unknown) =>
        object(c) &&
        typeof c.id === "string" &&
        /^(?:[a-f0-9]{12}|[a-f0-9]{64})$/.test(c.id) &&
        typeof c.project === "string" &&
        typeof c.service === "string" &&
        typeof c.startedAt === "string",
    )
  );
}

function readJson<T>(file: string, valid: (value: unknown) => value is T): T | undefined {
  try {
    const record: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!valid(record)) throw new Error("invalid ownership data");
    return record;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    recordProblems.push(`unreadable ownership record ${file}: ${error instanceof Error ? error.message : error}`);
    return undefined;
  }
}

export function writeJson(file: string, value: unknown) {
  mkdirSync(join(file, ".."), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

function readAll<T>(kind: "compose" | "units", valid: (value: unknown) => value is T): T[] {
  const dir = ownedDir(kind);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .flatMap((f) => readJson(join(dir, f), valid) ?? []);
}

// Client and repo names can't contain dots, so client.repo is unambiguous.
const composeFile = (client: string, repo: string) => join(ownedDir("compose"), `${client}.${repo}.json`);

export const composeRecords = () => readAll("compose", isCompose);
export const composeRecord = (client: string, repo: string) => readJson(composeFile(client, repo), isCompose);

/** Adds containers to a repo's record. Reads and writes in one synchronous step. */
export function addContainers(base: Omit<ComposeRecord, "containers">, added: OwnedContainer[]) {
  if (!added.length) return;
  const prev = composeRecord(base.client, base.repo);
  const keep = (prev?.containers ?? []).filter((c) => !added.some((a) => sameId(a.id, c.id)));
  writeJson(composeFile(base.client, base.repo), { ...base, containers: [...keep, ...added] });
}

/** Keeps only the containers `stillOwned` accepts; removes the record when none are left. */
export function pruneContainers(client: string, repo: string, stillOwned: (c: OwnedContainer) => boolean) {
  const file = composeFile(client, repo);
  const prev = readJson(file, isCompose);
  if (!prev) return;
  const containers = prev.containers.filter(stillOwned);
  if (!containers.length) rmSync(file, { force: true });
  else if (containers.length !== prev.containers.length) writeJson(file, { ...prev, containers });
}

/** Docker prints short or full ids depending on the command. */
export const sameId = (a: string, b: string) => !!a && !!b && (a.startsWith(b) || b.startsWith(a));

const unitFile = (unit: string) => join(ownedDir("units"), `${unit}.json`);
export const unitRecords = () => readAll("units", isUnit);
export const recordUnit = (rec: UnitRecord) => writeJson(unitFile(rec.unit), rec);
export const forgetUnit = (unit: string) => rmSync(unitFile(unit), { force: true });
