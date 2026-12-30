import { defined, lookup } from "./lookup.ts";
import { LineCounter, parseDocument } from "yaml";
import { z } from "zod";
import {
  artifact,
  artifactSpec,
  identifier,
  name,
  relativePath,
  type Artifact,
  type Schemas,
} from "./types.ts";
import {
  inputName,
  outputNames,
  captures,
  type Contract,
} from "./artifacts.ts";
import { permissions, presets } from "./permissions.ts";
import { agentName, settings } from "./roles.ts";
import { budget } from "./budget.ts";

const text = z.string().min(1);
const portName = identifier.or(z.literal("$message"));
const reads = z
  .array(z.string().refine((k) => portName.safeParse(inputName(k)).success))
  .default([]);
const outputs = z
  .array(
    identifier.or(
      z
        .templateLiteral(["$response:", z.string().min(1)])
        .refine(
          (k) => portName.safeParse(k.slice("$response:".length)).success,
        ),
    ),
  )
  .optional();
const mode = z.enum(["none", "read", "write"]);
const worktree = identifier.or(z.enum(["$root", "$continue"]));
const workspace = z
  .union([
    mode.transform((mode) => ({ mode, worktree: "$continue" })),
    worktree.transform((worktree) => ({ mode: "write" as const, worktree })),
    z.strictObject({
      mode: mode.default("write"),
      worktree: worktree.default("$continue"),
    }),
  ])
  .prefault("write");
const port = {
  budget: budget.optional(),
  inputs: reads,
  outputs,
  workspace,
};
const agent = {
  agent: agentName,
  consult: z.array(agentName).optional(),
  prompt: relativePath,
  permissions: permissions.optional(),
  retries: z.int().min(0).max(10).default(2),
};
const script = {
  run: z.tuple([text], z.string()),
  stdin: z.string().optional(),
  timeout_ms: z.int().min(1).max(2147483647).default(60000),
};
const target = name.or(z.enum(["$success", "$failure"]));
const destination = target.or(z.literal("$continue"));
const use = z.union([
  name.transform((use) => ({ use })),
  z.strictObject({ use: name, routes: z.record(name, destination).optional() }),
]);
const attributes = {
  label: text.optional(),
  through: z.array(use).optional(),
  outputs,
};
const human = { message: text, discuss: agentName.optional() };
const edge = z.strictObject({ ...attributes, to: target });
const partial = z.strictObject({ ...attributes, to: destination.optional() });
const short = target.transform((to) => ({ to }));
const routes = z.record(name, z.union([short, edge])).default({});
const result = z
  .record(
    name,
    z.union([destination.transform((to) => ({ to })), partial, z.null()]),
  )
  .refine((m) => Object.keys(m).length > 0);
const formInput = { input: z.literal("text").optional() };
const form = {
  human: z.strictObject(human),
  inputs: reads,
  outputs,
  budget: budget.optional(),
};
export const definition = z.strictObject({
  start: name,
  budget: budget
    .extend({ visits: z.int().positive().default(256) })
    .prefault({}),
  artifacts: z.record(identifier, artifactSpec).default({}),
  agents: settings.default({}),
  permission_presets: presets.optional(),
  processors: z
    .record(
      name,
      z.union([
        z.strictObject({ ...agent, ...port, routes: result }),
        z.strictObject({ ...script, ...port, routes: result }),
        z.strictObject({
          ...form,
          routes: z.record(
            name,
            z.union([
              destination.transform((to) => ({ to })),
              partial.extend(formInput),
              z.null(),
            ]),
          ),
        }),
      ]),
    )
    .default({}),
  nodes: z.record(
    name,
    z.union([
      z.strictObject({ ...agent, ...port, routes }),
      z.strictObject({ ...script, ...port, routes }),
      z.strictObject({
        ...form,
        routes: z
          .record(name, z.union([short, edge.extend(formInput)]))
          .default({}),
      }),
    ]),
  ),
});
type Doc = z.infer<typeof definition>;
type Source = Doc["nodes"][string];
export type Edge = Contract & {
  to: string;
  destination?: string;
  label?: string | undefined;
  input?: "text" | undefined;
  continuation?: boolean;
};
type Bound<T> = T extends { routes: unknown }
  ? Omit<T, "routes" | "workspace"> &
      (T extends { workspace: unknown }
        ? { workspace: z.infer<typeof mode>; worktree?: string }
        : unknown) & {
        routes: Record<string, Edge>;
        processor?: { name: string; index: number };
      }
  : T;
export type Node = Bound<Source>;
export type Task = Extract<Node, { workspace: string }>;
export function executionTree(n: Node, incoming: string) {
  return "worktree" in n && n.worktree && n.worktree !== "$continue"
    ? n.worktree
    : incoming;
}
export function outcome(to: string) {
  if (to === "$success") return "success" as const;
  if (to === "$failure") return "failure" as const;
  return undefined;
}
export function edges(n: Node): Edge[] {
  const declared = Object.values(n.routes);
  return declared.length ? declared : [{ to: "$success" }];
}
export function contract(n: Node, e: Edge) {
  return {
    outputs: [...(n.outputs ?? []), ...(e.outputs ?? [])],
  };
}
export function sends(n: Node, e: Edge) {
  return contract(n, e).outputs.includes("$response:$message");
}
export function destinations(n: Node) {
  return [...new Set(edges(n).flatMap((e) => outputNames(contract(n, e))))];
}

// Validate the message at each hop separately: artifact bindings survive a visit, messages do not.
function checkMessages(
  start: string,
  nodes: Record<string, Node>,
  fail: (id: string, message: string) => never,
) {
  const queue: [string, boolean][] = [[start, false]];
  const seen = new Set<string>();
  for (const [id, present] of queue) {
    const key = `${id}/${present}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const n = lookup(nodes, id);
    if (!present && n.inputs.includes("$message"))
      fail(id, "Required $message may be unavailable");
    if (
      present &&
      !n.processor &&
      !n.inputs.some((k) => inputName(k) === "$message")
    )
      fail(id, "Incoming message needs a $message or $message? input");
    for (const e of edges(n)) {
      const sent = sends(n, e) || (!!e.continuation && present);
      if (!outcome(e.to)) queue.push([e.to, sent]);
      else if (sent) fail(id, "Outgoing message needs a receiving node");
    }
  }
}

// At a join only names available on every incoming path are definitely initialized.
function analyze(
  start: string,
  nodes: Record<string, Node>,
  artifacts: Record<string, Artifact>,
  fail: (id: string, message: string) => never,
) {
  const tasks = Object.values(nodes);
  const produced = new Set(tasks.flatMap(destinations));
  const reads = new Set(tasks.flatMap((node) => node.inputs));
  const initial = new Set<string>();
  for (const [key, spec] of Object.entries(artifacts)) {
    if (spec.initial !== undefined) initial.add(key);
    if (spec.storage !== "workspace" || !spec.path || produced.has(key))
      continue;
    if (reads.has(key)) {
      spec.external = "required";
      initial.add(key);
    } else if (reads.has(`${key}?`)) spec.external = "optional";
  }
  // Keep paths with different inherited worktrees separate until they select the same checkout.
  const bindings = new Map<string, Set<string>>();
  const reachable = new Set<string>();
  let canFinish = false;
  const queue: [string, string, Set<string>][] = [[start, "$root", initial]];
  for (const [id, incoming, available] of queue) {
    const node = nodes[id];
    if (!node) fail(id, `Unknown node: ${id}`);
    reachable.add(id);
    const tree = executionTree(node, incoming);
    const key = `${id}/${tree}`;
    const previous = bindings.get(key);
    const current = previous
      ? new Set([...previous].filter((k) => available.has(k)))
      : available;
    if (previous?.size === current.size) continue;
    bindings.set(key, current);
    for (const key of node.inputs)
      if (key !== "$message" && !key.endsWith("?") && !current.has(key))
        fail(id, `Artifact "${key}" may be unavailable at ${id}`);
    for (const e of edges(node)) {
      if (outcome(e.to)) {
        canFinish = true;
        continue;
      }
      if (!nodes[e.to]) fail(id, `Unknown node: ${e.to}`);
      const after = new Set([...current, ...outputNames(contract(node, e))]);
      if ("workspace" in node && node.workspace === "write" && tree !== "$root")
        after.add(tree);
      queue.push([e.to, tree, after]);
    }
  }
  for (const id of Object.keys(nodes))
    if (!reachable.has(id)) fail(id, `Unreachable node: ${id}`);
  if (!canFinish) fail(start, "No route can finish the workflow");
}

export function compile(source: string, file = "workflow.yaml") {
  const lineCounter = new LineCounter();
  const yaml = parseDocument(source, { lineCounter });
  const fail = (path: PropertyKey[], message: string): never => {
    let offset = 0;
    for (let i = path.length; i >= 0; i--) {
      const item = yaml.getIn(path.slice(0, i), true);
      if (
        item &&
        typeof item === "object" &&
        "range" in item &&
        Array.isArray(item.range) &&
        typeof item.range[0] === "number"
      ) {
        offset = item.range[0];
        break;
      }
    }
    const { line, col } = lineCounter.linePos(offset);
    throw Error(
      `${file}:${line}:${col} ${path.join(".")}: ${message}\n${source.split("\n")[line - 1]}\n${" ".repeat(col - 1)}^`,
    );
  };
  if (yaml.errors.length) throw Error(`${file}: ${yaml.errors.join("\n")}`);
  const parsed = definition.safeParse(yaml.toJS({ maxAliasCount: 0 }));
  if (!parsed.success) {
    let issue = defined(parsed.error.issues[0], "validation error");
    const path = [...issue.path];
    while (issue.code === "invalid_union" && issue.errors.length) {
      const alternatives = issue.errors.toSorted((a, b) => a.length - b.length);
      const nested = alternatives[0]?.[0];
      if (!nested) break;
      issue = nested;
      path.push(...issue.path);
    }
    if (issue.code === "unrecognized_keys" && issue.keys[0])
      path.push(issue.keys[0]);
    return fail(path, issue.message);
  }
  const { processors, nodes: raw, artifacts: specs, ...doc } = parsed.data;
  const artifacts: Record<string, Artifact> = {};
  const paths: string[] = [];
  for (const [k, s] of Object.entries(specs)) {
    try {
      const spec = artifact(k, s);
      artifacts[k] = spec;
      if (spec.storage === "managed" && spec.path) {
        const path = spec.path;
        if (
          paths.some(
            (p) =>
              p === path ||
              path.startsWith(p + "/") ||
              p.startsWith(path + "/"),
          )
        )
          throw Error(`Overlapping paths: ${path}`);
        paths.push(path);
      }
    } catch (e) {
      fail(["artifacts", k], String(e));
    }
  }
  const nodes: Record<string, Node> = {};
  function invalid(id: string, message: string): never {
    const parts = id.split(":");
    return fail(
      parts.length === 1 ? ["nodes", id] : ["processors", parts.at(-1) ?? id],
      message,
    );
  }
  type Application = {
    name: string;
    index: number;
    resume: string;
    overrides: Record<string, string>;
    stack: string[];
  };
  function bind(
    id: string,
    n: Source | Doc["processors"][string],
    application?: Application,
  ) {
    const bound: Record<string, Edge> = {};
    if (application)
      for (const key of Object.keys(application.overrides))
        if (!Object.hasOwn(n.routes, key))
          invalid(id, `Unknown route override: ${key}`);
    for (const [route, spec] of Object.entries(n.routes)) {
      const {
        to: declared,
        through,
        ...rest
      }: z.infer<typeof partial> & { input?: "text" | undefined } = spec ?? {};
      const target = application?.overrides[route] ?? declared;
      if (!target) invalid(id, `Unbound route: ${route}`);
      const continuation = target === "$continue";
      const destination = continuation
        ? defined(application, "processor context").resume
        : target;
      let to = destination;
      for (const [i, inst] of [...(through ?? []).entries()].reverse()) {
        const p = processors[inst.use],
          stack = application?.stack ?? [];
        if (!p) invalid(id, `Unknown processor: ${inst.use}`);
        if (stack.includes(inst.use))
          invalid(
            id,
            `Recursive processor expansion: ${[...stack, inst.use].join(" -> ")}`,
          );
        const key = `${id}:${route}:${i}:${inst.use}`;
        bind(key, p, {
          name: inst.use,
          index: i,
          resume: to,
          overrides: "routes" in inst ? (inst.routes ?? {}) : {},
          stack: [...stack, inst.use],
        });
        to = key;
      }
      bound[route] = { ...rest, to, destination: target, continuation };
    }
    if (application && !Object.values(bound).some((e) => e.continuation))
      invalid(id, "Processor needs a $continue route after overrides");
    const task =
      "workspace" in n
        ? { ...n, workspace: n.workspace.mode, worktree: n.workspace.worktree }
        : n;
    if (
      "worktree" in task &&
      !task.worktree.startsWith("$") &&
      artifacts[task.worktree]?.type !== "worktree"
    )
      fail(
        application
          ? ["processors", application.name, "workspace"]
          : ["nodes", id, "workspace"],
        `Unknown workspace worktree: ${task.worktree}`,
      );
    nodes[id] = {
      ...task,
      routes: bound,
      ...(application
        ? { processor: { name: application.name, index: application.index } }
        : {}),
    };
  }
  for (const [id, n] of Object.entries(raw)) bind(id, n);
  for (const [id, n] of Object.entries(nodes)) {
    const inputs = n.inputs.map(inputName);
    const keys = new Set(inputs);
    if (inputs.length !== keys.size) invalid(id, "Duplicate input");
    keys.delete("$message");
    for (const e of edges(n)) {
      const c = contract(n, e);
      const names = c.outputs.map((k) => k.replace(/^\$response:/, ""));
      if (new Set(names).size !== names.length) invalid(id, "Duplicate output");
      if (
        "human" in n &&
        c.outputs.some((k) => !e.input || !k.startsWith("$response:"))
      )
        invalid(id, "Human outputs require input: text and $response bindings");
      for (const key of outputNames(c)) {
        keys.add(key);
        if (artifacts[key]?.type === "worktree")
          invalid(
            id,
            "Worktrees are published automatically, not declared as outputs",
          );
        if (
          captures(c, key) &&
          ["file", "directory"].includes(artifacts[key]?.type ?? "")
        )
          invalid(id, "Cannot capture a binary response");
        if ("human" in n && artifacts[key]?.storage === "workspace")
          invalid(id, "Human responses require managed or inline artifacts");
      }
    }
    for (const k of keys) {
      const spec = artifacts[k];
      if (!spec) invalid(id, `Undeclared artifact: ${k}`);
      if (
        "workspace" in n &&
        spec.storage === "workspace" &&
        (n.workspace === "none" ||
          (n.workspace === "read" && destinations(n).includes(k)))
      )
        invalid(
          id,
          `Workspace access ${n.workspace} is incompatible with artifact ${k}`,
        );
    }
  }
  analyze(doc.start, nodes, artifacts, invalid);
  checkMessages(doc.start, nodes, invalid);
  return { ...doc, artifacts, nodes, schemas: {} as Schemas };
}
