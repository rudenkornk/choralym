import assert from "node:assert/strict";
import { test } from "node:test";
import { runScript, type Script } from "../src/actions.ts";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { select } from "../src/engine.ts";
const script = async (
  task: Omit<Script, "inputs" | "workspace">,
  signal = new AbortController().signal,
) => {
  const node: Script = { ...task, inputs: ["request"], workspace: "write" };
  const dir = mkdtempSync(join(tmpdir(), "script test "));
  try {
    const result = await runScript(
      node,
      {
        bindings: {
          request: {
            version: 1,
            value: "${other} $(exit 1) '🦊'\n".repeat(600),
          },
        },
        current: "work",
        visits: { work: 1 },
        workflow: {
          nodes: { work: node },
          artifacts: {
            request: { type: "text", storage: "inline", path: undefined },
          },
          schemas: {},
          name: "test",
          agents: {},
          scope: { prefix: "x", locals: {}, helpers: {} },
          start: "work",
          directory: dir,
          budget: { visits: 1 },
        },
      },
      dir,
      {
        dir,
        link: dir,
        inputs: {},
        outputs: {},
        verifyInputs() {},
        async publish() {
          return {};
        },
      },
      "visit",
      "run",
      1,
      signal,
    );
    select(node, result);
    return result;
  } finally {
    rmSync(dir, { recursive: true });
  }
};
void test("scripts receive literal arguments, full stdin, and an artifact directory", async () => {
  const result = await script({
    run: [
      process.execPath,
      "-e",
      `
      const text = require("node:fs").readFileSync(0,"utf8");
      if (text !== process.argv[1] || !process.env.WORKFLOW_CONTEXT) process.exit(1);
      console.log("diagnostic");require("node:fs").writeFileSync(process.env.WORKFLOW_RESULT,JSON.stringify({route:"ok",message:text}));
    `,
      "${request}",
    ],
    timeout_ms: 5000,
    stdin: "${request}",

    routes: { ok: { to: "exit" } },
  });
  assert.equal(result.route, "ok");
  assert.equal(result.message, "${other} $(exit 1) '🦊'\n".repeat(600));
});

void test("bad routes, missing inputs and failed scripts do not produce successful results", async () => {
  const node: Omit<Script, "workspace" | "inputs"> = {
    run: ["sh", "-c", `echo '{"route":"unknown"}' > "$WORKFLOW_RESULT"`],
    timeout_ms: 3000,
    routes: { ok: { to: "exit" } },
  };
  await assert.rejects(script(node), /Unexpected route/);
  await assert.rejects(
    script({ ...node, stdin: "${other}" }),
    /Missing workflow value/,
  );
  await assert.rejects(script({ ...node, run: ["false"] }), /exited with 1/);
  await assert.rejects(
    script({ ...node, run: ["missing-workflow-test-command"] }),
    /ENOENT/,
  );
});

void test(
  "timeout and cancellation terminate child processes holding pipes open",
  { timeout: 3000 },
  async () => {
    const node: Omit<Script, "workspace" | "inputs"> = {
      run: ["sh", "-c", "sleep 30 & wait"],
      timeout_ms: 50,
      routes: { next: { to: "done" } },
    };
    await assert.rejects(script(node), /timed out/);
    const controller = new AbortController();
    const pending = script({ ...node, timeout_ms: 10000 }, controller.signal);
    controller.abort();
    await assert.rejects(pending, /cancelled/);
  },
);
