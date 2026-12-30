import { defined, lookup } from "./lookup.ts";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parse } from "yaml";
import type { z } from "zod";
import { compile, destinations, type Node } from "./graph.ts";
import { inputName } from "./artifacts.ts";
import { name } from "./types.ts";
import { presets, resolver } from "./permissions.ts";
import { drivers } from "./worktrees.ts";
import {
  resolveRoles,
  type Assignment,
  roleDefaults,
  type Native,
} from "./roles.ts";

function configHome() {
  return process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
}

export const globalSettings = roleDefaults.extend({
  permission_presets: presets.optional(),
  worktree_drivers: drivers.optional(),
});

export function loadSettings(config = configHome()) {
  const path = join(config, "opencode/choralym.yaml");
  try {
    return globalSettings.parse(
      parse(readFileSync(path, "utf8"), { maxAliasCount: 0 }),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw Error(`${path}: ${String(error)}`, { cause: error });
  }
}

export function workflows(
  directory: string,
  project: string,
  config = configHome(),
) {
  const found = new Map<string, string>();
  function collect(scope: "local" | "global", dir: string) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const id = `${scope}:${entry.name}`;
      if (found.has(id) || !name.safeParse(entry.name).success) continue;
      const path = join(dir, entry.name);
      if (
        (entry.isDirectory() || entry.isSymbolicLink()) &&
        statSync(join(path, "workflow.yaml"), {
          throwIfNoEntry: false,
        })?.isFile()
      )
        found.set(id, path);
    }
  }

  let current = resolve(directory);
  const boundary = resolve(project);
  while (true) {
    collect("local", join(current, ".opencode/choralym/workflows"));
    if (
      current === boundary ||
      relative(boundary, current).split("/")[0] === ".."
    )
      break;
    current = dirname(current);
  }
  collect("global", join(config, "opencode/choralym/workflows"));
  return found;
}

export function loadWorkflow(
  catalog: ReadonlyMap<string, string>,
  requested: string,
  defaults: z.infer<typeof globalSettings> = {},
  native: readonly Native[] = [],
) {
  const id = requested.includes(":")
    ? requested
    : catalog.has(`local:${requested}`)
      ? `local:${requested}`
      : `global:${requested}`;
  const path = catalog.get(id);
  if (!path) throw new Error(`Unknown workflow: ${requested}`);
  const dir = realpathSync(path);
  const read = (path: string) => readFileSync(join(dir, path), "utf8");
  const { permission_presets, ...doc } = compile(
    read("workflow.yaml"),
    join(dir, "workflow.yaml"),
  );
  const resolvePolicy = resolver(
    defaults.permission_presets,
    permission_presets,
  );
  const { agents, scope, consultants } = resolveRoles(
    dir,
    Object.values(doc.nodes).flatMap<Assignment>((node) =>
      "agent" in node
        ? [node]
        : "human" in node && node.human.discuss
          ? [{ agent: node.human.discuss, consult: [] }]
          : [],
    ),
    doc.agents,
    defaults,
    native,
    resolvePolicy,
  );
  function prepare(key: string, node: Node) {
    const sources =
      "agent" in node
        ? [read(node.prompt)]
        : "run" in node
          ? [...node.run, node.stdin ?? ""]
          : [node.human.message];
    const available = node.inputs.map(inputName);
    const outputs = "workspace" in node ? destinations(node) : [];
    for (const source of sources)
      for (const [, ref = ""] of source.matchAll(/\$\{([\w.-]+)\}/g)) {
        if (
          ["node.name", "node.visit", "sender.name", "workflow_dir"].includes(
            ref,
          ) ||
          (ref === "artifacts_dir" && "workspace" in node)
        )
          continue;
        const [k = ""] = ref.split(".");
        const d = doc.artifacts[k];
        if (d?.type === "worktree") {
          if (
            available.includes(k) &&
            ref.split(".").length === 2 &&
            name.safeParse(ref.split(".")[1]).success
          )
            continue;
        } else if (d) {
          if (
            ref === `${k}.path` &&
            d.storage !== "inline" &&
            (available.includes(k) || outputs.includes(k))
          )
            continue;
          if (
            available.includes(k) &&
            ((ref === k && d.storage === "inline") ||
              (ref === `${k}.content` &&
                !["file", "directory"].includes(d.type)))
          )
            continue;
        }
        throw Error(`${key}: unknown or incompatible reference: ${ref}`);
      }
    if (!("agent" in node)) return node;
    const { permissions, ...task } = node;
    const role = lookup(agents, node.agent);
    return {
      ...task,
      consult: consultants(node),
      prompt: defined(sources[0], "prompt"),
      policy: permissions?.preset
        ? [
            ...(scope.locals[node.agent]?.permissions ?? []),
            ...resolvePolicy(permissions),
          ]
        : resolvePolicy(permissions, role.policy),
    };
  }
  const nodes = Object.fromEntries(
    Object.entries(doc.nodes).map(
      ([key, node]) => [key, prepare(key, node)] as const,
    ),
  );
  return { ...doc, agents, scope, nodes, name: id, directory: dir };
}

export type Workflow = ReturnType<typeof loadWorkflow>;

export type Action = Extract<
  Workflow["nodes"][string],
  { agent: string } | { run: unknown }
>;
