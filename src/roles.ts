import { provider } from "./provider.ts";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import type { resolver } from "./permissions.ts";
import { permissions, rules, type Policy } from "./permissions.ts";
import { budget } from "./budget.ts";

export const agentName = z
  .string()
  .min(1)
  .refine((id) => !(id in Object.prototype) && !isPrivate(id));
export const settings = z.record(
  agentName,
  z.strictObject({
    model_profile: z.string().min(1).optional(),
    budget: budget.optional(),
    global_instructions: z.boolean().optional(),
    local_instructions: z.boolean().optional(),
    persistent: z.boolean().optional(),
    interactive: z.boolean().optional(),
    tab: z.boolean().optional(),
    consult: z.array(agentName).optional(),
    permissions: permissions.optional(),
  }),
);

const selector = z
  .string()
  .regex(/^[^/\s]+\/[^\s#]+(?:#[^\s#]+)?$/)
  .transform((value) => {
    const [model = "", variant] = value.split("#");
    const slash = model.indexOf("/");
    return {
      providerID: model.slice(0, slash),
      id: model.slice(slash + 1),
      ...(variant && { variant }),
    };
  });
const model = z.union([
  selector,
  z
    .strictObject({
      providerID: z.string().min(1),
      model: z.string().min(1),
      variant: z.string().optional(),
    })
    .transform(({ providerID, model, variant }) => ({
      providerID,
      id: model,
      ...(variant && { variant }),
    })),
]);
export type Model = { providerID: string; id: string; variant?: string };

const frontmatter = z.strictObject({
  name: agentName.optional(),
  description: z.string().optional(),
  model: model.optional(),
  mode: z.enum(["primary", "subagent", "all"]).default("primary"),
  color: z
    .string()
    .regex(/^#[\da-fA-F]{6}$/)
    .optional(),
  hidden: z.boolean().optional(),
  disabled: z.boolean().optional(),
  steps: z.int().positive().optional(),
  permissions: rules.default([]),
  request: z
    .strictObject({
      headers: z.record(z.string(), z.string()).default({}),
      body: z.record(z.string(), z.json()).default({}),
    })
    .optional(),
});

function markdown(path: string, id: string) {
  const text = readFileSync(path, "utf8")
    .replace(/^\uFEFF/, "")
    .replaceAll("\r\n", "\n");
  const header = /^---[ \t]*\n([\s\S]*?)^---[ \t]*(?:\n|$)/m.exec(text);
  if (/^---[ \t]*\n/.test(text) && !header)
    throw new Error(`Unclosed frontmatter: ${path}`);
  const block = header?.index === 0 ? header : undefined;
  const { name = agentName.parse(id), ...agent } = frontmatter.parse(
    block ? (parse(block[1] ?? "", { maxAliasCount: 0 }) ?? {}) : {},
  );
  return { name, ...agent, system: text.slice(block?.[0].length ?? 0).trim() };
}

function definitions(dir: string) {
  const agents: Record<string, ReturnType<typeof markdown>> = {};
  if (!statSync(dir, { throwIfNoEntry: false })) return agents;
  for (const path of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (!path.endsWith(".md") || !statSync(join(dir, path)).isFile()) continue;
    const agent = markdown(join(dir, path), path.slice(0, -3));
    if (agents[agent.name])
      throw new Error(`Duplicate workflow agent: ${agent.name}`);
    agents[agent.name] = agent;
  }
  return agents;
}

export type Native = {
  id: string;
  description?: string | undefined;
  color?: string | undefined;
  mode: "primary" | "subagent" | "all";
  model?: Model | undefined;
  hidden?: boolean;
};
export const roleDefaults = z.strictObject({
  model_profiles: z.record(z.string(), selector).optional(),
  agents: settings.optional(),
});
type Settings = z.infer<typeof settings>;
export type Assignment = { agent: string; consult?: string[] | undefined };
type Helper = {
  model?: Model | undefined;
  policy: Policy;
  globalInstructions?: boolean | undefined;
  localInstructions?: boolean | undefined;
};
export type Scope = {
  prefix: string;
  locals: ReturnType<typeof definitions>;
  helpers: Record<string, Helper>;
};

export function isPrivate(id: string) {
  return /^wf_[0-9a-f-]{36}_/.test(id);
}

export function agentID(scope: Scope | undefined, name: string) {
  return scope && Object.hasOwn(scope.locals, name)
    ? scope.prefix + name
    : name;
}

export function resolveRoles(
  directory: string,
  assignments: Assignment[],
  overrides: Settings,
  {
    model_profiles: profiles = {},
    agents: defaults = {},
  }: z.infer<typeof roleDefaults>,
  native: readonly Native[],
  policy: ReturnType<typeof resolver>,
) {
  const locals = definitions(join(directory, "agents"));
  const registry = new Map(
    native.filter((a) => !a.hidden && !isPrivate(a.id)).map((a) => [a.id, a]),
  );
  const scope: Scope = { prefix: `wf_${randomUUID()}_`, locals, helpers: {} };
  // Bundled agents shadow native agents, including their plugin settings.
  const configFor = (id: string) =>
    overrides[id] ??
    (Object.hasOwn(locals, id) ? undefined : defaults[id]) ??
    {};
  const consultants = ({ agent, consult }: Assignment) =>
    consult ?? configFor(agent).consult ?? [];
  const participants = new Set<string>();
  for (const assignment of assignments) {
    participants.add(assignment.agent);
    for (const name of consultants(assignment)) {
      if (name === assignment.agent)
        throw new Error(`${name} cannot consult itself`);
      participants.add(name);
    }
  }
  const agents: Record<
    string,
    {
      name: string;
      description?: string | undefined;
      color?: string | undefined;
      model: Model;
      policy: Policy;
      globalInstructions: boolean;
      localInstructions: boolean;
      persistent: boolean;
      budget?: z.infer<typeof budget> | undefined;
      interactive: boolean;
      tab: boolean;
    }
  > = {};
  const ids = new Set([
    ...participants,
    ...Object.keys(overrides),
    ...Object.keys(locals),
    ...registry.keys(),
  ]);
  for (const id of ids) {
    const local = Object.hasOwn(locals, id) ? locals[id] : undefined;
    const agent = local ?? registry.get(id);
    if (!agent || local?.disabled) {
      if (participants.has(id) || Object.hasOwn(overrides, id))
        throw new Error(`Unknown agent: ${id}`);
      continue;
    }
    const config = configFor(id);
    const profile = config.model_profile
      ? profiles[config.model_profile]
      : undefined;
    if (
      config.model_profile &&
      (!Object.hasOwn(profiles, config.model_profile) ||
        profile?.providerID !== provider)
    )
      throw new Error(
        `Unknown or unsupported model profile: ${config.model_profile}`,
      );
    const rules = [
      ...(local?.permissions ?? []),
      ...policy(config.permissions),
    ];
    const selected = profile ?? agent.model;
    if (agent.mode !== "primary" && !agent.hidden) {
      scope.helpers[id] = {
        model: selected,
        policy: rules,
        globalInstructions: config.global_instructions,
        localInstructions: config.local_instructions,
      };
    }
    if (!participants.has(id)) continue;
    if (agent.mode === "subagent")
      throw new Error(`${id} can only run as a subagent`);
    if (selected?.providerID !== provider)
      throw new Error(`${id} requires an OpenAI model or profile`);
    agents[id] = {
      name: id,
      description: agent.description,
      color: agent.color,
      model: selected,
      policy: rules,
      globalInstructions: config.global_instructions ?? false,
      localInstructions: config.local_instructions ?? true,
      persistent: config.persistent ?? false,
      budget: config.budget,
      interactive: config.interactive ?? false,
      tab: config.tab ?? config.interactive ?? false,
    };
  }
  return { agents, scope, consultants };
}
