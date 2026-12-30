import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { agentID, resolveRoles, roleDefaults, settings } from "../src/roles.ts";
import { resolver } from "../src/permissions.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "agents-"));
  t.after(() => rmSync(root, { recursive: true }));
  mkdirSync(join(root, "agents/team"), { recursive: true });
  const native = [
    {
      id: "writer",
      mode: "all",
      model: { providerID: "openai", id: "native" },
    },
    {
      id: "reader",
      mode: "primary",
      model: { providerID: "openai", id: "native" },
    },
    { id: "explore", mode: "subagent" },
    { id: "build", mode: "primary" },
  ] as const;
  const defaults = roleDefaults.parse({
    model_profiles: { strong: "openrouter/vendor/strong-fast#medium" },
    agents: {
      writer: {
        model_profile: "strong",
        persistent: true,
        interactive: true,
        permissions: {
          rules: [{ action: "shell", resource: "*", effect: "deny" }],
        },
      },
      explore: { model_profile: "strong" },
    },
  });
  return {
    put: (name: string, text: string) =>
      writeFileSync(join(root, "agents", name + ".md"), text),
    resolve: (ids: string[], local: unknown = {}) =>
      resolveRoles(
        root,
        ids.map((agent) => ({ agent })),
        settings.parse(local),
        defaults,
        native,
        resolver({}),
      ),
  };
}

void test("native agents require no plugin entry; settings replace rather than merge", (t) => {
  const { resolve } = fixture(t);
  const { agents, scope } = resolve(["reader", "writer"]);
  assert.equal(agents.reader!.model.id, "native");
  assert.deepEqual(agents.writer!.model, {
    providerID: "openrouter",
    id: "vendor/strong-fast",
    variant: "medium",
  });
  assert.equal(agents.writer!.tab, true);
  assert.deepEqual(scope.helpers.explore!.model, agents.writer!.model);
  assert.equal(agentID(scope, "writer"), "writer");
  const reset = resolve(["writer"], { writer: {} }).agents.writer!;
  assert.equal(reset.model.id, "native");
  assert.equal(reset.persistent, false);
  assert.deepEqual(reset.policy, []);
  assert.throws(() => resolve(["explore"]), /only run as a subagent/);
  assert.throws(() => resolve(["build"]), /requires/);
  assert.throws(
    () => resolve(["reader"], { reader: { model_profile: "missing" } }),
    /Unknown model profile: missing/,
  );
  assert.equal(
    resolve(["build"], { build: { model_profile: "strong" } }).agents.build!
      .model.id,
    "vendor/strong-fast",
  );
});

void test("bundled Markdown shadows native identity and global settings, and pins prompts and native rules", (t) => {
  const { put, resolve } = fixture(t);
  put(
    "team/review",
    `---
name: writer
mode: all
model: openai/local#low
permissions:
  - {action: read, resource: "$HOME/local/*", effect: deny}
---
Check the facts.`,
  );
  put("team/check", `---\nmode: subagent\n---\nCheck.`);
  const { agents, scope } = resolve(["writer"]);
  assert.equal(agents.writer!.model.id, "local");
  assert.equal(agents.writer!.interactive, false);
  assert.deepEqual(agents.writer!.policy, scope.locals.writer!.permissions);
  assert.deepEqual(scope.helpers.writer!.policy, agents.writer!.policy);
  assert.equal(
    scope.locals.writer!.permissions[0]?.resource,
    join(homedir(), "local/*"),
  );
  assert.ok(scope.helpers["team/check"]);
  put("team/review", "---\nmodel: openai/new\n---\nChanged.");
  assert.equal(scope.locals.writer!.system, "Check the facts.");
  assert.notEqual(
    agentID(scope, "writer"),
    agentID(resolve([]).scope, "writer"),
  );
  put("writer", "---\nname: team/review\n---\nDuplicate.");
  assert.throws(() => resolve([]), /Duplicate/);
});
