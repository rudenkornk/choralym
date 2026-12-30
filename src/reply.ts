import { defined } from "./lookup.ts";
import type { Plugin } from "@opencode/plugin";
import { isNestedInstruction } from "./instructions.ts";

type Messages = Awaited<ReturnType<Plugin.Context["session"]["context"]>>;

type Marker =
  | { type: "user"; id: string }
  | { type: "delegated"; id: unknown; callID: string }
  | {
      type: "synthetic";
      id?: string;
      metadata?: Record<string, unknown> | undefined;
    }
  | { type: "boundary" };

export function trackTurn(
  ctx: Plugin.Context,
  sessionID: string,
  delegation: boolean,
) {
  const controller = new AbortController();
  const markers: Marker[] = [];
  const joined = new Set<string>();
  let checkpoint: { id: string; length: number } | undefined;

  // session.context() starts at the latest compaction. Keep only the turn boundaries
  // and helper IDs needed to match a reply if the prompt drops out of that window.
  async function observe() {
    const synthetic = new Map<string, Marker>();
    const helpers = new Set<string>();
    const running = new Set<string>();
    for await (const event of ctx.event.subscribe({
      signal: controller.signal,
      types: [
        "session.inbox.enqueued",
        "session.inbox.delivered",
        "session.synthetic",
        "session.tool.input.started",
        "session.tool.success",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.compaction.started",
      ],
    })) {
      if (event.data.sessionID !== sessionID) {
        if (
          event.type === "session.execution.succeeded" ||
          event.type === "session.execution.failed" ||
          event.type === "session.execution.interrupted"
        )
          running.delete(event.data.sessionID);
        continue;
      }
      switch (event.type) {
        case "session.inbox.enqueued": {
          const { item, inboxID } = event.data;
          if (item.type === "synthetic")
            synthetic.set(inboxID, {
              type: "synthetic",
              id: inboxID,
              metadata: item.payload.metadata,
            });
          break;
        }
        case "session.inbox.delivered": {
          const id = event.data.inboxID;
          markers.push(synthetic.get(id) ?? { type: "user", id });
          synthetic.delete(id);
          break;
        }
        case "session.synthetic":
          markers.push({ type: "synthetic", metadata: event.data.metadata });
          break;
        case "session.tool.input.started":
          if (delegation && event.data.name === "subagent")
            helpers.add(event.data.id);
          break;
        case "session.tool.success": {
          const callID = event.data.id;
          if (!helpers.delete(callID)) break;
          const id = event.data.metadata?.sessionID;
          // A follow-up joins a running child, but can start a new round before
          // the parent receives the previous round's report.
          if (typeof id === "string") {
            if (running.has(id)) joined.add(callID);
            running.add(id);
          }
          markers.push({ type: "delegated", id, callID });
          break;
        }
        case "session.execution.succeeded":
          markers.push({ type: "boundary" });
          break;
        case "session.execution.failed":
        case "session.execution.interrupted":
          return;
        case "session.compaction.started":
          // OpenCode derives the compaction message ID from the start event ID.
          checkpoint = {
            id: event.id.replace(/^evt_/, "msg_"),
            length: markers.length,
          };
          break;
      }
    }
  }

  void observe().catch(() => {
    checkpoint = undefined;
  });
  return {
    async reply(promptID: string) {
      const context = await ctx.session.context({ sessionID });
      const first = context[0];
      const messages =
        first?.type === "compaction" &&
        first.status === "completed" &&
        checkpoint?.id === first.id
          ? [...markers.slice(0, checkpoint.length), ...context]
          : context;
      return workflowReply(messages, promptID, delegation, joined);
    },
    close: () => controller.abort(),
  };
}

function workflowReply(
  messages: readonly (Messages[number] | Marker)[],
  promptID: string,
  delegation: boolean,
  joined: ReadonlySet<string>,
) {
  const start = messages.findIndex(
    (m) =>
      (m.type === "user" ||
        (m.type === "synthetic" && m.metadata?.source === "workflow")) &&
      m.id === promptID,
  );
  if (start < 0) throw new Error(`Cannot match workflow prompt ${promptID}`);
  const pending = new Map<string, { callID: string; reports: number }>();
  function delegated(id: unknown, callID: string) {
    if (typeof id !== "string") throw new Error("Missing delegated session ID");
    if (joined.has(callID)) return;
    pending.set(id, { callID, reports: (pending.get(id)?.reports ?? 0) + 1 });
  }
  for (let i = start + 1; i < messages.length; i++) {
    const message = defined(messages[i], "message");
    if (message.type === "boundary" && !pending.size)
      throw new Error(
        `Workflow reply was compacted before it could be read: ${promptID}`,
      );
    if (message.type === "delegated") delegated(message.id, message.callID);
    if (message.type === "assistant" && delegation) {
      for (const part of message.content) {
        if (
          part.type !== "tool" ||
          part.name !== "subagent" ||
          part.state.status !== "completed"
        )
          continue;
        delegated(part.state.metadata?.sessionID, part.id);
      }
    }
    if (message.type === "synthetic") {
      if (isNestedInstruction(message.metadata)) continue;
      const id = message.metadata?.childID;
      const child = typeof id === "string" && pending.get(id);
      if (message.metadata?.source !== "subagent" || !child)
        throw new Error(`Unexpected background message after ${promptID}`);
      if (--child.reports === 0) pending.delete(id);
    }
    if (message.type !== "idle") continue;
    if (message.outcome !== "succeeded")
      throw new Error(
        `Workflow turn ${message.outcome}: ${message.error?.message ?? promptID}`,
      );
    if (!pending.size) {
      const reply = defined(messages[i - 1], "reply");
      if (reply.type !== "assistant" || reply.finish !== "stop")
        throw new Error(`Unexpected response for ${promptID}`);
      return { reply };
    }
  }
  if (!pending.size) throw new Error(`Missing idle marker for ${promptID}`);
  return { pending };
}
