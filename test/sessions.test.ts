import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { workflowSessions, type Role } from "../src/sessions.ts";
import type { Scope } from "../src/roles.ts";

const role: Role = {
  name: "writer",
  globalInstructions: false,
  localInstructions: true,
  model: { providerID: "openai", id: "model" },
  policy: [],
  interactive: true,
};

const tool = {
  async hook() {},
  async list() {
    return [];
  },
};

void test("restore a private session on chat and pin the inherited model including its default variant", async () => {
  const hooks = new Map<string, (event: unknown) => Promise<void>>();
  const scope: Scope = {
    prefix: `wf_${randomUUID()}_`,
    helpers: { echo: { policy: [] } },
    locals: {
      writer: {
        name: "writer",
        system: "Write.",
        mode: "primary",
        permissions: [],
      },
    },
  };
  const switched: unknown[] = [];
  const adapter = await workflowSessions({
    tool,
    permission: { async hook() {} },
    storage: { async get() {} },
    integration: {
      connection: {
        async active() {
          return { type: "credential", method: "oauth" };
        },
      },
    },
    session: {
      hook: hooks.set.bind(hooks),
      async get({ sessionID }: { sessionID: string }) {
        if (sessionID === "helper") return { parentID: "id", agent: "echo" };
        return { agent: "build", model: { ...role.model, id: "other" } };
      },
      async switchAgent(input: unknown) {
        switched.push(input);
      },
      async update() {},
      async switchModel(input: unknown) {
        switched.push(input);
      },
    },
  } as unknown as Parameters<typeof workflowSessions>[0]);
  adapter.restore("id", { ...role, scope });
  await hooks.get("prompt")!({ sessionID: "id" });
  assert.deepEqual(switched, [
    { sessionID: "id", agent: scope.prefix + "writer" },
    { sessionID: "id", model: role.model },
  ]);
  const request = hooks.get("model.request")!;
  const input = {
    sessionID: "helper",
    agent: "echo",
    model: { ...role.model, variant: "default" },
    kind: "primary",
    baseURL: "https://chatgpt.com/backend-api/codex",
  };
  await request(input);
  await assert.rejects(
    request({ ...input, model: { ...input.model, variant: "high" } }),
    /Unexpected/,
  );
  await assert.rejects(
    request({ ...input, baseURL: "https://api.openai.com/v1" }),
    /Unexpected/,
  );
  await assert.rejects(
    request({
      ...input,
      sessionID: "ordinary",
      agent: scope.prefix + "writer",
    }),
    /Private/,
  );
});

void test("enforce the current policy on native resources and nested tools without granting native permissions", async () => {
  const hooks = new Map<string, (event: unknown) => Promise<void>>();
  const hook = hooks.set.bind(hooks);
  const before = (tool: string, sessionID = "worker") =>
    hooks.get("execute.before")!({ sessionID, tool, codemode: true });
  const check = async (
    action: string,
    resources: string[],
    effect = "allow",
  ) => {
    const event = { action, resources, effect, sessionID: "worker" };
    await hooks.get("evaluate")!(event);
    return event.effect;
  };
  let denied: string[] = [];
  const adapter = await workflowSessions({
    event: { async *subscribe() {} },
    tool: {
      hook,
      async list() {
        return ["patch", "read", "plugin_get", "plugin_put", "question"].map(
          (id) => ({ id }),
        );
      },
    },
    permission: {
      hook,
      async assert({ action }: { action: string }) {
        assert.equal(action, "plugin_get");
        approvals++;
      },
    },
    mcp: {
      async list() {
        return { data: [{ name: "docs" }] };
      },
    },
    storage: { async get() {} },
    session: {
      hook,
      async get() {
        return {};
      },
      async wait() {},
      async update({
        permissions,
      }: {
        permissions: { action: string; effect: string }[];
      }) {
        assert.ok(permissions.every((rule) => rule.effect === "deny"));
        denied = permissions.map((rule) => rule.action);
      },
      async prompt({ text }: { text: string }) {
        if (text === "inspect") {
          assert.deepEqual(denied.sort(), ["edit", "plugin_put"]);
          await before("plugin_get");
          assert.equal(approvals, 1);
          await hooks.get("execute.before")!({
            sessionID: "worker",
            tool: "docs_get",
            info: { options: { namespace: "docs" } },
          });
          assert.equal(approvals, 1);
          assert.equal(await check("docs_get", ["*"]), "ask");
          await before("question");
          await assert.rejects(before("plugin_put"), /denied/);
          await assert.rejects(before("patch"), /denied/);
          await before("plugin_put", "ordinary");
          assert.equal(await check("read", ["src/file"], "ask"), "ask");
          assert.equal(await check("read", ["src/file"], "deny"), "deny");
          assert.equal(await check("read", ["src/file", "other"]), "deny");
          assert.equal(await check("read", ["src/file", "src/private"]), "ask");
          assert.equal(
            await check("external_directory", ["/private/*"]),
            "deny",
          );
          assert.equal(
            await check("external_directory", ["/outside/*"], "ask"),
            "ask",
          );
        } else {
          assert.ok(denied.includes("execute"));
          assert.ok(!denied.includes("plugin_put"));
          await before("plugin_put");
          await assert.rejects(before("execute"), /denied/);
        }
        return { id: "task" };
      },
      async context() {
        return [
          { type: "user", id: "task" },
          { type: "assistant", finish: "stop", model: role.model, content: [] },
          { type: "idle", outcome: "succeeded" },
        ];
      },
    },
  } as unknown as Parameters<typeof workflowSessions>[0]);
  let approvals = 0;
  adapter.restore("worker", {
    ...role,
    policy: [
      { action: "read", resource: "*", effect: "deny" },
      { action: "execute", resource: "*", effect: "deny" },
    ],
  });
  await adapter.turn("worker", "inspect", undefined, [
    { action: "*", resource: "*", effect: "deny" },
    { action: "execute", resource: "*", effect: "allow" },
    { action: "plugin_get", resource: "*", effect: "ask" },
    { action: "docs_get", resource: "*", effect: "ask" },
    { action: "read", resource: "src/*", effect: "allow" },
    { action: "read", resource: "src/private", effect: "ask" },
    { action: "external_directory", resource: "/private/*", effect: "deny" },
  ]);
  await adapter.turn("worker", "edit");
  await assert.rejects(before("plugin_put"), /denied/);
  await assert.rejects(before("question"), /denied/);
  await assert.rejects(before("read"), /denied/);
  await before("grep");
});

void test("accept steering within the workflow turn but never a later chat reply", async () => {
  const hooks = new Map<string, (event: unknown) => Promise<void>>();
  const user = (id: string) => ({ type: "user", id });
  const reply = (text: string) => ({
    type: "assistant",
    model: role.model,
    finish: "stop",
    content: [{ type: "text", text }],
  });
  const idle = { type: "idle", outcome: "succeeded" };
  const messages = [
    user("task"),
    {
      type: "synthetic",
      metadata: { instruction: { paths: ["/project/lib/AGENTS.md"] } },
    },
    user("steer"),
    reply("draft"),
    idle,
    user("chat"),
    reply("discussion"),
    idle,
  ];
  async function tools() {
    const event = {
      sessionID: "id",
      system: [],
      messages: [],
      tools: { read: {}, edit: {}, question: {}, subagent: {} },
    };
    await hooks.get("context")!(event);
    return Object.keys(event.tools);
  }
  const adapter = await workflowSessions({
    tool,
    event: { async *subscribe() {} },
    permission: { hook: hooks.set.bind(hooks) },
    session: {
      hook: hooks.set.bind(hooks),
      async list() {
        return { data: [], cursor: {} };
      },
      async interrupt() {},
      async update() {},
      async wait() {},
      async prompt() {
        assert.deepEqual(await tools(), [
          "read",
          "edit",
          "question",
          "subagent",
        ]);
        return { id: "task" };
      },
      async context() {
        return messages;
      },
    },
  } as unknown as Parameters<typeof workflowSessions>[0]);
  adapter.restore("id", role);
  assert.deepEqual(await tools(), ["read"]);
  assert.equal(await adapter.turn("id", "write"), "draft");
  assert.deepEqual(await tools(), ["read"]);
  messages.splice(1, 1, { type: "synthetic", id: "unknown" });
  await assert.rejects(adapter.turn("id", "write"), /Unexpected background/);
  messages.splice(1, 1);
  idle.outcome = "interrupted";
  await assert.rejects(adapter.turn("id", "write"), /interrupted/);
  messages.shift();
  await assert.rejects(adapter.turn("id", "write"), /Cannot match/);
});

void test("only workflow sessions and their helpers inherit the role's instruction settings", async () => {
  const hooks = new Map<string, (event: unknown) => Promise<void>>();
  const adapter = await workflowSessions({
    tool,
    permission: { async hook() {} },
    storage: { async get() {} },
    session: {
      hook: hooks.set.bind(hooks),
      async get({ sessionID }: { sessionID: string }) {
        return sessionID === "helper" ? { parentID: "writer" } : {};
      },
    },
  } as unknown as Parameters<typeof workflowSessions>[0]);
  adapter.restore("writer", { ...role, localInstructions: false });
  const nested = {
    role: "user",
    metadata: { instruction: { paths: ["/lib/CLAUDE.md"] } },
  };
  for (const kind of ["context", "compaction", "generate", "title"]) {
    for (const sessionID of ["writer", "helper", "ordinary"]) {
      const event = { sessionID, system: [], messages: [nested], tools: {} };
      await hooks.get(kind)!(event);
      assert.deepEqual(
        event.messages,
        sessionID === "ordinary" ? [nested] : [],
      );
    }
  }
});

void test("match the active turn and each helper round across native compactions", async () => {
  const delivered = {
    type: "session.inbox.delivered",
    data: { inboxID: "task" },
  };
  const compact = { type: "session.compaction.started", id: "evt_new" };
  const idle = { type: "session.execution.succeeded" };
  const checkpoint = { type: "compaction", status: "completed", id: "msg_new" };
  const answer = {
    type: "assistant",
    model: role.model,
    finish: "stop",
    content: [{ type: "text", text: "result" }],
  };
  type Event = { type: string; id?: string; data?: object };
  async function run(events: Event[], tail: object[] = []) {
    const observed: PromiseWithResolvers<void> = Promise.withResolvers();
    let signal: AbortSignal;
    const adapter = await workflowSessions({
      tool,
      permission: { async hook() {} },
      event: {
        async *subscribe(options: { signal: AbortSignal; types: string[] }) {
          signal = options.signal;
          try {
            for (const event of events) {
              if (options.types.includes(event.type))
                yield { ...event, data: { sessionID: "id", ...event.data } };
            }
          } finally {
            observed.resolve();
          }
        },
      },
      session: {
        async hook() {},
        async wait() {},
        async list() {
          return { data: [], cursor: {} };
        },
        async interrupt() {},
        async update() {},
        async prompt() {
          await observed.promise;
          return { id: "task" };
        },
        async context() {
          return [
            checkpoint,
            ...tail,
            answer,
            { type: "idle", outcome: "succeeded" },
          ];
        },
      },
    } as unknown as Parameters<typeof workflowSessions>[0]);
    adapter.restore("id", role);
    try {
      return await adapter.turn("id", "write");
    } finally {
      assert.ok(signal!.aborted);
    }
  }
  assert.equal(await run([delivered, compact]), "result");
  await assert.rejects(run([compact, delivered]), /Cannot match/);
  await assert.rejects(
    run([delivered, { ...compact, id: "evt_old" }]),
    /Cannot match/,
  );
  await assert.rejects(
    run([delivered, { ...compact, data: { sessionID: "other" } }]),
    /Cannot match/,
  );
  await assert.rejects(run([delivered, idle, compact]), /reply was compacted/);
  await assert.rejects(
    run([delivered, { type: "session.execution.interrupted" }, compact]),
    /Cannot match/,
  );

  const launch = (id: string, sessionID = "child") => [
    {
      type: "session.tool.input.started",
      data: { id, name: "subagent" },
    },
    {
      type: "session.tool.success",
      data: { id, metadata: { sessionID } },
    },
  ];
  const delegated = [
    delivered,
    ...launch("call"),
    idle,
    { ...compact, id: "evt_old" },
  ];
  const metadata = { source: "subagent", childID: "child" };
  assert.equal(
    await run([...delegated, compact], [{ type: "synthetic", metadata }]),
    "result",
  );
  await assert.rejects(run([...delegated, compact]), /Missing report/);
  assert.equal(
    await run([
      ...delegated,
      {
        type: "session.inbox.enqueued",
        data: {
          inboxID: "report",
          item: { type: "synthetic", payload: { metadata } },
        },
      },
      { type: "session.inbox.delivered", data: { inboxID: "report" } },
      compact,
    ]),
    "result",
  );

  const report = { type: "synthetic", metadata };
  const finished = { ...idle, data: { sessionID: "child" } };
  const followUp = launch("again");
  const joined = [...delegated, ...followUp, finished, compact];
  assert.equal(await run(joined, [report]), "result");
  await assert.rejects(run(joined, [report, report]), /Unexpected background/);

  const separate = [...delegated, finished, ...followUp, compact];
  await assert.rejects(run(separate, [report]), /Missing report/);
  assert.equal(await run(separate, [report, report]), "result");
  const waiting = { ...answer, content: [{ type: "text", text: "waiting" }] };
  assert.equal(
    await run(separate, [
      report,
      waiting,
      { type: "idle", outcome: "succeeded" },
      report,
    ]),
    "result",
  );
  const concurrent = [...delegated, ...launch("parallel", "other"), compact];
  const other = { ...report, metadata: { ...metadata, childID: "other" } };
  assert.equal(await run(concurrent, [other, report]), "result");
  await assert.rejects(
    run(concurrent, [report, report]),
    /Unexpected background/,
  );
});

void test("delegation is scoped to the node and requires the matching child report", async () => {
  const scope: Scope = {
    prefix: `wf_${randomUUID()}_`,
    locals: {
      explore: {
        name: "explore",
        description: "Bundled helper",
        system: "Inspect.",
        permissions: [],
        mode: "subagent",
      },
    },
    helpers: {
      explore: {
        model: { providerID: "openai", id: "fast", variant: "low" },
        policy: [
          { action: "read", resource: "private", effect: "deny" },
          { action: "edit", resource: "*", effect: "allow" },
        ],
      },
      general: { policy: [] },
    },
  };
  const internal = scope.prefix + "explore";
  const hooks = new Map<string, (event: unknown) => Promise<void>>();
  const idle = { type: "idle", outcome: "succeeded" };
  const reply = (text: string) => ({
    type: "assistant",
    finish: "stop",
    model: role.model,
    content: [{ type: "text", text }],
  });
  const launch = (id: string) => ({
    type: "assistant",
    content: [
      {
        type: "tool",
        id,
        name: "subagent",
        state: { status: "completed", metadata: { sessionID: "child" } },
      },
    ],
  });
  const report = {
    type: "synthetic",
    metadata: { source: "subagent", childID: "child" },
  };
  const messages: unknown[] = [
    { type: "user", id: "task" },
    launch("first"),
    reply("waiting"),
    idle,
  ];
  let waits = 0;
  const permission = async (
    sessionID: string,
    agent: string,
    action = "subagent",
  ) => {
    const event = {
      action,
      sessionID,
      resources: [agent],
      effect: "allow",
    };
    await hooks.get("evaluate")!(event);
    return event.effect;
  };
  const adapter = await workflowSessions({
    tool: { ...tool, hook: hooks.set.bind(hooks) },
    event: { async *subscribe() {} },
    permission: { hook: hooks.set.bind(hooks) },
    storage: { async get() {} },
    session: {
      hook: hooks.set.bind(hooks),
      async update() {},
      async get({ sessionID }: { sessionID: string }) {
        return sessionID === "child" ? { parentID: "id", agent: internal } : {};
      },
      async prompt() {
        assert.equal(await permission("id", "general"), "deny");
        assert.equal(await permission("id", "explore"), "deny");
        assert.equal(await permission("id", internal), "allow");
        assert.equal(await permission("ordinary", internal), "deny");
        assert.equal(
          await permission("id", `wf_${randomUUID()}_explore`),
          "deny",
        );
        assert.equal(await permission("child", internal), "deny");
        assert.equal(await permission("child", "public", "read"), "allow");
        assert.equal(await permission("child", "private", "read"), "deny");
        assert.equal(await permission("child", "other", "read"), "deny");
        const call = async (agent: string, sessionID?: string) => {
          const tool = {
            sessionID: "id",
            tool: "subagent",
            input: { agent, sessionID, model: "openai/wrong" },
          };
          await hooks.get("execute.before")!(tool);
          return tool.input;
        };
        await assert.rejects(call(internal), /denied/);
        await assert.rejects(call("general"), /denied/);
        await assert.rejects(call("explore", "foreign"), /original/);
        assert.deepEqual(await call("explore", "child"), {
          agent: internal,
          sessionID: "child",
          model: "openai/fast#low",
        });
        const subagent = {
          description:
            "Delegate.\n\nAvailable subagents:\n- explore: Native\n- general: Other",
        };
        await hooks.get("context")!({
          sessionID: "id",
          tools: { subagent },
          messages: [],
          system: [],
        });
        assert.equal(
          subagent.description,
          "Delegate.\n\nAvailable subagents:\n- explore: Bundled helper",
        );
        const event = {
          sessionID: "child",
          tools: { subagent: {}, edit: {}, question: {}, read: {} },
          system: [],
          messages: [],
        };
        await hooks.get("context")!(event);
        assert.deepEqual(Object.keys(event.tools), ["read"]);
        return { id: "task" };
      },
      async wait({ sessionID }: { sessionID: string }) {
        if (sessionID !== "child") return;
        if (++waits === 1)
          messages.push(
            launch("follow-up"),
            report,
            reply("still waiting"),
            idle,
          );
        else messages.push(report, reply("verified"), idle);
      },
      async context() {
        return messages;
      },
    },
  } as unknown as Parameters<typeof workflowSessions>[0]);
  adapter.restore("id", { ...role, scope });
  assert.equal(
    await adapter.turn("id", "inspect", undefined, [
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "read", resource: "other", effect: "deny" },
      { action: "subagent", resource: "explore", effect: "allow" },
    ]),
    "verified",
  );
  assert.equal(await permission("id", "explore"), "deny");
  assert.equal(waits, 2);
});
