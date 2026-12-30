import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { globalSettings, loadWorkflow, workflows } from "../src/definition.ts";
import { runner } from "../src/runner.ts";
import { conversations, newTabs } from "../src/navigation.ts";
import { approvalPrefix, decision } from "../src/approval.ts";
import type { Role, Sessions } from "../src/sessions.ts";

const root = fileURLToPath(new URL("../examples/", import.meta.url));
const examples = workflows(root, root, join(root, "config"));
const defaults = globalSettings.parse({
  model_profiles: {
    balanced: "openai/writer#high",
    light: "openai/reader-fast#low",
  },
});

void test("resume the selected global script in the original cwd after a local installation", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "scoped workflow-"));
  t.after(() => rmSync(base, { recursive: true }));
  const cwd = join(base, "project");
  mkdirSync(cwd);
  const install = (dir: string, marker: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "workflow.yaml"),
      `start: gate
artifacts: {result: text}
nodes:
  gate: {human: {message: "Run?"}, routes: {yes: check}}
  check:
    run: [node, "\${workflow_dir}/check.mjs"]
    outputs: [result]
    routes: {next: done}
  done: {inputs: [result], human: {message: "\${result.content}"}}`,
    );
    writeFileSync(
      join(dir, "check.mjs"),
      `import fs from "node:fs";fs.writeFileSync(JSON.parse(fs.readFileSync(process.env.WORKFLOW_CONTEXT)).outputs.result.path,"${marker}:" + process.cwd())`,
    );
  };
  install(join(base, "opencode/choralym/workflows/demo"), "global");
  const load = () => loadWorkflow(workflows(cwd, cwd, base), "demo");
  const open = () => runner(cwd, {} as Sessions, base);
  const gate = await open().execute({
    action: "start",
    workflow: load(),
  });
  assert.ok(gate.status === "waiting");
  assert.equal(gate.name, "global:demo");
  install(join(cwd, ".opencode/choralym/workflows/demo"), "local");
  assert.equal(load().name, "local:demo");
  const result = await open().execute({
    action: "answer",
    id: gate.id,
    revision: gate.revision,
    answer: { choice: "yes" },
  });
  assert.ok(result.status === "success");
  assert.equal(result.name, "global:demo");
  assert.equal(result.message, `global:${cwd}`);
});

void test("save the exact revised note despite a client restart", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "note-"));
  t.after(() => rmSync(base, { recursive: true }));
  const open = () => runner(root, {} as Sessions, base);
  const request = await open().execute({
    action: "start",
    workflow: loadWorkflow(examples, "note"),
  });
  assert.ok(request.status === "waiting");
  assert.equal(request.discussion, null);
  const initial = await open().execute({
    action: "answer",
    id: request.id,
    revision: request.revision,
    answer: { choice: "write", text: "first" },
  });
  assert.ok(initial.status === "waiting");
  assert.equal(initial.message, "# Note\n\nfirst\n");
  const feedback = "A 🦊 and ${node.visit}.\n".repeat(1000);
  const revision = await open().execute({
    action: "answer",
    id: initial.id,
    revision: initial.revision,
    answer: { choice: "revise", text: feedback },
  });
  assert.ok(revision.status === "waiting");
  assert.equal(revision.message, `# Note\n\n${feedback}\n`);
  const result = await open().execute({
    action: "answer",
    id: revision.id,
    revision: revision.revision,
    answer: { choice: "save" },
  });
  assert.ok(result.status === "success");
  assert.equal(readFileSync(result.published.note!, "utf8"), revision.message);
});

void test("resolve pending decisions by session across runs, pauses and restarts", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "discussions-"));
  t.after(() => rmSync(base, { recursive: true }));
  let count = 0;
  const open = () =>
    runner(
      base,
      {
        async create() {
          return `writer-${++count}`;
        },
        restore() {},
      } as Partial<Sessions> as Sessions,
      base,
    );
  const driver = open();
  const start = () =>
    driver.execute({
      action: "start",
      workflow: loadWorkflow(examples, "headline", defaults),
    });
  const first = await start();
  const second = await start();
  assert.equal(driver.pending("writer-1")?.id, first.id);
  assert.equal(driver.pending("writer-2")?.id, second.id);
  const paused = await driver.execute({
    action: "pause",
    id: first.id,
    revision: first.revision,
  });
  assert.equal(conversations(paused).get("writer-1"), "writer");
  const reopened = open();
  assert.equal(reopened.pending("writer-1"), undefined);
  assert.equal(reopened.pending("writer-2")?.id, second.id);
  const gate = await reopened.execute({
    action: "resume",
    id: first.id,
    revision: paused.revision,
  });
  assert.equal(reopened.pending("writer-1")?.revision, gate.revision);
  await reopened.execute({
    action: "answer",
    id: first.id,
    revision: gate.revision,
    answer: { choice: "cancel" },
  });
  assert.equal(reopened.pending("writer-1"), undefined);
  assert.equal(reopened.pending("writer-2")?.revision, second.revision);
});

void test("route script, reviewer and human corrections back to the same writer", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "headline-"));
  t.after(() => rmSync(base, { recursive: true }));
  const expected: [string, string, string, string][] = [
    ["writer", "Trains arrive", "ready", "a".repeat(81)],
    ["writer", "one nonempty line", "ready", "A headline"],
    ["reader", "A headline", "revise", "Mention trains"],
    ["writer", "Mention trains", "ready", "New trains"],
    ["reader", "New trains", "accept", "Yes"],
    ["writer", "Use a verb", "ready", "New trains arrive"],
    ["reader", "New trains arrive", "accept", "Yes"],
  ];
  let created = 0;
  const sessions: Sessions = {
    consult: () => assert.fail("Unexpected consultation"),
    once: () => assert.fail("Unexpected probe turn"),
    interrupt: () => assert.fail("Unexpected interruption"),
    async create(role: Role) {
      return `${role.name}-${++created}`;
    },
    restore() {},
    async turn(id: string, text: string) {
      const [name, phrase, route, value] = expected.shift()!;
      assert.equal(id, name === "writer" ? "writer-1" : `reader-${created}`);
      assert.ok(text.includes(phrase));
      return name === "writer"
        ? value
        : value + "\n\n```workflow\n" + JSON.stringify({ route }) + "\n```";
    },
    remove: () => assert.fail("Deleted a workflow session"),
    async archive(id: string) {
      assert.match(id, /^reader-/);
    },
  };
  const open = () => runner(base, sessions, base);
  const request = await open().execute({
    action: "start",
    workflow: loadWorkflow(examples, "headline", defaults),
  });
  assert.ok(request.status === "waiting");
  assert.equal(request.discussion?.sessionID, "writer-1");
  const gate = await open().execute({
    action: "answer",
    id: request.id,
    revision: request.revision,
    answer: { choice: "submit", text: "Trains arrive" },
  });
  assert.ok(gate.status === "waiting");
  const form = { id: approvalPrefix(gate) + "first", sessionID: "writer-1" };
  const approval = { ...form, answer: { choice: form.id + ":approve" } };
  assert.equal(decision(gate, { ...approval, id: "frm_unrelated" }), undefined);
  assert.equal(decision(gate, { ...approval, sessionID: "other" }), undefined);
  assert.deepEqual(decision(gate, { ...form, answer: { choice: "approve" } }), {
    discuss: "approve",
  });
  assert.equal(
    decision(gate, {
      ...form,
      answer: { choice: form.id + ":revise", text_revise: " " },
    }),
    undefined,
  );
  assert.deepEqual(JSON.parse(JSON.stringify(gate)), gate);
  assert.deepEqual(newTabs(undefined, gate), [{ id: "writer-1", focus: true }]);
  assert.deepEqual(
    newTabs(undefined, {
      ...gate,
      agents: gate.agents.map((agent) => ({ ...agent, tab: true })),
    }),
    [
      { id: "writer-1", focus: true },
      { id: "reader-2", focus: false },
    ],
  );
  const revision = decision(gate, {
    ...form,
    answer: { choice: form.id + ":revise", text_revise: "Use a verb" },
  });
  assert.ok(revision && "choice" in revision);
  const revised = await open().execute({
    action: "answer",
    id: gate.id,
    revision: gate.revision,
    answer: revision,
  });
  assert.ok(revised.status === "waiting");
  assert.equal(decision(revised, approval), undefined);
  assert.deepEqual(newTabs(gate, revised), []);
  const id = approvalPrefix(revised) + "second";
  const submit = decision(revised, {
    ...form,
    id,
    answer: { choice: id + ":approve" },
  });
  assert.ok(submit && "choice" in submit);
  const approved = await open().execute({
    action: "answer",
    id: revised.id,
    revision: revised.revision,
    answer: submit,
  });
  assert.ok(approved.status === "success");
  assert.equal(
    readFileSync(approved.published.headline!, "utf8"),
    "New trains arrive",
  );
  assert.deepEqual(
    approved.history.flatMap((v) => v.sessionID ?? []),
    [
      "writer-1",
      "writer-1",
      "reader-2",
      "writer-1",
      "reader-3",
      "writer-1",
      "reader-4",
    ],
  );
  assert.equal(
    approved.history.find((v) => v.node.endsWith(":measure"))?.route,
    "shorten",
  );
  assert.equal(created, 4);
  assert.equal(expected.length, 0);
});

void test("preserve logical sender across processor and repair invalid artifacts in one visit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-"));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, "agents"));
  for (const id of ["writer", "reader"])
    writeFileSync(
      join(dir, "agents", id + ".md"),
      "---\nmodel: openai/test\n---\nWrite.",
    );
  writeFileSync(join(dir, "prompt.md"), "Respond.");
  writeFileSync(
    join(dir, "workflow.yaml"),
    `start: write
artifacts:
  counter: {type: integer, location: inline}
  text: markdown
nodes:
  write:
    agent: writer
    prompt: prompt.md
    outputs: [counter]
    routes: {next: {to: read, outputs: [$response:$message], through: [pass]}}
  read:
    agent: reader
    inputs: [counter, $message]
    prompt: prompt.md
    outputs: [$response:text]
processors:
  pass:
    run: [node, -e, 'const c=JSON.parse(require("node:fs").readFileSync(process.env.WORKFLOW_CONTEXT)); if(c.dialogue||c.handoff.from.agent!=="writer" || c.inputs.counter.value!==42)process.exit(1)']
    inputs: [counter]
    routes: {next: $continue}`,
  );
  let tries = 0;
  const sessions = {
    async create(role: Role) {
      return role.name;
    },
    async archive() {},
    async turn(id: string, text: string) {
      if (id === "reader") {
        assert.match(text, /writer[\s\S]*Hello/);
        return "Done";
      }
      if (tries++) assert.match(text, /counter:/);
      return (
        "Hello\n```workflow\n" +
        JSON.stringify({ outputs: { counter: tries === 1 ? "bad" : 42 } }) +
        "\n```"
      );
    },
  } as Partial<Sessions> as Sessions;
  const result = await runner(dir, sessions, dir).execute({
    action: "start",
    workflow: loadWorkflow(new Map([["local:test", dir]]), "test"),
  });
  assert.ok(result.status === "success", JSON.stringify(result));
  assert.equal(readFileSync(result.published.text!, "utf8"), "Done");
  assert.equal(result.history.length, 3);
  assert.equal(result.history[0]?.warnings?.length, 1);
});

void test("nested processors preserve the pipeline, response bindings and logical origin", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "through-"));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(
    join(dir, "script.mjs"),
    `import fs from 'node:fs';
 const ctx=JSON.parse(fs.readFileSync(process.env.WORKFLOW_CONTEXT));
 const {node,dialogue,handoff}=ctx;
 fs.appendFileSync('calls',JSON.stringify([node.name,dialogue?.text,handoff?.from.node,handoff?.route])+'\\n');
 fs.writeFileSync(process.env.WORKFLOW_RESULT,JSON.stringify({message:node.name}));`,
  );
  writeFileSync(
    join(dir, "workflow.yaml"),
    `start: producer
artifacts:
  report: markdown
  summary: {type: string, location: inline}
processors:
  verify:
    run: [node, script.mjs]
    routes:
      ok: {outputs: [$response:summary], through: [transform]}
  transform:
    run: [node, script.mjs]
    inputs: [$message]
    outputs: [$response:$message]
    routes: {ok: $continue}
  pass:
    run: [node, script.mjs]
    routes: {ok: $continue}
nodes:
  producer:
    run: [node, script.mjs]
    outputs: [$response:report, $response:$message]
    routes:
      submit:
        to: consumer
        through:
          - use: verify
            routes: {ok: $continue}
          - pass
  consumer:
    run: [node, script.mjs]
    inputs: [$message]
    routes: {finish: done}
  done:
    inputs: [report, summary]
    human: {message: "\${report.content}/\${summary}"}`,
  );
  const result = await runner(dir, {} as Sessions, dir).execute({
    action: "start",
    workflow: loadWorkflow(new Map([["local:test", dir]]), "test"),
  });
  assert.ok(result.status === "success", JSON.stringify(result));
  assert.equal(result.message, "producer/verify");
  assert.deepEqual(
    readFileSync(join(dir, "calls"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as unknown),
    [
      ["producer", null, null, null],
      ["verify", null, "producer", "submit"],
      ["transform", "producer", "producer", "submit"],
      ["pass", null, "producer", "submit"],
      ["consumer", "transform", "producer", "submit"],
    ],
  );
  const delivered = result.history.at(-1)?.dialogue;
  assert.equal(delivered?.sender.node, "producer");
  assert.equal(delivered.transformedBy?.[0]?.node, "transform");
});
