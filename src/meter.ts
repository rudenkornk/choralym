import { lookup } from "./lookup.ts";
import type { Run } from "./store.ts";
import {
  account,
  charge,
  counts,
  register,
  settle,
  usage,
  type Tokens,
  type Counts,
} from "./usage.ts";
import type { Model } from "./roles.ts";
import { exhausted, type gate } from "./budget.ts";

export function meter(
  run: Run,
  save: () => void,
  suspension: ReturnType<typeof gate>,
  signal: AbortSignal,
  now = () => Math.floor(performance.now()),
) {
  const data = (run.usage ??= usage());
  const node = lookup(run.workflow.nodes, run.current);
  const owner = "agent" in node ? node.agent : undefined;
  const agent = (name: string) =>
    account(data, `agent:${name}`, lookup(run.workflow.agents, name).budget);
  const key = node.processor
    ? `processor:${node.processor.name}`
    : `node:${run.current}`;
  account(data, "workflow", run.workflow.budget);
  account(data, key, node.budget);
  const names = ["workflow", key];
  if (owner) {
    agent(owner);
    names.push(`agent:${owner}`);
  }
  const scopes = names.map((name) => lookup(data.accounts, name));
  function relevant(consultant?: string) {
    if (!consultant) return names;
    agent(consultant);
    return [...names, `agent:${consultant}`];
  }
  let visit: Counts = counts();
  function rows(consultant?: string) {
    const rows = scopes.map((s) => s.used);
    if (consultant) rows.push(agent(consultant).used);
    return [...rows, visit];
  }

  let last = now();
  const active = new Map<string, string | undefined>();
  const waiting = new Map<string, string>();
  let stopped = 0;
  function tick() {
    const end = now(),
      elapsed = end - last;
    last = end;
    const blocked = new Set(waiting.values());
    const working = [...active].filter(([id]) => !blocked.has(id));
    if (stopped || (active.size && !working.length)) return;
    charge(rows(), "time", elapsed);
    for (const name of new Set(working.map(([, name]) => name)))
      if (name) agent(name).used.time += elapsed;
  }
  async function allow(consultant?: string, consult = false) {
    const keys = relevant(consultant);
    for (;;) {
      signal.throwIfAborted();
      tick();
      const block =
        run.block ??
        exhausted(data.accounts, keys, ["time", "tokens"]) ??
        (consult && exhausted(data.accounts, names, ["consultations"]));
      if (!block) {
        if (consult) {
          charge(rows(), "consultations");
          save();
        }
        return;
      }
      stopped++;
      try {
        await suspension.wait(block);
      } finally {
        tick();
        stopped--;
      }
    }
  }
  let tail = Promise.resolve();
  const notices = new Map<string, number>();
  type Read = (id: string) => Promise<Tokens>;
  function reconcile(read: Read) {
    tail = tail.then(async () => {
      for (const [id, cursor] of Object.entries(data.cursors)) {
        const tokens = await read(id);
        const name = cursor.agent ?? owner;
        settle(
          data,
          id,
          tokens,
          rows(cursor.agent),
          name && (cursor.agent || run.history?.at(-1)?.sessionID === id)
            ? agent(name)
            : undefined,
        );
      }
    });
    return tail;
  }
  return {
    enter(stats: Counts, retry: boolean) {
      visit = stats;
      const block = exhausted(
        data.accounts,
        names,
        retry ? ["time", "tokens"] : ["visits", "time", "tokens"],
      );
      if (block) {
        run.block = block;
        save();
        return false;
      }
      if (!retry) charge(rows(), "visits");
      return true;
    },
    tick,
    wait(id: string, request: string) {
      tick();
      waiting.set(request, id);
    },
    answered(request: string) {
      if (waiting.has(request)) {
        tick();
        waiting.delete(request);
      }
    },
    idle(id: string) {
      if (active.has(id)) {
        tick();
        active.delete(id);
      }
    },
    consult: (name: string) => allow(name, true),
    delegate() {
      charge(rows(), "delegations");
    },
    async notice(id: string, consultant: string | undefined, read: Read) {
      await reconcile(read);
      await allow(consultant);
      const keys = relevant(consultant);
      const parts: string[] = [];
      for (const metric of [
        "tokens",
        "time",
        "visits",
        "consultations",
      ] as const) {
        let left = Infinity,
          pressure = 0;
        for (const name of keys) {
          const { used, limits } = lookup(data.accounts, name);
          const cap = limits[metric];
          if (!cap || (consultant && metric === "consultations")) continue;
          pressure = Math.max(pressure, used[metric] / cap);
          left = Math.min(left, cap - used[metric]);
        }
        if (!Number.isFinite(left)) continue;
        const amount =
          metric === "time"
            ? `${Math.ceil(left / 1000)}s active time`
            : `${Math.floor(left)} ${metric === "tokens" ? "weighted tokens" : metric === "visits" ? "further visits" : metric}`;
        const threshold = pressure >= 0.9 ? 90 : pressure >= 0.75 ? 75 : 0;
        const warning =
          threshold && notices.get(`${id}:${metric}`) !== threshold;
        notices.set(`${id}:${metric}`, threshold);
        parts.push(
          warning ? `${amount} (at least ${threshold}% used)` : amount,
        );
      }
      return parts.length
        ? `Remaining workflow budget: ${parts.join(", ")}. Use resources proportionately. Do not weaken requirements or claim unfinished work is complete.`
        : "";
    },
    async request(
      id: string,
      model: Pick<Model, "providerID" | "id">,
      consultant: string | undefined,
      read: Read,
      catalog: () => Promise<Parameters<typeof register>[1]>,
    ) {
      await reconcile(read);
      const key = `${model.providerID}/${model.id}`;
      if (!data.models[key])
        register(data, await catalog(), model.providerID, model.id);
      const cursor = (data.cursors[id] ??= { tokens: await read(id) });
      await allow(consultant);
      signal.throwIfAborted();
      active.set(id, consultant);
      cursor.model = key;
      cursor.agent = consultant;
      charge(rows(consultant), "requests");
      lookup(data.models, key).requests++;
      save();
    },
    async finish(read: Read) {
      await reconcile(read);
      data.cursors = {};
      tick();
      save();
    },
  };
}
export type Meter = ReturnType<typeof meter>;
