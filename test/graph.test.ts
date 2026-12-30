import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "../src/graph.ts";

void test("track implicit worktree publication across branches, gates and processors", () => {
  const flow = `start: choose
artifacts: { dev: worktree, other: {type: worktree} }
processors:
  save: { run: [finish], routes: { ok: $continue } }
nodes:
  choose: { human: {message: pick}, routes: {a: left,b: right} }
  left: { workspace: {worktree: dev, mode: read}, run: [inspect], routes: { next: gate } }
  right: { workspace: other, run: [change], routes: { next: left } }
  gate:
    human: {message: continue}
    routes: { go: {to: verify, through: [save]} }
  verify: { workspace: $root, run: [check], inputs: [dev, "other?"] }`;
  compile(flow);
  assert.throws(
    () =>
      compile(flow.replace("run: [finish]", "workspace: read, run: [finish]")),
    /unavailable/,
  );
  assert.throws(
    () => compile(flow.replace("next: left", "next: gate")),
    /unavailable/,
  );
  assert.throws(
    () => compile(flow.replace("workspace: other", "workspace: missing")),
    /missing/,
  );
  assert.throws(
    () =>
      compile(flow.replace("run: [finish]", "run: [finish], outputs: [dev]")),
    /automatically/,
  );
  assert.throws(
    () =>
      compile(flow.replace("type: worktree", "type: worktree, initial: {}")),
    /initial/,
  );
});

void test("check conditional producers on every path through joins and cycles", () => {
  const flow = `start: check
artifacts: { report: markdown }
nodes:
  check:
    run: [inspect]
    routes:
      write: {to: review, outputs: [report]}
      skip: done
  review:
    inputs: [report]
    run: [review]
    routes: {next: check}
  done: {run: [finish]}`;
  compile(flow);
  const workspace = flow.replace(
    "markdown",
    "{type: markdown, location: workspace:report.md}",
  );
  assert.throws(
    () => compile(workspace.replace("skip: done", "skip: review")),
    /may be unavailable/,
  );
  assert.throws(() =>
    compile(
      workspace.replace("type: markdown", "type: markdown, existing: true"),
    ),
  );
  assert.throws(
    () => compile(flow.replace("skip: done", "skip: review")),
    /may be unavailable/,
  );
  assert.throws(
    () => compile(flow.replace("start: check", "start: review")),
    /may be unavailable/,
  );
  assert.throws(
    () =>
      compile(
        flow.replace(
          "run: [inspect]",
          "workspace: invalid\n    run: [inspect]",
        ),
      ),
    /workflow.yaml:5:.*workspace/,
  );
});
void test("lower processors per edge, with outputs available only after normal completion", () => {
  const flow = `start: send
artifacts: { receipt: json }
processors:
  validate: {run: [check], routes: {valid: {to: $continue, outputs: [receipt]}, invalid: null}}
nodes:
  send:
    run: [send]
    routes:
      next:
        to: done
        through:
          - use: validate
            routes: {invalid: send}
  done: {run: [finish], inputs: [receipt]}`;
  assert.equal(Object.keys(compile(flow).nodes).length, 3);
  assert.throws(
    () => compile(flow.replace("invalid: send", "invalid: done")),
    /unavailable/,
  );
  assert.throws(
    () => compile(flow.replace("invalid: send", "bad: send")),
    /override/,
  );
});

void test("reject missing and unexpected messages across branches and loops", () => {
  const flow = `start: choose
nodes:
  choose:
    run: [choose]
    routes:
      silent: consume
      send: {to: consume, outputs: [$response:$message]}
  consume:
    run: [consume]
    inputs: ["$message?"]
    routes: {next: done}
  done: {run: [finish]}`;
  compile(flow);
  assert.throws(
    () => compile(flow.replace('"$message?"', "$message")),
    /Required \$message/,
  );
  assert.throws(
    () => compile(flow.replace('"$message?"', "")),
    /Incoming message/,
  );
  assert.throws(
    () =>
      compile(
        flow.replace("run: [finish]", "run: [finish], inputs: [$message]"),
      ),
    /Required \$message/,
  );
  assert.throws(() =>
    compile(flow.replace("silent: consume", "silent: $continue")),
  );
  assert.throws(
    () => compile(flow.replace("run: [choose]", "human: {message: Choose}")),
    /input: text/,
  );
});

void test("validate each processor application after binding and reject recursive expansion", () => {
  const flow = `start: write
processors:
  outer:
    run: [outer]
    routes:
      valid: {through: [inner]}
      invalid: write
  inner:
    run: [inner]
    routes: {ok: $continue}
nodes:
  write:
    run: [write]
    routes:
      submit:
        to: done
        through:
          - use: outer
            routes: {valid: $continue}
  done: {run: [finish]}`;
  const { nodes } = compile(flow);
  assert.equal(Object.keys(nodes).length, 4);
  assert.throws(
    () => compile(flow.replace("valid: $continue", "valid: done")),
    /needs a \$continue/,
  );
  assert.throws(
    () => compile(flow.replace("routes: {valid: $continue}", "")),
    /Unbound route/,
  );
  assert.throws(
    () =>
      compile(
        flow.replace("ok: $continue", "ok: {to: $continue, through: [outer]}"),
      ),
    /Recursive processor expansion/,
  );
  assert.throws(
    () => compile(flow.replace("to: done", "to: inner")),
    /Unknown node/,
  );
});
