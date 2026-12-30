import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { selectDriver, worktrees } from "../src/worktrees.ts";
import { runner } from "../src/runner.ts";
import { loadWorkflow, workflows } from "../src/definition.ts";
import { fileURLToPath } from "node:url";
import { store } from "../src/store.ts";
import type { Sessions } from "../src/sessions.ts";
import { stringify } from "yaml";

function commit(value: unknown) {
  assert.ok(typeof value === "string");
  return value;
}
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "worktrees-"));
  t.after(() => {
    execFileSync("chmod", ["-R", "u+w", dir]);
    rmSync(dir, { recursive: true, force: true });
  });
  const root = join(dir, "repo", "project");
  mkdirSync(root, { recursive: true });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim();
  git(join(dir, "repo"), "init", "-q");
  writeFileSync(join(root, "file"), "original");
  git(root, "add", "file");
  git(root, "commit", "-qm", "test: seed a tracked file");
  return { dir, root, git };
}

void test("the bundled example inspects a commit before explicitly integrating it into another checkout", async (t) => {
  const { root, dir, git } = fixture(t);
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.org");
  git(root, "config", "commit.gpgsign", "false");
  const example = fileURLToPath(new URL("../examples/", import.meta.url));
  const workflow = loadWorkflow(workflows(example, example, dir), "worktrees");
  const driver = runner(root, {} as Sessions, dir);
  const gate = await driver.execute({ action: "start", workflow });
  assert.ok(gate.status === "waiting", JSON.stringify(gate));
  assert.equal(gate.history.at(-1)?.output, "Ready for review\n");
  assert.equal(gate.revisions.inspection!, undefined);
  assert.equal(
    git(gate.worktrees.inspection!, "rev-parse", "HEAD"),
    git(root, "rev-parse", "HEAD"),
  );
  const result = await driver.execute({
    action: "answer",
    id: gate.id,
    revision: gate.revision,
    answer: { choice: "apply" },
  });
  assert.equal(result.status, "success", JSON.stringify(result));
  assert.equal(
    git(
      root,
      "show",
      `${commit(result.revisions.inspection!.revision.commit)}:project/choralym-example.txt`,
    ),
    "Ready for review",
  );
  assert.equal(git(root, "status", "--short"), "");
});

void test("failed steps keep their checkout without publishing a revision or partial outputs", async (t) => {
  const { root, dir } = fixture(t);
  writeFileSync(
    join(root, "workflow.yaml"),
    `start: prepare
artifacts: { dev: worktree, unused: worktree, missing: text }
nodes:
  prepare:
    workspace: dev
    run: [sh, -ec, "echo partial > file"]
    outputs: [missing]`,
  );
  const workflow = loadWorkflow(new Map([["local:failed", root]]), "failed");
  const result = await runner(root, {} as Sessions, dir).execute({
    action: "start",
    workflow,
  });
  assert.equal(result.status, "failure");
  assert.deepEqual(result.revisions, {});
  assert.deepEqual(result.published, {});
  assert.deepEqual(Object.keys(result.worktrees), ["dev"]);
  assert.equal(
    readFileSync(join(result.worktrees.dev!, "file"), "utf8"),
    "partial\n",
  );
});

void test("transfer published workspace snapshots and committed revisions independently on resume", async (t) => {
  const { dir, root, git } = fixture(t);
  const flow = {
    start: "build",
    artifacts: {
      dev: "worktree",
      check: "worktree",
      seed: { type: "text", location: "workspace:seed" },
      file: { type: "text", location: "workspace:file" },
      bundle: { type: "directory", location: "workspace:out" },
    },
    nodes: {
      build: {
        workspace: "dev",
        inputs: ["seed"],
        run: [
          "sh",
          "-ec",
          `cp seed file
rm out/extra
cp file out/copy
git -c user.email=test@example.org -c user.name=Test -c commit.gpgsign=false commit -qm change file
echo snapshot > file`,
        ],
        outputs: ["file", "bundle"],
        routes: { next: "pause" },
      },
      pause: {
        human: { message: "Change the source checkout" },
        routes: { go: "live" },
      },
      live: {
        inputs: ["file"],
        human: { message: "${file.content}" },
        routes: { go: "setup" },
      },
      setup: {
        workspace: "check",
        run: ["true"],
        routes: { next: "inspect" },
      },
      inspect: {
        workspace: "read",
        inputs: ["file", "bundle", "dev"],
        run: [
          "sh",
          "-ec",
          `test "$(cat file)" = snapshot
test "$(cat out/copy)" = seed
test ! -e out/extra
test "$(git show "$1":project/file)" = seed
test "$(git show HEAD:project/file)" = original
node -e 'const {workspace,inputs}=JSON.parse(require("fs").readFileSync(process.env.WORKFLOW_CONTEXT)); if(workspace.worktree!=="check"||inputs.dev.revision.commit!==process.argv[1])process.exit(1)' "$1"`,
          "sh",
          "${dev.commit}",
        ],
      },
    },
  };
  writeFileSync(join(root, "seed"), "seed");
  mkdirSync(join(root, "out"));
  writeFileSync(join(root, "out/extra"), "unrelated");
  git(root, "add", "out/extra");
  git(root, "commit", "-qm", "test: seed a directory entry");
  writeFileSync(join(root, "workflow.yaml"), stringify(flow));
  const workflow = loadWorkflow(new Map([["local:example", root]]), "example");
  const create = () => runner(root, {} as Sessions, dir);
  const first = await create().execute({ action: "start", workflow });
  assert.ok(first.status === "waiting");
  writeFileSync(join(first.worktrees.dev!, "file"), "live\n");
  rmSync(join(first.worktrees.dev!, "out/copy"));
  const gate = await create().execute({
    action: "answer",
    id: first.id,
    revision: first.revision,
    answer: { choice: "go" },
  });
  assert.ok(gate.status === "waiting", JSON.stringify(gate));
  assert.equal(gate.message, "live\n");
  const files = store(root, dir);
  const saved = files.read(gate.id)!;
  assert.equal(saved.bindings.dev!.version, 1);
  assert.equal(saved.bindings.check!, undefined);
  await assert.rejects(
    create().execute({
      action: "cleanup",
      id: gate.id,
      revision: gate.revision,
    }),
    /finished/,
  );
  writeFileSync(join(root, "file"), "later");
  git(root, "commit", "-qam", "test: advance the root");
  const result = await create().execute({
    action: "answer",
    id: gate.id,
    revision: gate.revision,
    answer: { choice: "go" },
  });
  assert.equal(result.status, "success", JSON.stringify(result));
  assert.equal(readFileSync(join(root, "file"), "utf8"), "later");
  assert.equal(files.read(gate.id)!.bindings.check!.version, 1);
  assert.equal(result.revisions.dev!.version, 1);
  for (const path of Object.values(result.worktrees)) {
    git(path, "restore", "file", "out/extra");
    rmSync(join(path, "out/copy"), { force: true });
  }
  rmSync(join(result.worktrees.dev!, "seed"));
  const cleaned = await create().execute({
    action: "cleanup",
    id: gate.id,
    revision: result.revision,
  });
  assert.deepEqual(cleaned.worktrees, {});
  assert.equal(readFileSync(cleaned.published.file!, "utf8"), "snapshot\n");
  assert.equal(
    git(
      root,
      "show",
      `${commit(cleaned.revisions.dev!.revision.commit)}:project/file`,
    ),
    "seed",
  );
});

void test("pin the launch commit, recover a dirty checkout and publish only HEAD", async (t) => {
  const { root, dir, git } = fixture(t);
  const selected = selectDriver(root, {
    custom: { directories: [`${dir}/repo/**`], command: ["driver"] },
  });
  assert.equal(selected.name, "custom");
  const driver = worktrees(
    root,
    join(dir, "trees"),
    "run",
    selectDriver(root, undefined),
  );
  const state = await driver.initialize();
  writeFileSync(join(root, "file"), "changed");
  git(root, "commit", "-qam", "test: advance the root");
  const path = await driver.open(state, "base");
  assert.equal(readFileSync(join(path, "file"), "utf8"), "original");
  writeFileSync(join(path, "file"), "draft");
  assert.equal(
    await driver.open(
      JSON.parse(JSON.stringify(state)) as typeof state,
      "base",
    ),
    path,
  );
  assert.deepEqual(await driver.publish("base", state.trees.base!), state.base);
  await assert.rejects(driver.remove(state, "base"), /modified|untracked/i);
  git(path, "commit", "-qam", "test: publish the draft");
  const next = await driver.publish("base", state.trees.base!);
  assert.notDeepEqual(next, state.base);
  const other = await driver.open(state, "other");
  assert.equal(
    git(other, "show", `${commit(next.commit)}:project/file`),
    "draft",
  );
  assert.equal(git(other, "rev-parse", "HEAD"), state.base.commit);
  const saved = structuredClone(state);
  await driver.remove(state, "base");
  await assert.rejects(driver.open(saved, "base"), /Missing worktree/);
  git(
    root,
    "worktree",
    "add",
    "--quiet",
    "--detach",
    join(dir, "trees", "base"),
    "HEAD",
  );
  await assert.rejects(driver.remove(saved, "base"), /replaced/);
  assert.equal(readFileSync(join(path, "file"), "utf8"), "changed");
  assert.equal(readFileSync(join(root, "file"), "utf8"), "changed");
  await driver.remove(state, "other");
});
