import { lookup } from "./lookup.ts";
import { provider } from "./provider.ts";
import { agentID, isPrivate, type Scope } from "./roles.ts";
import type { Role } from "./sessions.ts";

export function publicName(scope: Scope, id: string) {
  const name = isPrivate(id) ? id.slice(scope.prefix.length) : id;
  if (!Object.hasOwn(scope.helpers, name) || agentID(scope, name) !== id)
    return;
  return name;
}

export function childRole(owner: Role, id: string): Role {
  const { scope } = owner;
  if (!scope) return { ...owner, interactive: false };
  const name = publicName(scope, id);
  if (!name) throw new Error(`Unknown workflow helper: ${id}`);
  const helper = lookup(scope.helpers, name);
  return {
    name,
    scope,
    model: helper.model ?? owner.model,
    policy: helper.policy,
    globalInstructions: helper.globalInstructions ?? owner.globalInstructions,
    localInstructions: helper.localInstructions ?? owner.localInstructions,
    interactive: false,
  };
}

export function delegate(
  scope: Scope,
  input: unknown,
  permits: (name: string) => boolean,
) {
  if (
    !input ||
    typeof input !== "object" ||
    !("agent" in input) ||
    typeof input.agent !== "string"
  )
    throw new Error("Missing workflow helper");
  const name = input.agent;
  if (!Object.hasOwn(scope.helpers, name) || !permits(name))
    throw new Error(`Workflow denied helper: ${name}`);
  const { model } = lookup(scope.helpers, name);
  if (model && model.providerID !== provider)
    throw new Error(`Workflow helper ${name} requires an OpenAI model`);
  const result: Record<string, unknown> = {
    ...input,
    agent: agentID(scope, name),
  };
  if (model)
    result.model = `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`;
  else delete result.model;
  return result;
}

export function catalog(
  scope: Scope,
  description: string,
  permits: (name: string) => boolean,
) {
  const heading = "\n\nAvailable subagents:\n";
  const [intro = "", entries = ""] = description.split(heading);
  const native = entries.split(/\n(?=- )/).filter((entry) => {
    const name = /^- (.+?): /.exec(entry)?.[1];
    return (
      name &&
      !Object.hasOwn(scope.locals, name) &&
      Object.hasOwn(scope.helpers, name) &&
      permits(name)
    );
  });
  const local = Object.values(scope.locals)
    .filter(({ name }) => Object.hasOwn(scope.helpers, name) && permits(name))
    .map(({ name, description }) => `- ${name}: ${description || name}`);
  const choices = [...native, ...local];
  return choices.length ? intro + heading + choices.join("\n") : undefined;
}
