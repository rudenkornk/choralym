import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decision,
  permissions,
  presets,
  resolver,
  rules,
  type Policy,
} from "../src/permissions.ts";

void test("append overrides and start fresh on preset selection", () => {
  const resolve = resolver(
    {
      inspect: { rules: [{ action: "*", resource: "*", effect: "deny" }] },
      plan: { rules: [] },
    },
    { inspect: { rules: [{ action: "edit", resource: "*", effect: "deny" }] } },
  );
  const agent = resolve({
    preset: "inspect",
    rules: [{ action: "shell", resource: "*", effect: "deny" }],
  });
  const node = resolve(
    { rules: [{ action: "edit", resource: "docs/*.md", effect: "allow" }] },
    agent,
  );
  assert.equal(decision(node, "read", "src/file"), "allow");
  assert.equal(decision(node, "edit", "docs/a.md"), "allow");
  assert.equal(decision(node, "edit", "docs/a.md.bak"), "deny");
  assert.equal(decision(node, "shell", "echo ok"), "deny");
  assert.deepEqual(resolve({ preset: "plan" }, agent), []);
  assert.throws(
    () => resolve({ preset: "unknown" }),
    /Unknown permission preset/,
  );
});

void test("ordered whole-value wildcards, bare shell commands and resource exceptions", () => {
  const policy: Policy = [
    { action: "*", resource: "*", effect: "deny" },
    { action: "shell", resource: "git status *", effect: "ask" },
    { action: "nix?s_*", resource: "*", effect: "allow" },
    { action: "read", resource: "lib/*/file?.ts", effect: "allow" },
  ];
  for (const command of ["git status", "git status -s"])
    assert.equal(decision(policy, "shell", command), "ask");
  assert.equal(decision(policy, "shell", "git statuses"), "deny");
  assert.equal(decision(policy, "nixos_search"), "allow");
  assert.equal(decision(policy, "read", "lib/a/b/file1.ts"), "allow");
  assert.equal(decision(policy, "read", "lib/a/file12.ts"), "deny");
  assert.equal(decision(policy, "read"), "allow");
  assert.equal(decision(policy, "external_directory", "/tmp/*"), "allow");
  policy.push({ action: "*", resource: "*", effect: "deny" });
  assert.equal(decision(policy, "read"), "deny");
  assert.equal(decision(policy, "nixos_search"), "deny");
});

void test("reject legacy rules, unknown effects, preset chains and question overrides", () => {
  assert.throws(() => permissions.parse({ tools: { read: true } }));
  assert.throws(() =>
    rules.parse([{ action: "question", resource: "*", effect: "allow" }]),
  );
  assert.throws(() =>
    rules.parse([{ action: "read", resource: "*", effect: "yes" }]),
  );
  assert.throws(() => presets.parse({ bad: { preset: "parent", rules: [] } }));
});
