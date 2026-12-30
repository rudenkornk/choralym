import { lookup } from "./lookup.ts";
import { readFileSync, statSync } from "node:fs";
import type { Action } from "./definition.ts";
import {
  inputName,
  verifyCopy,
  workspacePath,
  type Area,
} from "./artifacts.ts";
import { incoming, type State } from "./engine.ts";

function print(value: unknown) {
  return typeof value === "string" ? value : JSON.stringify(value);
}
export function sender(s: State) {
  const from = incoming(s)?.sender ?? s.handoff?.from;
  return from?.human ? "User" : (from?.agent ?? from?.node);
}
export function render(template: string, s: State, root: string, area?: Area) {
  const n = lookup(s.workflow.nodes, s.current);
  const allowed = n.inputs.map(inputName);
  return template.replace(/\$\{([\w.-]+)\}/g, (_, ref: string) => {
    const [k = ""] = ref.split(".");
    const builtins: Record<string, unknown> = {
      workflow_dir: s.workflow.directory,
      artifacts_dir: area?.link,
      "node.name":
        "processor" in n && n.processor ? n.processor.name : s.current,
      "node.visit": s.visits[s.current],
      "sender.name": sender(s),
    };
    if (Object.hasOwn(builtins, ref) && builtins[ref] !== undefined)
      return print(builtins[ref]);
    const spec = s.workflow.artifacts[k];
    if (!spec) throw Error(`Missing workflow value: ${ref}`);
    const binding = allowed.includes(k) ? s.bindings[k] : undefined;
    if (binding?.revision) {
      const field = ref.slice(k.length + 1);
      if (Object.hasOwn(binding.revision, field))
        return print(binding.revision[field]);
    }
    if (ref === `${k}.path` && (binding || area?.outputs[k])) {
      if (spec.storage === "managed") return spec.path!;
      if (spec.storage === "workspace" && (binding?.path || spec.path))
        return workspacePath(root, binding?.path || spec.path!);
    }
    if (binding) {
      if (spec.storage === "inline" && (ref === k || ref === `${k}.content`))
        return print(binding.value);
      if (
        ref === `${k}.content` &&
        binding.path &&
        !["directory", "file"].includes(spec.type)
      ) {
        const path =
          spec.storage === "workspace"
            ? workspacePath(root, binding.path)
            : binding.path;
        if (spec.storage === "managed") verifyCopy(k, spec, binding, path);
        if (statSync(path).size > 1024 * 1024)
          throw Error(`Too large to embed: ${k}`);
        return readFileSync(path, "utf8");
      }
    }
    throw Error(`Missing workflow value: ${ref}`);
  });
}
export function context(
  s: State,
  n: Action,
  root: string,
  area: Area,
  id: string,
  runID: string,
  attempt: number,
) {
  return {
    version: 1,
    workflow: {
      name: s.workflow.name,
      run_id: runID,
      directory: s.workflow.directory,
    },
    node: {
      name: n.processor?.name ?? s.current,
      visit: s.visits[s.current],
      id,
      attempt,
      ...("agent" in n ? { agent: n.agent } : {}),
    },
    processor: n.processor,
    workspace: {
      access: n.workspace,
      ...(s.worktrees && {
        worktree: s.worktree,
        driver: s.worktrees.driver.name,
      }),
      ...(n.workspace !== "none" ? { path: root } : {}),
    },
    artifacts_dir: area.link,
    inputs: area.inputs,
    outputs: area.outputs,
    handoff: s.handoff,
    dialogue: incoming(s),
  };
}
