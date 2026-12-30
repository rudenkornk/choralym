import type { Plugin } from "@opencode/plugin/tui";
import type { BoxRenderable } from "@opentui/core";
import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import {
  activity,
  conversations,
  runLabel,
  sessionTree,
  type Snapshot,
} from "./navigation.ts";
import { approvalPrefix } from "./approval.ts";
import { summary } from "./statistics.ts";

type Context = Plugin.Context;

const selectors = new Set([
  "agent.list",
  "agent.cycle",
  "agent.cycle.reverse",
  "model.list",
  "model.cycle_recent",
  "model.cycle_recent_reverse",
  "model.cycle_favorite",
  "model.cycle_favorite_reverse",
  "variant.list",
  "variant.cycle",
  "speed.list",
  "speed.cycle",
]);

const markers: Partial<Record<Snapshot["status"], string>> = {
  waiting: "◉",
  budget: "⚠",
  paused: "Ⅱ",
  ready: "○",
  success: "✓",
  failure: "×",
  cancelled: "×",
  interrupted: "!",
};

function composerLine(ctx: Context, run: Snapshot, sessionID: string) {
  const name = conversations(run).get(sessionID);
  const agent = run.agents.find((entry) => entry.name === name);
  if (!agent) return null;
  const { model } = agent;
  const tree = sessionTree(run, sessionID);
  const title =
    agent.name.charAt(0).toUpperCase() +
    agent.name.slice(1) +
    (tree ? ` @ ${tree}` : "");
  const [width, setWidth] = createSignal(0);
  const padding = () => (width() < 44 ? 1 : 2);
  const { text, categorical } = ctx.theme;
  const index = Array.from(agent.name).reduce(
    (hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0,
    0,
  );
  const color =
    agent.color ?? categorical[index % categorical.length]?.[400] ?? text.base;
  const mode = activity(run, sessionID);
  const feedback = text.feedback;
  const modeColor = {
    Assignment: feedback.success.base,
    Consultation: ctx.themeMode === "dark" ? "#CBA6F7" : "#8839EF",
    Discussion: feedback.info.base,
  }[mode];
  const pending = [
    "waiting",
    "interrupted",
    "ready",
    "paused",
    "budget",
  ].includes(run.status);
  const statusColor = pending
    ? feedback.warning.base
    : run.status === "running" || run.status === "success"
      ? feedback.success.base
      : feedback.error.base;
  const details = createMemo(() => {
    const label =
      ctx.data.location.model
        .list(ctx.location)
        ?.find((m) => m.providerID === model.providerID && m.id === model.id)
        ?.name ?? model.id;
    const modelText = ` · ${label}${model.variant ? ` · ${model.variant}` : ""}`;
    const path = `${run.name} / ${run.node}`;
    const spare =
      width() - Bun.stringWidth(`┃ ${title} · ${mode}  ●`) - padding() * 2;
    const size = Bun.stringWidth(modelText);
    const showModel = spare >= size;
    const remaining = spare - (showModel ? size : 0);
    return {
      model: showModel ? modelText : "",
      path: remaining >= Bun.stringWidth(path) + 1 ? `${path} ` : "",
    };
  });
  return (
    <box
      height={1}
      width="100%"
      flexDirection="row"
      paddingRight={padding()}
      onSizeChange={function (this: BoxRenderable) {
        const size = this.width;
        queueMicrotask(() => setWidth(size));
      }}
      onMouseDown={() =>
        ctx.keymap.dispatch("choralym.manage", pending ? "resume" : "status")
      }
    >
      <text fg={color} flexShrink={0}>{`┃${" ".repeat(padding())} `}</text>
      <text fg={color} wrapMode="none" truncate flexShrink={1}>
        <strong>{title}</strong>
      </text>
      <text fg={text.muted} flexShrink={0}>{`${details().model} · `}</text>
      <text fg={modeColor} flexShrink={0}>
        {mode}
      </text>
      <box flexGrow={1} />
      <Show when={details().path}>
        <text fg={text.muted} flexShrink={0}>
          {details().path}
        </text>
      </Show>
      <text fg={statusColor} flexShrink={0}>
        {markers[run.status] ?? "●"}
      </text>
    </box>
  );
}

export async function inspect(ctx: Context, run: Snapshot, node?: string) {
  const visits = run.history.filter((v) => !node || v.node === node);
  if (!visits.length) return;
  const visit =
    visits.length === 1
      ? visits[0]
      : await ctx.ui.dialog.select({
          title: `${runLabel(run)} · ${node ?? "History"}`,
          options: visits
            .map((value, i) => ({
              title: `${i + 1}. ${value.node}${value.worktree ? ` @ ${value.worktree}` : ""}`,
              description:
                (value.usage && summary(value.usage).split("\n")[0]) ?? "",
              footer: value.error
                ? "failed"
                : `${value.label ?? value.route ?? ""}${value.warnings?.length ? ` ⚠ ${value.warnings.length}` : ""}`,
              value,
            }))
            .reverse(),
        });
  if (!visit) return;
  const usage = visit.usage && summary(visit.usage);
  if (visit.warnings?.length)
    await ctx.ui.dialog.alert({
      title: `${visit.node} · Output validation`,
      message: visit.warnings.join("\n\n"),
    });
  if (visit.sessionID) {
    if (visit.consultations?.length) {
      const selected = await ctx.ui.dialog.select({
        title: `${visit.node} · Consultations`,
        options: [
          { title: "Open requester session", value: "session" },
          ...(usage ? [{ title: "Visit usage", value: "usage" }] : []),
          ...visit.consultations.map((call, i) => ({
            title: `${i + 1}. ${call.agent}`,
            description: call.message.replace(/\s+/g, " ").slice(0, 100),
            footer: call.error ? "failed" : call.reply ? "answered" : "pending",
            value: String(i),
          })),
        ],
      });
      if (!selected) return;
      if (selected === "usage" && usage)
        return ctx.ui.dialog.alert({
          title: `${visit.node} · Usage`,
          message: usage,
        });
      if (selected !== "session") {
        const call = visit.consultations[Number(selected)];
        if (!call) return;
        await ctx.ui.dialog.alert({
          title: `${visit.node} → ${call.agent}`,
          message: `${call.message}\n\n${call.error ?? call.reply ?? "Waiting for a reply…"}`,
        });
        return;
      }
    } else if (usage) ctx.ui.toast.show({ message: usage });
    ctx.ui.router.navigate({ type: "session", sessionID: visit.sessionID });
    return;
  }
  await ctx.ui.dialog.alert({
    title: visit.node,
    message:
      [
        usage,
        visit.error,
        visit.route && `→ ${visit.route}`,
        visit.output,
        visit.log,
      ]
        .filter(Boolean)
        .join("\n\n") || run.status,
  });
}

export async function sessions(ctx: Context, run: Snapshot, name?: string) {
  const entries = [...conversations(run)].filter(
    ([, agent]) => !name || agent === name,
  );
  if (!entries.length) {
    ctx.ui.toast.show({ message: "No sessions yet." });
    return;
  }
  const sessionID =
    entries.length === 1
      ? entries[0]?.[0]
      : await ctx.ui.dialog.select({
          title: `${runLabel(run)} · Sessions`,
          options: entries.map(([value, agent], i) => ({
            title: `${i + 1}. ${agent}`,
            footer: sessionTree(run, value) ?? "",
            value,
          })),
        });
  if (sessionID) ctx.ui.router.navigate({ type: "session", sessionID });
}

export function workflowView(ctx: Context) {
  const [owners, setOwners] = createSignal(new Map<string, Snapshot>());
  const visible = (id: string) => owners().get(id);
  function update(run: Snapshot) {
    const ids = conversations(run);
    if (!ids.size) return;
    setOwners((previous) => {
      const next = new Map(previous);
      for (const id of ids.keys()) next.set(id, run);
      return next;
    });
  }
  const command = (input: string) =>
    ctx.keymap.dispatch("choralym.manage", input);
  ctx.keymap.layer(() => {
    const route = ctx.ui.router.current();
    if (route.type !== "session" || !visible(route.sessionID)) return {};
    // Override commands, not keys: Tab still belongs to completion when its menu is open.
    // Reading the command list reactively would make this layer depend on itself.
    const commands = untrack(() => ctx.keymap.commands());
    return {
      mode: "global",
      priority: 1,
      commands: commands
        .filter(({ id }) => id && selectors.has(id))
        .map((command) => ({
          ...command,
          bind: false as const,
          run() {
            ctx.ui.toast.show({
              message: "This workflow sets the agent and model.",
              duration: 1800,
            });
          },
        })),
    };
  });
  const { text } = ctx.theme;
  ctx.ui.slot({
    prepend: "sidebar.content",
    render: (input) => (
      <Show when={visible(input.sessionID)} keyed>
        {(run) => (
          <box flexDirection="column" marginBottom={1}>
            <text fg={text.base} onMouseDown={() => command("status")}>
              <strong>
                {runLabel(run)} · {run.status}
              </strong>
            </text>
            <For each={run.nodes}>
              {({ name, agent }) => {
                const visits = run.history.filter((v) => v.node === name);
                const current = name === run.node;
                const warnings = visits.reduce(
                  (count, v) => count + (v.warnings?.length ?? 0),
                  0,
                );
                const icon = current
                  ? (markers[run.status] ?? "●")
                  : visits.length
                    ? "✓"
                    : "○";
                return (
                  <text
                    fg={current ? text.base : text.muted}
                    onMouseDown={() => {
                      if (
                        current &&
                        (run.status === "waiting" || run.status === "budget")
                      )
                        command("resume");
                      else void inspect(ctx, run, name);
                    }}
                  >
                    {`${icon} ${name}${visits.length > 1 ? ` ×${visits.length}` : ""}${agent ? ` · ${agent}` : ""}${warnings ? ` ⚠ ${warnings}` : ""}`}
                  </text>
                );
              }}
            </For>
            <box marginTop={1}>
              <text fg={text.base} onMouseDown={() => command("sessions")}>
                <strong>Agents</strong>
              </text>
              <For each={run.agents}>
                {({ name }) => {
                  const ids = [...conversations(run)].filter(
                    ([, agent]) => agent === name,
                  );
                  const selected = ids.some(([id]) => id === input.sessionID);
                  return (
                    <text
                      fg={ids.length ? text.base : text.muted}
                      onMouseDown={() => void sessions(ctx, run, name)}
                    >
                      {`${selected ? "▸" : " "} ${name}${ids.length > 1 ? ` (${ids.length})` : ""}`}
                      {ids.some(
                        ([id]) => ctx.data.session.status(id) === "running",
                      )
                        ? " ●"
                        : ""}
                    </text>
                  );
                }}
              </For>
            </box>
            <text fg={text.muted} onMouseDown={() => command("history")}>
              Visit history
            </text>
            <Show when={run.accounts.workflow}>
              {(row) => (
                <text
                  fg={
                    run.status === "budget"
                      ? text.feedback.warning.base
                      : text.muted
                  }
                  onMouseDown={() => command("budget")}
                >
                  {run.status === "budget" ? `${run.message}\n` : ""}
                  {summary(row().used, row().limits)}
                </text>
              )}
            </Show>
          </box>
        )}
      </Show>
    ),
  });
  ctx.ui.slot({
    append: "session.composer.top",
    render: (input) => (
      <Show when={visible(input.sessionID)} keyed>
        {(run) => {
          const open = () =>
            run.status === "waiting" &&
            ctx.data.session.form
              .list(input.sessionID, ctx.location)
              ?.some((form) => form.id.startsWith(approvalPrefix(run)));
          return (
            <Show when={!open()}>
              {composerLine(ctx, run, input.sessionID)}
            </Show>
          );
        }}
      </Show>
    ),
  });
  return { update, visible };
}
