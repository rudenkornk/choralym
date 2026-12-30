import { defined, lookup } from "./lookup.ts";
import { z } from "zod";
import type { Account, Metric } from "./usage.ts";
import type { Run } from "./store.ts";

const positive = z.int().positive();
const units = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/;
export const duration = z
  .string()
  .regex(units)
  .transform((text) => {
    const [, h = "0", m = "0", s = "0"] = units.exec(text) ?? [];
    return ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000;
  })
  .pipe(positive);
export const budget = z.strictObject({
  tokens: positive.optional(),
  time: duration.optional(),
  visits: positive.optional(),
  consultations: positive.optional(),
});
export type Block = { scope: string; metric: Metric };
export function extend(run: Run, amount: number | null) {
  const block = run.block;
  if (!block) throw Error("No exhausted budget");
  const { scope, metric } = block;
  const limits = lookup(defined(run.usage, "usage").accounts, scope).limits;
  if (amount === null) Reflect.deleteProperty(limits, metric);
  else
    limits[metric] = positive.parse(
      defined(limits[metric], metric) + positive.parse(amount),
    );
  delete run.block;
}

export function exhausted(
  accounts: Record<string, Account>,
  scopes: string[],
  metrics: Metric[],
): Block | undefined {
  for (const scope of scopes) {
    const { used, limits } = lookup(accounts, scope);
    for (const metric of metrics) {
      const limit = limits[metric];
      if (limit !== undefined && used[metric] >= limit)
        return { scope, metric };
    }
  }
  return undefined;
}

export function gate(run: Run, signal: AbortSignal, save: () => void) {
  let pending: PromiseWithResolvers<void> | undefined;
  function release() {
    pending?.resolve();
    pending = undefined;
  }
  signal.addEventListener("abort", release, { once: true });
  return {
    release,
    wait(block: Block) {
      signal.throwIfAborted();
      if (!pending) {
        pending = Promise.withResolvers();
        run.block = block;
        save();
      }
      return pending.promise;
    },
  };
}
