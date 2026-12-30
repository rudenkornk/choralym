import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, type AgentState } from "../src/agent.ts";

void test("repair only the invalid result and keep each role's history separate", async () => {
  const role = {
    name: "writer",
    globalInstructions: false,
    localInstructions: true,
    policy: [],
    persistent: true,
    interactive: false,
    tab: false,
    model: { providerID: "openai", id: "test", variant: "low" },
  };
  const state: AgentState = {
    current: "work",
    visits: { work: 1 },
    sessions: {},
    bindings: {},
    workflow: {
      name: "task",
      directory: "/workflows/task",
      start: "work",
      budget: { visits: 2 },
      nodes: {},
      schemas: {},
      artifacts: {},
      scope: { prefix: "test", locals: {}, helpers: {} },
      agents: {
        writer: role,
        reader: { ...role, name: "reader", persistent: false },
      },
    },
  };
  const prompts: string[] = [];
  const archived: string[] = [];
  let created = 0;
  const sessions = {
    async create() {
      return String(++created);
    },
    async turn(id: string, text: string): Promise<string> {
      prompts.push(`${id}: ${text}`);
      return prompts.length === 1
        ? 'done\n```workflow\n{"route":"wrong"}\n```'
        : '```workflow\n{"route":"ok"}\n```';
    },
    async archive(id: string) {
      archived.push(id);
    },
  };
  const run = (agent: string) => {
    const task = {
      agent,
      consult: [],
      policy: [],
      workspace: "write" as const,
      inputs: [],
      prompt: "write it",
      routes: { ok: { to: "done" }, skip: { to: "end" } },
      retries: 1,
    };
    state.workflow.nodes.work = task;
    return runAgent(
      task,
      state,
      sessions,
      { node: "work", id: "1" },
      () => {},
      new AbortController().signal,
      {
        inputs: {},
        outputs: {},
        link: "test",
        dir: "test",
        verifyInputs() {},
        async publish() {
          return {};
        },
      },
      "/",
      async () => {},
      { verify() {}, canEdit: () => false },
    );
  };
  assert.deepEqual(await run("writer"), { route: "ok", message: "done" });
  assert.doesNotMatch(prompts[1]!, /write it/);
  await run("reader");
  await run("writer");
  await run("reader");
  assert.deepEqual(
    prompts.map((p) => p[0]),
    ["1", "1", "2", "1", "3"],
  );
  assert.deepEqual(archived, ["2", "3"]);
  assert.deepEqual(state.sessions, { writer: "1" });
  sessions.turn = async () => "missing";
  await assert.rejects(run("reader"), /Unexpected route/);
  assert.deepEqual(archived, ["2", "3", "4"]);
});
