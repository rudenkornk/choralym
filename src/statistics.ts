import type { Snapshot } from "./navigation.ts";
import type { Counts, Metric, Limits } from "./usage.ts";

export function quantity(metric: Metric, value: number) {
  if (metric !== "time") return String(Math.round(value));
  const s = Math.floor(value / 1000);
  if (!s) return `${value}ms`;
  return [
    `${Math.floor(s / 3600)}h`,
    `${Math.floor(s / 60) % 60}m`,
    `${s % 60}s`,
  ]
    .filter((x) => x !== "0h" && x !== "0m" && x !== "0s")
    .join("");
}
const metrics = ["tokens", "time", "visits", "consultations"] as const;
function values(used: Counts, limits: Limits = {}) {
  return metrics.map((metric) => {
    const cap = limits[metric];
    return (
      quantity(metric, used[metric]) + (cap ? `/${quantity(metric, cap)}` : "")
    );
  });
}
export function summary(used: Counts, limits?: Limits) {
  const [tokens, time, visits, consultations] = values(used, limits);
  return `${tokens} weighted tokens · ${time}\n${visits} visits · ${consultations} consultations\n${used.requests} requests · ${used.delegations} delegations`;
}
function table(rows: string[][]) {
  const widths = (rows[0] ?? []).map((_, i) =>
    Math.max(...rows.map((row) => row[i]?.length ?? 0)),
  );
  return rows
    .map((row) =>
      row
        .map((v, i) =>
          i ? v.padStart(widths[i] ?? 0) : v.padEnd(widths[i] ?? 0),
        )
        .join("  "),
    )
    .join("\n");
}
export function statistics(run: Snapshot) {
  const accounts = Object.entries(run.accounts);
  const total = run.accounts.workflow;
  if (!total) return "";
  const models = Object.entries(run.models);
  const agents = accounts.filter(([name]) => name.startsWith("agent:"));
  return [
    "Budget · used/limit · weighted tokens",
    table([
      ["Scope", "Tokens", "Time", "Visits", "Consults"],
      ...accounts.map(([name, a]) => [name, ...values(a.used, a.limits)]),
    ]),
    `${total.used.requests} model requests · ${total.used.delegations} delegations`,
    ...(agents.length
      ? [
          table([
            ["Agent", "Direct tokens", "Requests", "Delegations"],
            ...agents.map(([key, { used, direct }]) => [
              key.slice(6),
              quantity("tokens", direct),
              String(used.requests),
              String(used.delegations),
            ]),
          ]),
        ]
      : []),
    ...(models.length
      ? [
          "Model usage · raw tokens",
          table([
            ["Model", "In", "Read", "Write", "Out", "Reason"],
            ...models.map(([key, { raw, prices }]) => [
              (key.split("/").at(-1) ?? key) + (prices.fallback ? "*" : ""),
              ...[
                raw.input,
                raw.cache.read,
                raw.cache.write,
                raw.output,
                raw.reasoning,
              ].map(String),
            ]),
          ]),
          ...(models.some(([, m]) => m.prices.fallback)
            ? ["* Estimated with default weights."]
            : []),
        ]
      : []),
  ].join("\n");
}
