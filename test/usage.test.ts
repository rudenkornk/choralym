import { test } from "node:test";
import assert from "node:assert/strict";
import {
  account,
  pricing,
  register,
  settle,
  usage,
  weighted,
} from "../src/usage.ts";

const base = { input: 2, output: 10, cache: { read: 0.1, write: 2.5 } };
const long = {
  ...base,
  input: 4,
  tier: { type: "context" as const, size: 1000 },
};
const catalog = [
  { providerID: "openai", id: "sample-fast", cost: [] },
  { providerID: "openrouter", id: "openai/sample", cost: [long, base] },
];
const tokens = {
  input: 800,
  cache: { read: 100, write: 100 },
  output: 10,
  reasoning: 5,
};

void test("use local base rates, fast estimates and the context tier of each individual step", () => {
  const prices = pricing(catalog, "openai", "sample-fast");
  assert.equal(weighted(tokens, prices), 4020);
  assert.equal(weighted({ ...tokens, input: 801 }, prices), 7228);
  const exact = pricing(
    [...catalog, { providerID: "openai", id: "sample-fast", cost: [base] }],
    "openai",
    "sample-fast",
  );
  assert.equal(weighted(tokens, exact), 2010);
  const unknown = pricing([], "openai", "other");
  assert.ok(unknown.fallback);
  assert.equal(weighted(tokens, unknown), 980);
});

void test("charge only new session usage once, with the preceding request's model even after recovery", () => {
  const data = usage();
  data.cursors.s = {
    tokens,
    model: register(data, catalog, "openai", "sample-fast"),
  };
  const saved = structuredClone(data);
  const row = account(saved, "workflow");
  const totals = { ...tokens, input: 1600 };
  settle(saved, "s", totals, [row.used], row);
  settle(saved, "s", totals, [row.used], row);
  saved.cursors.s!.model = register(saved, catalog, "openai", "sample");
  settle(saved, "s", { ...totals, reasoning: 7 }, [row.used], row);
  assert.equal(row.used.tokens, 3220);
  assert.equal(row.direct, 3220);
  assert.equal(saved.models["openai/sample-fast"]!.raw.input, 800);
  assert.equal(saved.models["openai/sample"]!.raw.reasoning, 2);
});
