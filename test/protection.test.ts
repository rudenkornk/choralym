import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  symlinkSync,
  linkSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { loadWorkflow } from "../src/definition.ts";
import { runner } from "../src/runner.ts";
import type { Sessions } from "../src/sessions.ts";
import { store } from "../src/store.ts";
import { repository } from "../src/artifacts.ts";
import { artifact } from "../src/types.ts";
import { editPolicy, workspaceGuard } from "../src/workspace.ts";

void test("direct edits stay in the selected checkout and this visit's declared output paths", async (t) => {
  const { root } = fixture(t);
  const state = join(root, "state");
  const checkout = join(state, "other");
  mkdirSync(checkout, { recursive: true });
  const specs = {
    plan: artifact("plan", "json"),
    locked: artifact("locked", {
      type: "text",
      location: "workspace:docs/spec",
    }),
    docs: artifact("docs", { type: "directory", location: "workspace:docs" }),
    data: artifact("data", "directory"),
  };
  const outputs = ["plan", "docs", "data"];
  const repo = repository(
    root,
    join(state, "artifacts"),
    specs,
    async () => {},
  );
  const other = repo.prepare({}, "older", "other", [], outputs);
  const area = repo.prepare({}, "new", "writer", [], outputs);
  const guard = workspaceGuard(root, specs, {}, outputs, outputs);
  const check = editPolicy(
    root,
    "write",
    state,
    [checkout],
    area,
    guard.canEdit,
  );
  const canonical = realpathSync(area.link);
  symlinkSync(join(root, "docs"), join(root, "alias"));
  linkSync(join(root, "docs/spec"), join(root, "hard"));
  for (const path of [
    "source",
    "docs/other",
    area.outputs.plan!.path!,
    join(canonical, "plan.json"),
    join(area.link, "data/file"),
  ]) {
    assert.equal(check(path), true, path);
  }
  for (const path of [
    "docs/spec",
    "docs/../docs/spec",
    "alias/spec",
    "hard",
    "../outside",
    join(state, "checkpoint.json"),
    join(checkout, "file"),
    other.outputs.plan!.path!,
    join(area.link, "plan.json.old"),
    join(canonical, "data2/file"),
  ]) {
    assert.equal(check(path), false, path);
  }
  const read = editPolicy(root, "read", state, [], area, guard.canEdit);
  assert.equal(read("source"), false);
  assert.equal(read(area.outputs.plan!.path!), true);
  const nested = editPolicy(
    checkout,
    "write",
    state,
    [root],
    area,
    guard.canEdit,
  );
  assert.equal(nested("source"), true);
  assert.equal(nested(join(root, "source")), false);
});

function fixture(t: TestContext, sessions: Partial<Sessions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "protect-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "project");
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs/spec"), "original");
  writeFileSync(join(root, "prompt.md"), "Review");
  const driver = () => runner(root, sessions as Sessions, dir);
  const artifacts = {
    spec: { type: "text", location: "workspace:docs/spec" },
    docs: { type: "directory", location: "workspace:docs" },
    absent: { type: "text", location: "workspace:pending" },
    report: { type: "text", location: "workspace:" },
  };
  const first = driver();
  function start(nodes: Record<string, unknown>, extra = {}) {
    writeFileSync(
      join(root, "workflow.yaml"),
      stringify({ start: "job", artifacts: { ...artifacts, ...extra }, nodes }),
    );
    const workflow = loadWorkflow(new Map([["local:test", root]]), "test", {}, [
      {
        id: "writer",
        mode: "primary",
        model: { providerID: "openai", id: "test" },
      },
    ]);
    return first.execute({ action: "start", workflow });
  }
  return { root, start, first, driver, files: store(root, dir) };
}

for (const [command, file] of [
  ["echo replacement > docs/spec", "docs/spec"],
  ["rm docs/spec", "docs/spec"],
  ["chmod +x docs/spec", "docs/spec"],
  ["touch pending", "pending"],
  ["touch docs/note", "docs"],
  ["touch pending; exit 1", "pending"],
  ["ln -s docs/spec pending", "pending"],
] as const) {
  void test(`detect protected workspace changes: ${command}`, async (t) => {
    const { start } = fixture(t);
    const result = await start({ job: { run: ["sh", "-ec", command] } });
    assert.ok(result.status === "failure");
    assert.match(result.message, /integrity violation/);
    assert.ok(result.message.includes(file));
  });
}

void test("the most specific declaration owns the path, and fixed aliases share access", async (t) => {
  const { start } = fixture(t);
  const write = ["sh", "-c", "echo revised > docs/spec"];
  assert.equal(
    (await start({ job: { run: write, outputs: ["docs"] } })).status,
    "failure",
  );
  assert.equal(
    (await start({ job: { run: write, outputs: ["spec"] } })).status,
    "success",
  );
  assert.equal(
    (
      await start(
        {
          job: {
            run: ["sh", "-c", "echo again > docs/spec"],
            outputs: ["alias"],
          },
        },
        { alias: { type: "text", location: "workspace:docs/spec" } },
      )
    ).status,
    "success",
  );
  assert.equal(
    (
      await start({
        job: { run: ["sh", "-c", "touch docs/other"], outputs: ["docs"] },
      })
    ).status,
    "success",
  );
});

void test("reject unselected workspace writes and withhold all publications", async (t) => {
  const { start, root, files } = fixture(t);
  const result = await start(
    {
      job: {
        run: [
          "sh",
          "-ec",
          `echo revised > docs/spec; echo '{"route":"skip","message":"new"}' > "$WORKFLOW_RESULT"`,
        ],
        outputs: ["$response:note"],
        routes: {
          skip: "$success",
          write: { to: "$success", outputs: ["spec"] },
        },
      },
    },
    { note: "text" },
  );
  assert.ok(result.status === "failure");
  assert.match(result.message, /integrity violation.*spec/);
  assert.deepEqual(files.read(result.id)?.bindings, {});
  assert.equal(readFileSync(join(root, "docs/spec"), "utf8"), "revised\n");
});

void test("protect dynamic paths after publication and reject a collision before capturing a response", async (t) => {
  const { start, root } = fixture(t);
  const create = (path: string) => ({
    run: [
      "sh",
      "-ec",
      `echo '{"message":"report","outputs":{"report":{"path":"${path}"}}}' > "$WORKFLOW_RESULT"`,
    ],
    outputs: ["$response:report"],
  });
  const conflict = await start({ job: create("docs/spec") });
  assert.ok(conflict.status === "failure");
  assert.match(conflict.message, /overlaps/);
  assert.equal(readFileSync(join(root, "docs/spec"), "utf8"), "original");
  const result = await start({
    job: { ...create("report.txt"), routes: { next: "edit" } },
    edit: { run: ["rm", "report.txt"] },
  });
  assert.ok(result.status === "failure");
  assert.match(result.message, /integrity violation.*report.txt/);
});

void test("an invalid agent response cannot trigger repairs after damaging protected files", async (t) => {
  let calls = 0;
  const { start, root } = fixture(t, {
    async create() {
      return "session";
    },
    async archive() {},
    async turn() {
      calls++;
      writeFileSync(join(root, "pending"), "oops");
      return "bad route";
    },
  });
  const result = await start({
    job: {
      agent: "writer",
      prompt: "prompt.md",
      routes: { ok: "$success", failed: "$failure" },
    },
  });
  assert.ok(result.status === "failure");
  assert.match(result.message, /integrity violation/);
  assert.equal(calls, 1);
});

void test(
  "a paused script cannot establish a new baseline on retry",
  { timeout: 5000 },
  async (t) => {
    const { driver, root, files, first, start } = fixture(t);
    const task = start({ job: { run: ["sh", "-c", "exec sleep 30"] } });
    await new Promise((resolve) => setImmediate(resolve));
    const [running] = first.list();
    assert.ok(running);
    const paused = await first.execute({
      action: "pause",
      id: running.id,
      revision: running.revision,
    });
    await task;
    assert.equal(paused.status, "paused");
    assert.ok(files.read(paused.id)?.baseline);
    writeFileSync(join(root, "pending"), "unexpected");
    const retry = await driver().execute({
      action: "retry",
      id: paused.id,
      revision: paused.revision,
    });
    assert.ok(retry.status === "failure");
    assert.match(retry.message, /integrity violation.*pending/);
  },
);
