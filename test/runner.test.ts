import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runner } from "../src/runner.ts";
import { store } from "../src/store.ts";
import { loadWorkflow, type Workflow } from "../src/definition.ts";
import type { Sessions } from "../src/sessions.ts";
import { meter } from "../src/meter.ts";
import { counts } from "../src/usage.ts";
import { extend, gate } from "../src/budget.ts";

const workflow: Workflow = {
  name: "test",
  directory: "/workflows/test",
  start: "record",
  agents: {},
  scope: { prefix: "test", locals: {}, helpers: {} },
  schemas: {},
  artifacts: { draft: { type: "text", storage: "managed", path: "draft.md" } },
  budget: { visits: 256 },
  nodes: {
    record: {
      run: ["sh", "-c", 'echo run >> log; cat > "${artifacts_dir}/draft.md"'],
      stdin: "original",
      timeout_ms: 3000,
      inputs: ["$message?"],
      workspace: "write",
      outputs: ["draft"],
      routes: { next: { to: "gate" } },
    },
    gate: {
      human: {
        message: "${draft.content}",
      },
      inputs: ["draft"],
      routes: {
        approve: { to: "$success" },
        feedback: {
          to: "record",
          input: "text",
          outputs: ["$response:$message"],
        },
      },
    },
  },
};
const begin = {
  action: "start",
  workflow,
} as const;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "runner-"));
  t.after(() => rmSync(root, { recursive: true }));
  const create = (sessions: Partial<Sessions> = {}) =>
    runner(root, sessions as Sessions, root);
  function load(yaml: string) {
    writeFileSync(join(root, "workflow.yaml"), yaml);
    return loadWorkflow(new Map([["local:test", root]]), "test");
  }
  return { root, create, files: store(root, root), load };
}

void test("suspend before a repeated node and extend its cumulative allowance across restarts", async (t) => {
  const { create, root, load } = fixture(t);
  const flow = load(`start: record
budget: {visits: 3, time: 1h30m}
nodes:
  record:
    budget: {visits: 1}
    run:
      - sh
      - -c
      - |
        echo run >> log
        echo '{"route":"again"}' > "$WORKFLOW_RESULT"
    routes: {again: record, finish: $success}`);
  const first = await create().execute({ action: "start", workflow: flow });
  assert.ok(first.status === "budget");
  assert.deepEqual(first.block, { scope: "node:record", metric: "visits" });
  assert.equal(first.accounts.workflow!.limits.time, 5400000);
  assert.equal(readFileSync(join(root, "log"), "utf8"), "run\n");
  const driver = create();
  const command = { id: first.id, revision: first.revision };
  await assert.rejects(
    driver.execute({ ...command, action: "resume" }),
    /Extend/,
  );
  const next = await driver.execute({
    ...command,
    action: "extend",
    amount: 2,
  });
  await assert.rejects(
    driver.execute({ ...command, action: "extend", amount: 2 }),
    /Stale/,
  );
  const third = await create().execute({
    ...command,
    action: "resume",
    revision: next.revision,
  });
  assert.ok(third.status === "budget");
  assert.equal(third.block.scope, "workflow");
  assert.equal(third.accounts.workflow!.used.visits, 3);
  assert.equal(third.accounts["node:record"]!.limits.visits, 3);
  assert.equal(readFileSync(join(root, "log"), "utf8"), "run\nrun\nrun\n");
});

void test("charge each processor application to the same budget and count human entries once", async (t) => {
  const { create, load } = fixture(t);
  const flow = load(`start: decide
processors:
  check: {budget: {visits: 1}, run: ['true'], routes: {next: $continue}}
nodes:
  decide:
    human: {message: OK?}
    routes:
      yes: {to: $success, through: [check, check]}`);
  const driver = create();
  const first = await driver.execute({ action: "start", workflow: flow });
  const cmd = { id: first.id, revision: first.revision };
  await driver.execute({ ...cmd, action: "resume" });
  const second = await driver.execute({
    ...cmd,
    action: "answer",
    answer: { choice: "yes" },
  });
  assert.ok(second.status === "budget");
  assert.equal(second.block.scope, "processor:check");
  assert.equal(second.accounts.workflow!.used.visits, 2);
  const extended = await driver.execute({
    ...cmd,
    action: "extend",
    amount: null,
    revision: second.revision,
  });
  const last = await driver.execute({
    ...cmd,
    revision: extended.revision,
    action: "resume",
  });
  assert.equal(last.status, "success");
  assert.equal(last.accounts["processor:check"]!.used.visits, 2);
});

void test("freeze active time during human and budget waits without multiplying parallel work", async (t) => {
  const { files } = fixture(t);
  const run = await files.create({
    workflow: { ...workflow, budget: { visits: 256, time: 500 } },
    bindings: {},
    sessions: {},
    current: "record",
    visits: { record: 1 },
  });
  let time = 0;
  const signal = new AbortController().signal;
  const suspended: PromiseWithResolvers<void> = Promise.withResolvers();
  const block = gate(run, signal, suspended.resolve);
  const clock = meter(
    run,
    () => {},
    block,
    signal,
    () => time,
  );
  const stats = counts();
  clock.enter(stats, false);
  const dispatch = (id: string) =>
    clock.request(
      id,
      { providerID: "test", id: "a" },
      undefined,
      async () => ({
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      }),
      async () => [],
    );
  await dispatch("a");
  await dispatch("b");
  clock.wait("a", "permission");
  time = 300;
  clock.wait("b", "form");
  time = 1000;
  clock.answered("form");
  time = 1200;
  const next = dispatch("b");
  await suspended.promise;
  assert.equal(stats.requests, 2);
  assert.equal(stats.time, 500);
  time = 3000;
  extend(run, 500);
  block.release();
  await next;
  assert.equal(stats.requests, 3);
  assert.equal(stats.time, 500);
});

void test("resume the original role after a new plugin instance takes over", async (t) => {
  const { create, files } = fixture(t);
  const flow: Workflow = {
    ...workflow,
    agents: {
      author: {
        name: "author",
        globalInstructions: false,
        localInstructions: true,
        model: { providerID: "openai", id: "model", variant: "high" },
        policy: [],
        persistent: true,
        interactive: false,
        tab: false,
      },
    },
    nodes: {
      ...workflow.nodes,
      record: {
        agent: "author",
        consult: [],
        policy: [{ action: "shell", resource: "*", effect: "deny" }],
        prompt: "pinned",
        inputs: [],
        workspace: "write",
        outputs: ["$response:draft"],
        routes: { next: { to: "gate" } },
        retries: 0,
      },
    },
  };
  const run = await files.create({
    workflow: flow,
    bindings: {},
    current: "record",
    visits: { record: 1 },
    sessions: { author: "existing" },
  });
  const restored = new Set<string>();
  const sessions = {
    restore(id: string) {
      restored.add(id);
    },
    async turn(
      id: string,
      text: string,
      _signal?: AbortSignal,
      policy?: unknown,
    ) {
      assert.ok(restored.has(id));
      assert.deepEqual(policy, [
        { action: "shell", resource: "*", effect: "deny" },
      ]);
      return text.split("\n")[0] ?? "";
    },
  };
  const driver = create(sessions);
  const status = await driver.execute({
    action: "resume",
    id: run.id,
    revision: run.revision,
  });
  assert.ok(status.status === "waiting");
  assert.equal(status.message, "pinned");
});

void test("restore approval gates and reject replay after returning to the same gate", async (t) => {
  const { root, create } = fixture(t);
  const first = await create().execute(begin);
  assert.equal(first.status, "waiting");
  const resumed = create();
  assert.deepEqual(resumed.status(first.id), first);
  const reply = {
    action: "answer",
    id: first.id,
    revision: first.revision,
    answer: { choice: "feedback", text: "try again" },
  } as const;
  const second = await resumed.execute(reply);
  await assert.rejects(resumed.execute(reply), /Stale/);
  const result = await resumed.execute({
    action: "answer",
    id: second.id,
    revision: second.revision,
    answer: { choice: "approve" },
  });
  assert.equal(result.status, "success");
  assert.equal(readFileSync(join(root, "log"), "utf8"), "run\nrun\n");
});

void test("pause a decision and resume its exact checkpoint independently of a second run", async (t) => {
  const { create } = fixture(t);
  const driver = create();
  const first = await driver.execute(begin);
  const second = await driver.execute(begin);
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.published.draft!, second.published.draft!);
  const paused = await driver.execute({
    action: "pause",
    id: first.id,
    revision: first.revision,
  });
  assert.ok(paused.status === "paused" && !paused.retry);
  const reopened = create();
  const approve = {
    action: "answer",
    id: first.id,
    revision: paused.revision,
    answer: { choice: "approve" },
  } as const;
  await assert.rejects(reopened.execute(approve), /paused/);
  await assert.rejects(
    reopened.execute({ ...approve, id: second.id }),
    /Stale/,
  );
  const gate = await reopened.execute({
    action: "resume",
    id: first.id,
    revision: paused.revision,
  });
  assert.ok(gate.status === "waiting");
  assert.equal(gate.message, "original");
  assert.equal(gate.history.length, 1);
  assert.equal(
    (await reopened.execute({ ...approve, revision: gate.revision })).status,
    "success",
  );
  assert.deepEqual(reopened.status(second.id), second);
});

void test(
  "pause an active script, release the workspace and require an explicit retry",
  { timeout: 5000 },
  async (t) => {
    const { create, load, root } = fixture(t);
    const driver = create();
    const gate = await driver.execute(begin);
    const workflow = load(`start: job
nodes:
  job: {run: [sh, -c, "if test -f retry; then echo done; else exec sleep 30; fi"]}`);
    const task = driver.execute({ action: "start", workflow });
    await new Promise((resolve) => setImmediate(resolve));
    const active = driver.list().find((r) => r.status === "running")!;
    assert.equal(driver.status(gate.id)?.status, "waiting");
    await assert.rejects(driver.execute(begin), /choralym pause/);
    await assert.rejects(
      driver.execute({
        action: "answer",
        id: gate.id,
        revision: gate.revision,
        answer: { choice: "approve" },
      }),
      /choralym pause/,
    );
    const paused = await driver.execute({
      action: "pause",
      id: active.id,
      revision: active.revision,
    });
    assert.ok(paused.status === "paused" && paused.retry);
    assert.deepEqual(await task, paused);
    assert.equal((await driver.execute(begin)).status, "waiting");
    const reopened = create();
    await assert.rejects(
      reopened.execute({
        action: "resume",
        id: paused.id,
        revision: paused.revision,
      }),
      /explicit retry/,
    );
    writeFileSync(join(root, "retry"), "");
    const result = await reopened.execute({
      action: "retry",
      id: paused.id,
      revision: paused.revision,
    });
    assert.equal(result.status, "success");
    assert.equal(result.history.at(-1)?.output, "done\n");
    assert.deepEqual(reopened.status(gate.id), gate);
  },
);

void test("a crash between a side effect and checkpoint never silently repeats it", async (t) => {
  const { root, files, create } = fixture(t);
  const run = await files.create({
    workflow,
    bindings: {},
    current: "record",
    visits: { record: 1 },
    sessions: {},
  });
  run.pending = "unknown";
  files.save(run);
  const log = join(root, "log");
  writeFileSync(log, "first\n");
  const resumed = create();
  assert.equal(resumed.status(run.id)?.status, "interrupted");
  await assert.rejects(
    resumed.execute({ action: "resume", id: run.id, revision: run.revision }),
    /explicit retry/,
  );
  assert.equal(readFileSync(log, "utf8"), "first\n");
  await resumed.execute({
    action: "retry",
    id: run.id,
    revision: run.revision,
  });
  assert.equal(readFileSync(log, "utf8"), "first\nrun\n");
});

void test(
  "serialize competing drivers and cancel active work",
  { timeout: 3000 },
  async (t) => {
    const { create } = fixture(t);
    const driver = create();
    const pending = driver.execute({
      ...begin,
      workflow: {
        ...workflow,
        nodes: {
          record: {
            inputs: [],
            workspace: "write",
            run: ["sleep", "30"],
            routes: {},
            timeout_ms: 40000,
          },
        },
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(create().execute(begin), /already running/);
    const [running] = driver.list();
    assert.ok(running);
    assert.equal(running.status, "running");
    await driver.execute({
      action: "cancel",
      id: running.id,
      revision: running.revision,
    });
    assert.equal((await pending).status, "cancelled");
    assert.equal(create().status(running.id)?.status, "cancelled");
  },
);

void test("script contract errors abort without advancing or publishing partial results", async (t) => {
  const { create, files } = fixture(t);
  const driver = create();
  const run = await driver.execute({
    ...begin,
    workflow: {
      ...workflow,
      nodes: {
        ...workflow.nodes,
        record: {
          run: [
            "node",
            "-e",
            `require('fs').writeFileSync(process.env.WORKFLOW_RESULT,'{')`,
          ],
          inputs: [],
          workspace: "none",
          timeout_ms: 3000,
          routes: { next: { to: "gate" } },
        },
      },
    },
  });
  assert.ok(run.status === "failure");
  assert.match(run.message, /SyntaxError/);
  assert.deepEqual(files.read(run.id)?.bindings, {});
  assert.equal(run.history.length, 1);
});

void test("a single human route still waits and keeps the exact question across restarts", async (t) => {
  const { root, create, load } = fixture(t);
  const source = join(root, "draft.md");
  writeFileSync(source, "Review this");
  const gate = await create().execute({
    ...begin,
    workflow: load(`start: gate
artifacts:
  draft: {type: text, location: workspace:draft.md}
  notes: {type: text, location: workspace:notes.md}
nodes:
  gate:
    human: {message: "\${draft.content}"}
    inputs: [draft, "notes?"]
    routes: {accept: $success}`),
  });
  assert.ok(gate.status === "waiting");
  writeFileSync(source, "Changed outside the workflow");
  const restored = create().status(gate.id);
  assert.ok(restored?.status === "waiting");
  assert.equal(restored.message, "Review this");
  assert.equal(restored.revision, gate.revision);
});

void test("validate external inputs at launch and skip only absent optional files", async (t) => {
  const { root, create, load, files } = fixture(t);
  const command = {
    ...begin,
    workflow: load(`start: check
artifacts:
  source: {type: text, location: workspace:source.txt}
  config: {type: json, location: workspace:config.json}
nodes:
  check: {run: ["true"], inputs: [source, "config?"], routes: {}}`),
  };
  await assert.rejects(create().execute(command), /source.txt/);
  assert.deepEqual(files.list(), []);
  writeFileSync(join(root, "source.txt"), "hello");
  const first = await create().execute(command);
  assert.equal(first.status, "success");
  writeFileSync(join(root, "config.json"), "{");
  await assert.rejects(create().execute(command), /config: SyntaxError/);
  writeFileSync(join(root, "config.json"), "{}");
  const second = await create().execute(command);
  assert.equal(second.published.config, "config.json");
  assert.deepEqual(
    files.list().map((r) => r.id),
    [second.id, first.id],
  );
  assert.equal(files.read(first.id)?.bindings.config, undefined);
});

void test("finish on the last executed node after running terminal processors", async (t) => {
  const { create, load } = fixture(t);
  const gate = await create().execute({
    ...begin,
    workflow: load(`start: approve
processors:
  cleanup: {run: ["true"], routes: {ok: $continue}}
nodes:
  approve:
    human: {message: Proceed?}
    routes:
      yes: $success
      no: {to: $failure, through: [cleanup]}`),
  });
  assert.ok(gate.status === "waiting");
  const result = await create().execute({
    action: "answer",
    id: gate.id,
    revision: gate.revision,
    answer: { choice: "no" },
  });
  assert.equal(result.status, "failure");
  assert.equal(result.node, "approve:no:0:cleanup");
  assert.deepEqual(create().status(gate.id), result);
});
