import type { Plugin } from "@opencode/plugin";
import { agentID, type Scope } from "./roles.ts";

export async function workflowRegistry(ctx: Plugin.Context) {
  const scopes = new Map<string, Scope>();
  const chats = new Map<string, Scope>();
  const active = new Map<string, number>();

  // Register before OpenCode applies global and project rules, even for runs started later.
  await ctx.agent.transform((editor) => {
    for (const scope of scopes.values()) {
      for (const definition of Object.values(scope.locals)) {
        const { name, disabled, hidden, permissions, request, ...fields } =
          definition;
        if (disabled) continue;
        editor.update(agentID(scope, name), (agent) => {
          Object.assign(agent, fields, { name, hidden: true });
          if (request) Object.assign(agent.request, structuredClone(request));
        });
      }
    }
  });

  async function activate(scope?: Scope) {
    if (!scope || !Object.keys(scope.locals).length) return;
    if (!scopes.has(scope.prefix)) {
      scopes.set(scope.prefix, scope);
      await ctx.agent.reload();
    }
  }
  async function release(scope?: Scope) {
    if (!scope || active.has(scope.prefix)) return;
    for (const chat of chats.values()) if (chat.prefix === scope.prefix) return;
    if (scopes.delete(scope.prefix)) await ctx.agent.reload();
  }

  async function chat(sessionID: string, scope?: Scope) {
    if (!scope || !Object.keys(scope.locals).length || chats.has(sessionID))
      return;
    chats.set(sessionID, scope);
    await activate(scope);
    void untilIdle(sessionID, scope);
  }
  async function untilIdle(sessionID: string, scope: Scope) {
    try {
      for await (const event of ctx.event.subscribe({
        types: [
          "session.execution.succeeded",
          "session.execution.interrupted",
          "session.execution.failed",
        ],
      }))
        if (event.data.sessionID === sessionID) break;
    } finally {
      chats.delete(sessionID);
      await release(scope);
    }
  }

  return {
    chat,
    async start(scope?: Scope) {
      if (scope) active.set(scope.prefix, (active.get(scope.prefix) ?? 0) + 1);
      await activate(scope);
    },
    async stop(scope?: Scope) {
      if (!scope) return;
      const count = active.get(scope.prefix) ?? 0;
      if (count > 1) {
        active.set(scope.prefix, count - 1);
        return;
      }
      active.delete(scope.prefix);
      await release(scope);
    },
  };
}

export type Registry = Awaited<ReturnType<typeof workflowRegistry>>;
