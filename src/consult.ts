import { lookup } from "./lookup.ts";
import { randomBytes } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import type { AgentState } from "./agent.ts";
import type { Action } from "./definition.ts";
import type { Sessions } from "./sessions.ts";
import type { Consultation, Visit } from "./store.ts";
import type { Meter } from "./meter.ts";

const request = z.strictObject({
  agent: z.string().min(1),
  message: z.string().min(1),
});

export async function registerConsult(ctx: Plugin.Context, sessions: Sessions) {
  await ctx.tool.transform((editor) => {
    editor.add({
      name: "consult",
      description: "Ask a workflow agent for advice and wait for its reply.",
      options: { codemode: false },
      input: z.toJSONSchema(request),
      async execute(input, context) {
        const { agent, message } = request.parse(input);
        if (!message.trim()) throw Error("Empty consultation message");
        return {
          content: await sessions.consult(
            context.sessionID,
            agent,
            message,
            context.signal,
          ),
        };
      },
    });
  });
}

export function consultations(
  node: Extract<Action, { agent: string }>,
  state: AgentState,
  sessions: Pick<Sessions, "create" | "turn" | "archive">,
  visit: Visit,
  save: () => void,
  signal: AbortSignal,
  root: string,
  artifacts: string,
  pool: Record<string, string>,
  meter?: Meter,
) {
  const { agents, scope } = state.workflow;
  const pending = new Map<string, Promise<string>>();
  const source = `${node.agent} (${node.processor?.name ?? state.current} #${state.visits[state.current]})`;
  async function ask(agent: string, message: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const role = lookup(agents, agent);
    await meter?.consult(agent);
    signal.throwIfAborted();
    const record: Consultation = { agent, message };
    (visit.consultations ??= []).push(record);
    try {
      const id = pool[agent] ?? (await sessions.create({ ...role, scope }));
      if (role.persistent) pool[agent] = id;
      record.sessionID = id;
      save();
      const text = `Consultation from ${source}:\n${message}`;
      const workspace = node.workspace === "none" ? "none" : "read";
      const reply = await sessions.turn(id, text, signal, role.policy, {
        id: `msg_${randomBytes(13).toString("hex")}`,
        description: text,
        meter,
        consultant: agent,
        visit: visit.id,
        workspace,
        root,
        artifacts,
        requesterPolicy: node.policy,
        contract: [
          `Answer ${source} in ordinary Markdown. Give advice only. Do not select a route or publish outputs.`,
          `Requester's managed working directory (read-only): ${artifacts}`,
          workspace === "none"
            ? "No project access."
            : `Project directory (read-only): ${root}`,
        ].join("\n"),
      });
      signal.throwIfAborted();
      if (!reply.trim()) throw Error(`Empty consultation reply from ${agent}`);
      record.reply = reply;
      return reply;
    } catch (error) {
      record.error = String(error);
      throw error;
    } finally {
      save();
      if (!role.persistent && record.sessionID)
        await sessions.archive(record.sessionID);
    }
  }
  return {
    targets: node.consult.map((id) => lookup(agents, id)),
    send(agent: string, message: string, toolSignal: AbortSignal) {
      if (!node.consult.includes(agent) || agent === node.agent)
        throw Error(`Workflow denied consultation: ${agent}`);
      const combined = AbortSignal.any([signal, toolSignal]);
      const previous = pending.get(agent);
      const start = () => ask(agent, message, combined);
      const result = previous ? previous.then(start, start) : start();
      pending.set(agent, result);
      return result;
    },
    async drain() {
      await Promise.allSettled(pending.values());
    },
  };
}
