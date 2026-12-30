import { defined } from "./lookup.ts";
export type Tokens = {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
};

type Rate = {
  input: number;
  output: number;
  cache: Tokens["cache"];
  tier?: { type: "context"; size: number };
};
type Catalog = readonly {
  providerID: string;
  id: string;
  cost: readonly Rate[];
}[];
export function pricing(catalog: Catalog, provider: string, id: string) {
  const lookup = (p: string, key: string) =>
    catalog.find(
      (m) =>
        m.providerID === p &&
        m.id === key &&
        m.cost.some((r) => !r.tier && r.input > 0),
    )?.cost;
  const rates = (key: string) =>
    lookup(provider, key) ?? lookup("openrouter", `${provider}/${key}`);
  const exact = rates(id);
  const fast = !exact && id.endsWith("-fast");
  const prices = exact ?? (fast ? rates(id.slice(0, -5)) : undefined);
  return {
    multiplier: fast ? 2 : 1,
    fallback: !prices,
    rates: prices ?? [{ input: 1, output: 5, cache: { read: 0.05, write: 1 } }],
  };
}
type Pricing = ReturnType<typeof pricing>;

export function weighted(tokens: Tokens, prices: Pricing) {
  const size = tokens.input + tokens.cache.read + tokens.cache.write;
  let rate = defined(
    prices.rates.find((r) => !r.tier),
    "base rate",
  );
  for (const r of prices.rates)
    if (r.tier && size > r.tier.size && r.tier.size > (rate.tier?.size ?? 0))
      rate = r;
  return (
    prices.multiplier *
    (tokens.input * rate.input +
      (tokens.output + tokens.reasoning) * rate.output +
      tokens.cache.read * rate.cache.read +
      tokens.cache.write * rate.cache.write)
  );
}

export function counts() {
  return {
    tokens: 0,
    time: 0,
    visits: 0,
    consultations: 0,
    requests: 0,
    delegations: 0,
  };
}
export type Counts = ReturnType<typeof counts>;
export type Metric = Exclude<keyof Counts, "requests" | "delegations">;
export type Limits = Partial<Record<Metric, number | undefined>>;
export type Account = {
  used: Counts;
  limits: Limits;
  direct: number;
};
type ModelUsage = {
  prices: Pricing;
  raw: Tokens;
  tokens: number;
  requests: number;
};
export type Usage = {
  accounts: Record<string, Account>;
  models: Record<string, ModelUsage>;
  cursors: Record<
    string,
    { tokens: Tokens; model?: string; agent?: string | undefined }
  >;
};
export function usage(): Usage {
  return { accounts: {}, models: {}, cursors: {} };
}
export function account(data: Usage, key: string, limits: Limits = {}) {
  return (data.accounts[key] ??= {
    used: counts(),
    limits: { ...limits },
    direct: 0,
  });
}
export function charge(rows: Counts[], metric: keyof Counts, value = 1) {
  for (const row of rows) row[metric] += value;
}

export function register(
  data: Usage,
  catalog: Catalog,
  provider: string,
  id: string,
) {
  const key = `${provider}/${id}`;
  data.models[key] ??= {
    prices: pricing(catalog, provider, id),
    raw: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    tokens: 0,
    requests: 0,
  };
  return key;
}

// Session counters survive compaction. Settle only the delta since the preceding dispatch.
export function settle(
  data: Usage,
  id: string,
  now: Tokens,
  rows: Counts[],
  direct?: Account,
) {
  const cursor = data.cursors[id];
  if (!cursor) return;
  const { tokens: old, model } = cursor;
  cursor.tokens = now;
  if (!model) return;
  const delta = {
    input: now.input - old.input,
    output: now.output - old.output,
    reasoning: now.reasoning - old.reasoning,
    cache: {
      read: now.cache.read - old.cache.read,
      write: now.cache.write - old.cache.write,
    },
  };
  if (
    Math.min(
      delta.input,
      delta.output,
      delta.reasoning,
      delta.cache.read,
      delta.cache.write,
    ) < 0
  )
    throw Error(`Session usage decreased: ${id}`);
  const stats = data.models[model];
  if (!stats) throw Error(`Missing pricing for ${model}`);
  const amount = weighted(delta, stats.prices);
  const { raw } = stats;
  raw.input += delta.input;
  raw.output += delta.output;
  raw.reasoning += delta.reasoning;
  raw.cache.read += delta.cache.read;
  raw.cache.write += delta.cache.write;
  stats.tokens += amount;
  if (direct) direct.direct += amount;
  charge(rows, "tokens", amount);
}
