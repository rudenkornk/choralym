import type { Plugin } from "@opencode/plugin/tui";
import type { Snapshot } from "./navigation.ts";
import type { Answer } from "./engine.ts";

type Gate = Extract<Snapshot, { status: "waiting" }>;
type Context = Plugin.Context;
export function approvalPrefix(gate: Gate) {
  return `frm_choralym_${gate.revision}_`;
}

// OpenCode returns a free-text answer and a selected option in the same string field.
export function decision(
  gate: Gate,
  reply: { id: string; sessionID: string; answer: Record<string, unknown> },
): Answer | { discuss: string } | undefined {
  if (
    !reply.id.startsWith(approvalPrefix(gate)) ||
    gate.discussion?.sessionID !== reply.sessionID
  )
    return;
  const value = reply.answer.choice;
  if (typeof value !== "string" || !value.trim()) return;
  const route = gate.choices.find((r) => value === `${reply.id}:${r.value}`);
  if (!route) return { discuss: value };
  if (!route.text) return { choice: route.value };
  const text = reply.answer[`text_${route.value}`];
  if (typeof text === "string" && text.trim())
    return { choice: route.value, text };
  return undefined;
}
async function pending(ctx: Context, gate: Gate) {
  const directory = gate.worktree && gate.worktrees[gate.worktree];
  const { data } = await ctx.client.form.list({
    location: directory
      ? { directory }
      : (ctx.location ?? ctx.data.location.default()),
  });
  return data.find((f) => f.id.startsWith(approvalPrefix(gate)));
}
export async function dismiss(ctx: Context, gate: Gate) {
  const form = await pending(ctx, gate);
  if (form)
    await ctx.client.session.form.cancel({
      sessionID: form.sessionID,
      formID: form.id,
    });
}
export async function ask(
  ctx: Context,
  gate: Gate,
  resume: boolean,
  request: string = crypto.randomUUID(),
) {
  if (!gate.discussion) return;
  const { sessionID } = gate.discussion;
  const current = ctx.ui.router.current();
  if (current.type !== "session" || current.sessionID !== sessionID) {
    if (resume) ctx.ui.router.navigate({ type: "session", sessionID });
    else
      ctx.ui.toast.show({
        message: `${gate.name}: awaiting your decision · /choralym resume`,
      });
  }
  if (await pending(ctx, gate)) return;
  const id = approvalPrefix(gate) + request;
  const options = gate.choices.map((r) => ({
    value: `${id}:${r.value}`,
    label: r.label,
  }));
  const prompts = gate.choices
    .filter((r) => r.text)
    .map(
      (r) =>
        ({
          type: "string",
          key: `text_${r.value}`,
          title: r.label,
          required: true,
          minLength: 1,
          when: [{ key: "choice", op: "eq", value: `${id}:${r.value}` }],
        }) as const,
    );
  await ctx.client.session.form.create({
    sessionID,
    id,
    title: `${gate.name} · ${gate.node}`,
    fields: [
      {
        type: "string",
        key: "choice",
        title: gate.message,
        required: true,
        custom: true,
        options,
      },
      ...prompts,
    ],
  });
}
