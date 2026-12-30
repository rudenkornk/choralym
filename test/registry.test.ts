import assert from "node:assert/strict";
import { test } from "node:test";
import { workflowRegistry } from "../src/registry.ts";
import type { Scope } from "../src/roles.ts";

void test("keep workflow allowances out of native permissions across registry reloads", async () => {
  const scope: Scope = {
    prefix: "run_",
    helpers: {},
    locals: {
      writer: {
        name: "writer",
        mode: "primary",
        system: "Draft.",
        permissions: [
          { action: "subagent", resource: "review*", effect: "deny" },
          { action: "skill", resource: "*", effect: "allow" },
        ],
      },
    },
  };
  type Agent = {
    hidden?: boolean;
    system?: string;
    permissions: { resource: string }[];
  };
  const agents = new Map<string, Agent>();
  const editor = {
    update(id: string, apply: (agent: Agent) => void) {
      const agent = { permissions: [] };
      apply(agent);
      agents.set(id, agent);
    },
    get: (id: string) => agents.get(id),
  };
  const transforms: ((value: typeof editor) => void)[] = [];
  const reload = async () => {
    agents.clear();
    for (const apply of transforms) apply(editor);
  };
  const registry = await workflowRegistry({
    agent: {
      reload,
      async transform(apply: (typeof transforms)[number]) {
        transforms.push(apply);
        await reload();
      },
    },
  } as unknown as Parameters<typeof workflowRegistry>[0]);
  transforms.push(() => {
    for (const agent of agents.values())
      agent.permissions.push({ resource: "project" }, { resource: "browser" });
  });
  assert.equal(agents.size, 0);
  await registry.start(scope);
  const writer = agents.get("run_writer")!;
  assert.equal(writer.hidden, true);
  assert.equal(writer.system, "Draft.");
  assert.deepEqual(
    writer.permissions.map((rule) => rule.resource),
    ["project", "browser"],
  );
  const nested = structuredClone(scope);
  await registry.start(nested);
  await registry.stop(nested);
  assert.equal(agents.get("run_writer"), writer);
  await registry.stop(scope);
  assert.equal(agents.size, 0);
  await registry.start(JSON.parse(JSON.stringify(scope)) as typeof scope);
  assert.deepEqual(agents.get("run_writer"), writer);
});
