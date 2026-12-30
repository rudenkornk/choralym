import { homedir } from "node:os";
import { z } from "zod";

export const rules = z.array(
  z
    .strictObject({
      action: z
        .string()
        .min(1)
        .refine(
          (action) => action !== "question",
          "Use interactive to control questions",
        ),
      resource: z.string(),
      effect: z.enum(["allow", "ask", "deny"]),
    })
    .transform((rule) => {
      if (!["read", "edit", "external_directory"].includes(rule.action))
        return rule;
      return {
        ...rule,
        resource: rule.resource.replace(/^(~|\$HOME)(?=\/|$)/, () => homedir()),
      };
    }),
);
const preset = z.strictObject({ rules });
export const presets = z.record(
  z
    .string()
    .regex(/^[a-zA-Z][\w-]*$/)
    .refine((s) => !(s in Object.prototype)),
  preset,
);
export const permissions = z.strictObject({
  preset: presets.keyType.optional(),
  rules: rules.optional(),
});

export type Policy = z.infer<typeof rules>;
type Effect = Policy[number]["effect"];

export function toolIDs(tools: readonly { id: string }[]) {
  // OpenCode adds the Code Mode entry point after building the tool registry.
  return [...new Set(["execute", ...tools.map(({ id }) => id)])];
}

export function permissionName(id: string) {
  return id === "patch" || id === "write" ? "edit" : id;
}

export const resources = new Map([
  ["read", "path"],
  ["edit", "target path"],
  ["glob", "glob pattern"],
  ["grep", "search pattern"],
  ["shell", "command"],
  ["skill", "skill ID"],
  ["subagent", "agent ID"],
  ["consult", "agent ID"],
  ["webfetch", "URL"],
  ["websearch", "query"],
  ["generate_image", "model ID"],
  ["generate_video", "model ID"],
  ["opencode_list_mcp_resources", "server"],
  ["opencode_read_mcp_resource", "server:URI"],
]);

export function resolver(
  global: z.infer<typeof presets> = {},
  local: z.infer<typeof presets> = {},
) {
  // A workflow that defines a preset should be self-contained. Merging its rules
  // would silently make it depend on the user's global settings.
  const available = { ...global, ...local };
  return (
    settings?: z.infer<typeof permissions>,
    inherited: Policy = [],
  ): Policy => {
    let base = inherited;
    if (settings?.preset) {
      const selected = available[settings.preset];
      if (!selected)
        throw new Error(`Unknown permission preset: ${settings.preset}`);
      base = selected.rules;
    }
    return [...base, ...(settings?.rules ?? [])];
  };
}

function match(pattern: string, value: string) {
  let p = 0,
    v = 0,
    star = -1,
    retry = 0;
  while (v < value.length) {
    if (pattern[p] === "*") {
      star = p++;
      retry = v;
    } else if (pattern[p] === "?" || pattern[p] === value[v]) {
      p++;
      v++;
    } else if (star >= 0) {
      p = star + 1;
      v = ++retry;
    } else return false;
  }
  return /^\**$/.test(pattern.slice(p));
}

export function restrict(a: Effect, b: Effect): Effect {
  if (a === "deny" || b === "deny") return "deny";
  return a === "ask" || b === "ask" ? "ask" : "allow";
}

export function decision(
  policy: Policy,
  action: string,
  resource?: string,
): Effect {
  for (let i = policy.length - 1; i >= 0; i--) {
    const rule = policy[i];
    if (!rule) continue;
    if (action === "external_directory" && rule.action !== action) continue;
    if (!match(rule.action, action)) continue;
    const pattern = rule.resource;
    if (/^\*+$/.test(pattern)) return rule.effect;
    // Keep a tool visible if a later exception could allow a concrete resource.
    if (resource === undefined) {
      if (rule.effect !== "deny") return "allow";
      continue;
    }
    if (
      action === "shell" &&
      pattern.endsWith(" *") &&
      match(pattern.slice(0, -2), resource)
    )
      return rule.effect;
    if (match(pattern.replaceAll("\\", "/"), resource.replaceAll("\\", "/")))
      return rule.effect;
  }
  return "allow";
}
