export type PlanOptions = { dryRun: boolean; json: boolean };

/** Only a complete, unblocked plan may change the selected repos or services. */
export function planMode(options: PlanOptions, items: { action: string }[]) {
  if (items.some((item) => item.action === "blocked")) return "blocked";
  return options.dryRun ? "preview" : "execute";
}

export function printResult(
  command: "update" | "install" | "switch" | "up" | "sync" | "doctor" | "list",
  ok: boolean,
  items: object[],
  dryRun?: boolean,
  extra?: object,
) {
  console.log(JSON.stringify({ command, dryRun, ok, ...extra, items }, null, 2));
}
