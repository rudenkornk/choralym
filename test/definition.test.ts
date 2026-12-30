import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSettings, loadWorkflow, workflows } from "../src/definition.ts";

void test("read global defaults only from the config home, with path diagnostics", (t) => {
  const config = mkdtempSync(join(tmpdir(), "workflow-settings-"));
  t.after(() => rmSync(config, { recursive: true }));
  const file = join(config, "opencode/choralym.yaml");
  assert.deepEqual(loadSettings(config), {});
  mkdirSync(join(config, "opencode"));
  for (const invalid of [
    "model_profiles: [",
    "model_profiles: {bad: not-a-model}",
    "agents: {writer: {interactive: always}}",
    "worktree_drivers: {external: {command: []}}",
    "permission_presets: {reader: {rules: invalid}}",
    "unknown: true",
  ]) {
    writeFileSync(file, invalid);
    assert.throws(() => loadSettings(config), /opencode\/choralym\.yaml:/);
  }
  writeFileSync(
    file,
    `model_profiles:
  light: openai/test#low
agents:
  reviewer: {model_profile: light, permissions: {preset: read}}
permission_presets:
  read:
    rules: [{action: edit, resource: "*", effect: deny}]
worktree_drivers:
  external:
    command: [custom-driver]
    directories: ["~/project/**"]`,
  );
  const defaults = loadSettings(config);
  assert.deepEqual(defaults.worktree_drivers?.external?.command, [
    "custom-driver",
  ]);
  writeFileSync(
    join(config, "workflow.yaml"),
    "start: check\nnodes: {check: {agent: reviewer, prompt: prompt.md}}",
  );
  writeFileSync(join(config, "prompt.md"), "Review.");
  writeFileSync(join(config, "choralym.yaml"), "bad: local");
  const review = () =>
    loadWorkflow(
      new Map([["local:test", config]]),
      "test",
      loadSettings(config),
      [{ id: "reviewer", mode: "primary" }],
    ).agents.reviewer!;
  const first = review();
  assert.equal(first.model.variant, "low");
  assert.equal(first.policy[0]!.effect, "deny");
  writeFileSync(
    file,
    "agents: {reviewer: {model_profile: strong}}\nmodel_profiles: {strong: openai/new#high}",
  );
  assert.equal(review().model.variant, "high");
  assert.equal(first.model.variant, "low");
});

void test("resolve scoped names within the project and prefer the nearest local definition", (t) => {
  const root = mkdtempSync(join(tmpdir(), "discovery-"));
  t.after(() => rmSync(root, { recursive: true }));
  const config = join(root, "config");
  const project = join(root, "repo");
  const nested = join(project, "package");
  const cwd = join(nested, "src");
  mkdirSync(cwd, { recursive: true });
  const install = (base: string, name: string) => {
    const path = join(base, ".opencode/choralym/workflows", name);
    mkdirSync(path, { recursive: true });
    writeFileSync(
      join(path, "workflow.yaml"),
      "start: done\nnodes: {done: {human: {message: Done}}}",
    );
    return path;
  };
  install(root, "outside");
  const shared = install(project, "shared");
  install(project, "review");
  const nearest = install(nested, "review");
  const global = install(join(root, "bundle"), "review");
  const dir = join(config, "opencode/choralym/workflows");
  mkdirSync(dir, { recursive: true });
  symlinkSync(global, join(dir, "review"));
  const catalog = workflows(cwd, project, config);
  assert.deepEqual([...catalog.keys()].sort(), [
    "global:review",
    "local:review",
    "local:shared",
  ]);
  assert.equal(loadWorkflow(catalog, "shared").directory, shared);
  assert.equal(loadWorkflow(catalog, "review").name, "local:review");
  assert.equal(loadWorkflow(catalog, "local:review").directory, nearest);
  assert.equal(loadWorkflow(catalog, "global:review").directory, global);
  for (const id of ["global:shared", "other:review", "../review", "outside"])
    assert.throws(() => loadWorkflow(catalog, id), /Unknown workflow/);
  writeFileSync(join(nearest, "workflow.yaml"), "start: missing\nnodes: {}");
  assert.throws(() => loadWorkflow(catalog, "review"), /Unknown node/);
  assert.equal(loadWorkflow(catalog, "global:review").name, "global:review");
});

void test("prepare separate repository workflows with pinned prompts and models", (t) => {
  const root = mkdtempSync(join(tmpdir(), "definitions-"));
  t.after(() => rmSync(root, { recursive: true }));
  const discover = () => workflows(root, root, join(root, "config"));
  assert.equal(discover().size, 0);
  const dir = join(root, ".opencode/choralym/workflows/review");
  const config = join(root, "config");
  mkdirSync(join(config, "opencode"), { recursive: true });
  writeFileSync(
    join(config, "opencode/choralym.yaml"),
    "model_profiles: {light: openai/example-fast#high}",
  );
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(dir, "../other"));
  writeFileSync(
    join(dir, "../other/workflow.yaml"),
    "start: done\nnodes: {done: {human: {message: Done}}}",
  );
  const yaml = `start: inspect
agents:
  checker: {model_profile: light, persistent: true}
nodes:
  inspect: {agent: checker, prompt: task.md, routes: {again: inspect, done: finish}}
  finish: {human: {message: Done}}`;
  const load = (source: string) => {
    writeFileSync(join(dir, "workflow.yaml"), source);
    return loadWorkflow(discover(), "review", loadSettings(config));
  };
  mkdirSync(join(dir, "agents"));
  writeFileSync(join(dir, "agents/checker.md"), "Check facts.");
  writeFileSync(join(dir, "task.md"), "Check the input.");
  const workflow = load(yaml);
  assert.deepEqual([...discover().keys()].sort(), [
    "local:other",
    "local:review",
  ]);
  assert.equal(workflow.agents.checker!.model.variant, "high");
  assert.deepEqual(workflow.agents.checker!.policy, []);
  assert.equal(workflow.agents.checker!.globalInstructions, false);
  assert.equal(workflow.agents.checker!.localInstructions, true);
  writeFileSync(
    join(dir, "agents/checker.md"),
    `---
permissions:
  - { action: read, resource: private.txt, effect: deny }
---
Check facts.`,
  );
  const overridden = load(`permission_presets:
  limited:
    rules: [{ action: shell, resource: "*", effect: deny }]
${yaml.replace("persistent: true", "permissions: {rules: [{action: edit, resource: '*', effect: deny}]}").replace("routes:", "permissions: {preset: limited}, routes:")}`);
  const inspect = overridden.nodes.inspect!;
  assert.ok("agent" in inspect);
  assert.deepEqual(
    inspect.policy.map((rule) => rule.action),
    ["read", "shell"],
  );
  assert.throws(() => loadWorkflow(discover(), "review"), /profile/);
  const contact = (settings: string) =>
    load(yaml.replace("persistent: true", settings)).agents.checker!;
  assert.equal(contact("interactive: true").tab, true);
  assert.equal(contact("interactive: true, tab: false").tab, false);
  assert.equal(contact("tab: true").interactive, false);
  writeFileSync(
    join(dir, "agents/editor.md"),
    "---\nmodel: openai/test\n---\nEdit.",
  );
  writeFileSync(
    join(dir, "agents/assistant.md"),
    "---\nmode: subagent\n---\nHelp.",
  );
  const consult = yaml.replace("persistent: true", "consult: [editor]");
  assert.equal(load(consult).agents.editor!.model.id, "test");
  assert.deepEqual(
    Object.keys(
      load(consult.replace("routes:", "consult: [], routes:")).agents,
    ),
    ["checker"],
  );
  assert.throws(() => contact("consult: [checker]"), /cannot consult itself/);
  assert.throws(
    () => contact("consult: [assistant]"),
    /only run as a subagent/,
  );
  assert.throws(
    () => load(consult.replace("routes:", "consult: [other], routes:")),
    /Unknown agent: other/,
  );
  assert.equal(contact("tab: true").tab, true);
  assert.throws(
    () => contact("permissions: {preset: missing}"),
    /Unknown permission preset/,
  );
  assert.throws(
    () =>
      load(yaml.replace("routes:", "permissions: {preset: missing}, routes:")),
    /Unknown permission preset/,
  );
  assert.throws(() =>
    load(yaml.replace("routes:", "subagents: [explore], routes:")),
  );
  const custom = contact(
    "global_instructions: true, local_instructions: false",
  );
  assert.equal(custom.globalInstructions, true);
  assert.equal(custom.localInstructions, false);
  assert.throws(() => contact('global_instructions: "false"'), /boolean/);
  assert.throws(
    () => load(yaml.replace("done: finish", "done: unknown")),
    /Unknown node/,
  );
  assert.throws(
    () => load(yaml.replace("done: finish", "done: inspect")),
    /Unreachable/,
  );
  assert.throws(() => load(yaml.replace("task.md", "../task.md")));
  assert.throws(() => load(`inputs: {topic: {type: string}}\n${yaml}`));
  assert.throws(() =>
    load(yaml.replace("routes:", "output: workflow_dir, routes:")),
  );
  assert.throws(
    () => load(yaml.replace("agent: checker", "agent: other")),
    /Unknown agent/,
  );
  assert.throws(() => load(yaml.replace("routes:", "next: finish, routes:")));
  assert.throws(() => load(yaml.replace("start:", "entry:")));
  for (const ref of ["${goal}", "${inputs.topic}"]) {
    writeFileSync(join(dir, "task.md"), ref);
    assert.throws(() => load(yaml), /unknown or incompatible reference/);
  }
});
