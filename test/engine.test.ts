import type { Workflow } from "../src/definition.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  start,
  current,
  select,
  answer,
  move,
  discussionAgent,
} from "../src/engine.ts";
import { compile } from "../src/graph.ts";
const workflow = {
  ...compile(`start: ask
nodes:
  ask:
    human: {message: Approve}
    inputs: ["$message?"]
    routes: {approve: check, feedback: {to: ask, input: text, outputs: [$response:$message]}}
  check: {run: [check], routes: {retry: ask, finish: $success}}`),
  name: "test",
  directory: "/",
  agents: {},
  scope: { prefix: "test", locals: {}, helpers: {} },
} as Workflow;

void test("infer discussion from the logical destination only when unambiguous", () => {
  const flow = {
    ...workflow,
    ...compile(`start: ask
processors:
  check: {agent: checker, prompt: check.md, routes: {ok: $continue}}
nodes:
  ask:
    human: {message: Proceed?}
    routes:
      yes: {to: draft, through: [check]}
      no: $failure
  draft: {agent: author, prompt: draft.md}`),
  } as Workflow;
  const state = start(flow);
  const node = current(state);
  assert.ok("human" in node);
  assert.equal(discussionAgent(state, node), "author");
  node.routes.other = { to: "ask:yes:0:check" };
  assert.equal(discussionAgent(state, node), undefined);
  state.handoff = {
    id: "1",
    from: { agent: "reader", node: "read", visit: 1 },
    to: { node: "ask", visit: 1 },
  };
  assert.equal(discussionAgent(state, node), "reader");
  node.human.discuss = "author";
  assert.equal(discussionAgent(state, node), "author");
});
void test("invalid decisions never advance; feedback is attributed only on its declared edge", () => {
  const s = start(workflow);
  assert.throws(() => answer(s, { choice: "constructor" }));
  assert.throws(() => answer(s, { choice: "feedback", text: " " }));
  move(s, answer(s, { choice: "feedback", text: "again" }), {
    route: "feedback",
    message: "again",
  });
  assert.equal(s.dialogue?.text, "again");
  assert.ok(s.dialogue.sender.human);
  move(s, answer(s, { choice: "approve" }), { route: "approve" });
  assert.equal(s.dialogue, undefined);
  const n = current(s);
  assert.ok("run" in n);
  assert.throws(() => select(n, { route: "oops" }));
  move(s, select(n, { route: "retry" }), {});
  assert.equal(s.visits.ask, 3);
  assert.equal(s.workflow.budget.visits, 256);
});
