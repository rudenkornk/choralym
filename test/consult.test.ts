import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadWorkflow } from "../src/definition.ts";
import { conversations } from "../src/navigation.ts";
import { runner } from "../src/runner.ts";
import type { Sessions } from "../src/sessions.ts";
import { store } from "../src/store.ts";

function fixture(t: TestContext, turn: Sessions["turn"]) {
  const dir = mkdtempSync(join(tmpdir(), "consult-"));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, "prompt.md"), "Ask for advice.");
  writeFileSync(
    join(dir, "workflow.yaml"),
    `start: draft
agents:
  author: {consult: [editor, critic]}
  editor: {persistent: true}
nodes:
  draft: {agent: author, prompt: prompt.md}`,
  );
  const workflow = loadWorkflow(
    new Map([["local:test", dir]]),
    "test",
    {},
    ["author", "editor", "critic"].map((id) => ({
      id,
      mode: "primary",
      model: { providerID: "openai", id: "test" },
    })),
  );
  const archived: string[] = [];
  let count = 0;
  const sessions: Partial<Sessions> = {
    async create(role) {
      return `${role.name}-${++count}`;
    },
    async archive(id) {
      archived.push(id);
    },
    turn,
  };
  const driver = runner(dir, sessions as Sessions, dir);
  return {
    driver,
    reopen: (sessions: Partial<Sessions>) =>
      runner(dir, sessions as Sessions, dir),
    archived,
    files: store(dir, dir),
    start: () => driver.execute({ action: "start", workflow }),
  };
}

void test("serialize follow-ups even after a failed reply and isolate one-shot consultants", async (t) => {
  let busy = false;
  const { start, archived, files } = fixture(
    t,
    async (id, text, signal, _, task) => {
      if (task?.consult) {
        const send = task.consult.send.bind(task.consult);
        assert.throws(() => send("author", "Self", signal!), /denied/);
        const first = send("editor", "First", signal!);
        const next = send("editor", "Next", signal!);
        await assert.rejects(first, /unavailable/);
        assert.equal(await next, "editor-2");
        assert.equal(await send("critic", "Check", signal!), "critic-3");
        assert.equal(await send("critic", "Check again", signal!), "critic-4");
        return "Done";
      }
      assert.equal(busy, false);
      busy = true;
      await new Promise<void>((resolve) => setImmediate(resolve));
      busy = false;
      if (text.endsWith("First")) throw Error("unavailable");
      return id;
    },
  );
  const result = await start();
  assert.equal(result.status, "success", JSON.stringify(result));
  assert.deepEqual(files.read(result.id)?.sessions, { editor: "editor-2" });
  assert.deepEqual(archived, ["critic-3", "critic-4", "author-1"]);
  assert.deepEqual(
    [...conversations(result).keys()],
    ["author-1", "editor-2", "critic-3", "critic-4"],
  );
  assert.match(result.history[0]!.consultations![0]!.error!, /unavailable/);
  assert.deepEqual(
    result.history.map((v) => v.node),
    ["draft"],
  );
});

void test("recover unfinished consultations without interrupting completed sessions", async (t) => {
  const { start, reopen, files } = fixture(
    t,
    async (_, _text, signal, _policy, task) => {
      if (!task?.consult) return "Advice";
      await task.consult.send("editor", "First", signal!);
      await task.consult.send("critic", "Next", signal!);
      return "Draft";
    },
  );
  const saved = await start();
  const run = files.read(saved.id)!;
  delete run.outcome;
  run.pending = "Interrupted";
  delete run.history![0]!.consultations![1]!.reply;
  files.save(run);
  const restored = new Map<string, string>();
  const stopped: string[] = [];
  const archived: string[] = [];
  const driver = reopen({
    restore(id, role) {
      restored.set(id, role.name);
    },
    async interrupt(id) {
      stopped.push(id);
    },
    async archive(id) {
      archived.push(id);
    },
  });
  const result = await driver.execute({
    action: "cancel",
    id: run.id,
    revision: run.revision,
  });
  assert.equal(restored.get("critic-3"), "critic");
  assert.deepEqual(stopped.sort(), ["author-1", "critic-3"]);
  assert.deepEqual(archived.sort(), stopped);
  assert.equal(result.history[0]!.consultations![1]!.error, "Interrupted");
});

for (const action of ["cancel", "pause", "shutdown"] as const)
  void test(`${action} interrupts the active consultation and discards queued questions`, async (t) => {
    const started: PromiseWithResolvers<void> = Promise.withResolvers();
    const { driver, start, files } = fixture(
      t,
      async (_, _text, signal, _policy, task) => {
        if (task?.consult) {
          const send = task.consult.send.bind(task.consult);
          await Promise.all([
            send("editor", "First", signal!),
            send("editor", "Next", signal!),
          ]);
          return "Unexpected reply";
        }
        started.resolve();
        assert.ok(signal);
        await once(signal, "abort");
        signal.throwIfAborted();
        return assert.fail("Expected interrupted consultation");
      },
    );
    const running = start();
    await started.promise;
    const [active] = driver.list();
    assert.ok(active);
    if (action === "shutdown") await driver.shutdown();
    else
      await driver.execute({
        action,
        id: active.id,
        revision: active.revision,
      });
    const result = await running;
    assert.equal(
      result.status,
      { cancel: "cancelled", pause: "paused", shutdown: "interrupted" }[action],
    );
    assert.deepEqual(files.read(result.id)?.history?.[0]?.consultations, [
      {
        agent: "editor",
        message: "First",
        sessionID: "editor-2",
        error: action,
      },
    ]);
  });
