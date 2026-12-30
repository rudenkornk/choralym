import { defined, lookup } from "./lookup.ts";
import { randomUUID } from "node:crypto";
import type { Workflow, Action } from "./definition.ts";
import type { Bindings } from "./artifacts.ts";
import type { Worktrees } from "./worktrees.ts";
import { edges, outcome, sends, type Edge } from "./graph.ts";

export type Sender = {
  node: string;
  agent?: string;
  human?: boolean;
  visit: number;
};
export type Dialogue = {
  id: string;
  sender: Sender;
  text: string;
  transformedBy?: Sender[];
};
export type State = {
  workflow: Workflow;
  current: string;
  outcome?: { end: "success" | "failure"; message: string };
  visits: Record<string, number>;
  bindings: Bindings;
  worktree?: string;
  worktrees?: Worktrees;
  handoff?: {
    id: string;
    from: Sender;
    to: Sender;
    route?: string | undefined;
  };
  dialogue?: Dialogue;
};
export function start(workflow: Workflow): State {
  return {
    workflow,
    current: workflow.start,
    visits: { [workflow.start]: 1 },
    bindings: {},
  };
}
export function current({ workflow, current, outcome }: State) {
  if (outcome) return outcome;
  return lookup(workflow.nodes, current);
}
export type Result = {
  route?: string | undefined;
  message?: string | undefined;
  outputs?: Record<string, unknown> | undefined;
};
export function select(node: Action, result: Result) {
  const routes = edges(node);
  if (result.route === undefined && routes.length === 1)
    return defined(routes[0], "route");
  if (result.route && Object.hasOwn(node.routes, result.route))
    return lookup(node.routes, result.route);
  throw Error(`Unexpected route: ${result.route}`);
}
function participant(state: State, key: string, visit: number): Sender {
  if (outcome(key)) return { node: key, visit };
  const node = lookup(state.workflow.nodes, key);
  return {
    node: node.processor?.name ?? key,
    visit,
    ...("agent" in node
      ? { agent: node.agent }
      : "human" in node
        ? { human: true }
        : {}),
  };
}
export function move(state: State, edge: Edge, result: Result) {
  const end = outcome(edge.to);
  if (end) {
    state.outcome = { end, message: "" };
    return;
  }
  const node = lookup(state.workflow.nodes, state.current);
  const from = participant(
    state,
    state.current,
    lookup(state.visits, state.current),
  );
  const destination = edge.destination ?? edge.to;
  const sent = sends(node, edge);
  if (!edge.continuation) {
    state.handoff = {
      id: randomUUID(),
      from,
      to: participant(state, destination, (state.visits[destination] ?? 0) + 1),
      route: result.route ?? Object.keys(node.routes)[0],
    };
    delete state.dialogue;
  }
  if (sent) {
    const text = defined(result.message, "outgoing message");
    state.dialogue = state.dialogue
      ? {
          ...state.dialogue,
          text,
          transformedBy: [...(state.dialogue.transformedBy ?? []), from],
        }
      : { id: randomUUID(), sender: from, text };
  }
  state.current = edge.to;
  state.visits[edge.to] = (state.visits[edge.to] ?? 0) + 1;
}
export function incoming(s: State) {
  return lookup(s.workflow.nodes, s.current).inputs.some(
    (k) => k === "$message" || k === "$message?",
  )
    ? s.dialogue
    : undefined;
}
export type Answer = { choice: string; text?: string | undefined };
export function discussionAgent(
  state: State,
  node: Extract<Workflow["nodes"][string], { human: unknown }>,
) {
  const preferred = node.human.discuss ?? state.handoff?.from.agent;
  if (preferred) return preferred;
  const agents = new Set<string>();
  for (const edge of Object.values(node.routes)) {
    const target =
      state.workflow.nodes[
        edge.continuation ? edge.to : (edge.destination ?? edge.to)
      ];
    if (target && "agent" in target) agents.add(target.agent);
  }
  if (agents.size === 1) return agents.values().next().value;
  return undefined;
}

export function answer(state: State, response: Answer) {
  const node = current(state);
  if (!("human" in node)) throw Error("Not waiting for a human");
  if (!Object.hasOwn(node.routes, response.choice))
    throw Error("Unknown choice");
  const edge = lookup(node.routes, response.choice);
  if (edge.input ? !response.text?.trim() : response.text !== undefined)
    throw Error("Unexpected or empty text");
  return edge;
}
