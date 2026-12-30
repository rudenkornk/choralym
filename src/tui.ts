import { Plugin } from "@opencode/plugin/tui";
import { TextRenderable } from "@opentui/core";
import { defined, lookup } from "./lookup.ts";
import { api, type Command } from "./rpc.ts";
import { permissionName, resources } from "./permissions.ts";
import {
  newTabs,
  reopenTabs,
  runLabel,
  runOption,
  unfinished,
  type Snapshot,
} from "./navigation.ts";
import { inspect, sessions, workflowView } from "./view.tsx";
import { ask, decision, dismiss } from "./approval.ts";
import { duration } from "./budget.ts";
import { quantity, statistics } from "./statistics.ts";

function openTabs(ctx: Plugin.Context, tabs: ReturnType<typeof newTabs>) {
  for (const { id, focus } of tabs) {
    if (focus) ctx.ui.router.navigate({ type: "session", sessionID: id });
    else ctx.ui.tabs.open(id);
  }
}

function monitor(ctx: Plugin.Context, view: ReturnType<typeof workflowView>) {
  const client = ctx.client.rpc(api);
  const options = { location: ctx.location ?? ctx.data.location.default() };
  const states = new Map<string, { run: Snapshot; version: number }>();
  const following = new Set<Command>();
  let generation = 0;
  const opening = new Set<string>();

  async function show(
    gate: Extract<Snapshot, { status: "waiting" }>,
    resume: boolean,
    id?: string,
  ) {
    if (opening.has(gate.revision)) return;
    opening.add(gate.revision);
    try {
      await ask(ctx, gate, resume, id);
    } finally {
      opening.delete(gate.revision);
    }
  }

  function display(state: Snapshot, version: number, open: boolean) {
    const saved = states.get(state.id);
    if (saved && saved.version > version) return;
    const previous = saved?.run;
    states.set(state.id, { run: state, version });
    if (
      previous?.revision === state.revision &&
      previous.status === state.status
    )
      return;
    if (
      previous?.status === "waiting" &&
      previous.revision !== state.revision &&
      previous.discussion
    )
      void dismiss(ctx, previous).catch(() => undefined);
    if (open) openTabs(ctx, newTabs(previous, state));
    if (state.status === "budget" && previous?.status !== "budget")
      ctx.ui.toast.show({
        variant: "warning",
        message: `${state.message}. Use /choralym budget to extend.`,
        duration: 8000,
      });
    view.update(state);
  }

  async function send(command: Command) {
    const advance = !["pause", "cancel", "cleanup"].includes(command.action);
    if (advance) following.add(command);
    try {
      const state = await client.run(command, options);
      display(state, ++generation, advance);
      return state;
    } finally {
      following.delete(command);
    }
  }

  async function runs() {
    const version = ++generation;
    for (const state of await client.runs({}, options))
      display(state, version, false);
    return [...states.values()]
      .map(({ run }) => run)
      .sort((a, b) => b.updated - a.updated);
  }
  async function refresh(id: string) {
    const version = ++generation;
    const state = await client.status({ id }, options);
    if (!state) return;
    const previous = states.get(id)?.run;
    const open = [...following].some((command) =>
      command.action === "start"
        ? !previous || previous.status === "running"
        : command.id === id,
    );
    display(state, version, open);
    return states.get(id)?.run;
  }
  const stop = client.events.on("changed", ({ data }) => {
    if (data.directory === options.location.directory)
      void refresh(data.id).catch(() => undefined);
  });
  const stopPresent = client.events.on("present", ({ data }) => {
    const previous = states.get(data.runID)?.run;
    if (previous?.status === "waiting" && previous.revision === data.revision)
      void show(previous, false, data.id).catch(() => {
        ctx.ui.toast.show({
          message: "Could not open the decision. Use /choralym resume.",
        });
      });
  });
  void runs().catch(() => undefined);
  return {
    send,
    show,
    runs,
    refresh,
    stop() {
      stop();
      stopPresent();
    },
    current: view.visible,
    list: () => client.list({}, options),
    validate: (name: string) => client.validate({ name }, options),
    tools: () => client.tools({}, options),
  };
}

async function chooseWorkflow(
  ctx: Plugin.Context,
  client: ReturnType<typeof monitor>,
  verb: string,
  args?: string,
) {
  const browse = verb === "list";
  const name = browse ? "" : verb === "new" ? args : verb;
  const matches = (id: string) =>
    !name || id === name || id === `local:${name}` || id === `global:${name}`;
  const runs = verb === "new" ? [] : await client.runs();
  const candidates = browse
    ? runs
    : runs.filter((r) => unfinished(r) && matches(r.name));
  if (!browse && candidates.length === 1) return candidates[0];
  if (!browse && !candidates.length && name) return name;

  const definitions = (await client.list()).filter(matches);
  const local = definitions.filter((id) => id.startsWith("local:"));
  const choices = !browse && local.length ? local : definitions;
  if (!choices.length && !candidates.length) {
    await ctx.ui.dialog.alert({
      title: "Workflows",
      message: "No local or global workflows found.",
    });
    return;
  }
  const picker = browse || candidates.length > 0;
  if (!picker && choices.length === 1) return choices[0];
  const selected = await ctx.ui.dialog.select({
    title: picker ? "Workflows" : "Start workflow",
    options: [
      ...candidates.map(runOption),
      ...choices.map((id) => ({
        title: picker ? `+ ${id}` : id,
        footer: picker ? "New run" : "",
        value: id,
      })),
    ],
  });
  if (!selected || choices.includes(selected)) return selected;
  return client.refresh(selected);
}

async function extension(
  ctx: Plugin.Context,
  state: Extract<Snapshot, { status: "budget" }>,
) {
  const { metric, scope } = state.block;
  const { used, limits } = lookup(state.accounts, scope);
  const cap = defined(limits[metric], metric);
  const choice = await ctx.ui.dialog.select({
    title: `${state.message} · ${quantity(metric, used[metric])}/${quantity(metric, cap)}`,
    options: [
      ...[25, 50, 100].map((p) => {
        const amount = Math.ceil(used[metric] - cap + (cap * p) / 100);
        return {
          title: `Extend to ${quantity(metric, cap + amount)}`,
          footer: `${p}% more after usage`,
          value: String(amount),
        };
      }),
      { title: "Add custom amount", value: "custom" },
      { title: "Remove limit for this run", value: "remove" },
      { title: "Leave suspended", value: "leave" },
    ],
  });
  if (!choice || choice === "leave") return;
  if (choice === "remove") return null;
  if (choice !== "custom") return Number(choice);
  const text = await ctx.ui.dialog.prompt({
    title: `Add ${metric} to ${scope}`,
    placeholder: metric === "time" ? "15m" : "Positive integer",
  });
  if (!text) return;
  const amount =
    metric === "time" ? duration.safeParse(text).data : Number(text);
  if (
    !amount ||
    amount < 1 ||
    !Number.isSafeInteger(amount) ||
    cap + amount <= used[metric]
  )
    throw Error(
      "Enter a positive amount that covers the overrun and leaves room to continue.",
    );
  return amount;
}

async function run(
  ctx: Plugin.Context,
  client: ReturnType<typeof monitor>,
  input: string,
) {
  const { dialog, toast } = ctx.ui;
  const title = "Workflows";
  const { send } = client;
  async function reopen(state: Snapshot) {
    if (
      state.status !== "waiting" ||
      !state.discussion ||
      !state.worktree ||
      state.worktree === "$root"
    )
      return state;
    return send({ action: "resume", id: state.id, revision: state.revision });
  }
  const [verb = "", args, extra] = input.trim().split(/\s+/);
  if (extra || (args && verb !== "validate" && verb !== "new"))
    throw Error(
      "Usage: /choralym [name], /choralym new [name] or /choralym validate <name>",
    );
  if (verb === "validate") {
    if (!args) throw Error("Usage: /choralym validate <name>");
    toast.show({ message: `Valid workflow: ${await client.validate(args)}` });
    return;
  }
  if (verb === "tools") {
    const ids = await client.tools();
    await dialog.select({
      title: "Tool permissions · resource",
      options: ids.map((id) => {
        const action = permissionName(id);
        const resource = resources.get(action) ?? "";
        return {
          title: id,
          footer:
            action === "question"
              ? "→ interactive"
              : action === id
                ? resource
                : `→ ${action} / ${resource}`,
          value: id,
        };
      }),
    });
    return;
  }
  if (
    ![
      "status",
      "budget",
      "resume",
      "pause",
      "cancel",
      "sessions",
      "history",
      "cleanup",
    ].includes(verb)
  ) {
    const selected = await chooseWorkflow(ctx, client, verb, args);
    if (!selected) return;
    if (typeof selected !== "string") {
      const state = await reopen(selected);
      openTabs(ctx, reopenTabs(state));
      return present(ctx, client, state, "open");
    }
    toast.show({ message: `Starting ${selected}…` });
    return present(
      ctx,
      client,
      await send({ action: "start", name: selected }),
      "start",
    );
  }
  const route = ctx.ui.router.current();
  const runs = await client.runs();
  const owner = route.type === "session" && client.current(route.sessionID);
  const candidates =
    verb === "cleanup"
      ? runs.filter((r) => !unfinished(r) && Object.keys(r.worktrees).length)
      : ["resume", "pause", "cancel"].includes(verb)
        ? runs.filter(unfinished)
        : runs;
  let state =
    (owner ? runs.find((s) => s.id === owner.id) : undefined) ?? candidates[0];
  if (!state)
    return dialog.alert({ title, message: "No matching workflow runs here." });
  if (!owner && candidates.length > 1) {
    const selected = await dialog.select({
      title: "Select workflow run",
      options: candidates.map(runOption),
    });
    if (!selected) return;
    const latest = await client.refresh(selected);
    if (!latest) return;
    state = latest;
  }
  if (verb === "sessions") return sessions(ctx, state);
  if (verb === "history") return inspect(ctx, state);
  if (verb === "budget" || verb === "resume") {
    if (state.status === "budget") {
      const amount = await extension(ctx, state);
      if (amount === undefined) return;
      state = await send({
        action: "extend",
        id: state.id,
        revision: state.revision,
        amount,
      });
      if (state.status === "running") return;
    } else if (verb === "budget")
      return dialog.alert({
        title: runLabel(state),
        message: statistics(state),
      });
  }
  const { id, revision } = state;
  if (verb === "cleanup") {
    const paths = Object.values(state.worktrees);
    if (unfinished(state) || !paths.length)
      throw Error("Cleanup requires a finished run with remaining worktrees.");
    if (
      !(await dialog.confirm({
        title: `Remove worktrees for ${runLabel(state)}?`,
        message: `${paths.join("\n")}\n\nKeep the run history and published artifacts. Save any local work first.`,
        label: { confirm: "Remove", cancel: "Keep" },
      }))
    )
      return;
    state = await send({ action: "cleanup", id, revision });
  }
  if ((verb === "cancel" || verb === "pause") && unfinished(state))
    state = await send({ action: verb, id, revision });
  if (verb === "resume" || verb === "budget") {
    if (
      state.status === "interrupted" ||
      (state.status === "paused" && state.retry)
    ) {
      const retry = await dialog.confirm({
        title: `Retry ${state.node}?`,
        message: `${runLabel(state)}\n${state.message}\n\nCheck for partial changes first. Retrying repeats the step.`,
        label: { confirm: "Retry", cancel: "Leave paused" },
      });
      if (!retry) return;
      openTabs(ctx, reopenTabs(state));
      state = await send({ action: "retry", id, revision });
    } else if (state.status === "waiting") {
      state = await reopen(state);
    } else if (state.status === "ready" || state.status === "paused") {
      openTabs(ctx, reopenTabs(state));
      state = await send({ action: "resume", id, revision });
    }
  }
  await present(ctx, client, state, verb);
}

async function present(
  ctx: Plugin.Context,
  client: ReturnType<typeof monitor>,
  state: Snapshot,
  verb: string,
) {
  const { dialog } = ctx.ui;
  while (state.status === "waiting" && verb !== "status") {
    if (state.discussion)
      return client.show(state, verb === "resume" || verb === "open");
    const heading = `${runLabel(state)}: ${state.node}`;
    const gate = state;
    await dialog.alert({ title: heading, message: state.message });
    const choice = await dialog.select({
      title: heading,
      options: [
        { title: "Leave waiting", value: "" },
        ...gate.choices.map(({ value, label }) => ({ title: label, value })),
      ],
    });
    if (!choice) return;
    const route = gate.choices.find((r) => r.value === choice);
    if (!route) return;
    const text = route.text
      ? await dialog.prompt({ title: route.label })
      : undefined;
    if (route.text && !text?.trim()) return;
    const next = await client.send({
      action: "answer",
      id: gate.id,
      revision: gate.revision,
      answer: text ? { choice, text } : { choice },
    });
    state = next;
    verb = "answer";
  }
  if (
    (state.status === "paused" || state.status === "cancelled") &&
    ["start", "resume", "answer"].includes(verb)
  )
    return;
  const details = "message" in state ? state.message : "";
  const paths = Object.entries(state.published).map(
    ([key, path]) => `${key}: ${path}`,
  );
  await dialog.alert({
    title: `${state.name}: ${state.status} #${state.id.slice(0, 8)}`,
    message: [
      `${state.node}\n${details}`,
      ...(state.driver
        ? [
            `Worktree: ${state.worktree} (${state.driver})`,
            ...Object.entries(state.worktrees).map(
              ([name, path]) => `${name}: ${path}`,
            ),
            ...Object.entries(state.revisions).map(
              ([name, b]) =>
                `${name} v${b.version}: ${JSON.stringify(b.revision)}`,
            ),
          ]
        : []),
      ...(["paused", "interrupted", "ready", "budget"].includes(state.status)
        ? ["Continue with /choralym resume."]
        : []),
      `Artifacts: ${state.artifacts}`,
      ...paths,
      ...(verb === "status" || state.status === "budget"
        ? [statistics(state)]
        : []),
    ].join("\n\n"),
  });
}

export default Plugin.define({
  id: "choralym.tui",
  setup(ctx) {
    const client = monitor(ctx, workflowView(ctx));
    const removeRenderer = ctx.markdown.registerCodeBlockRenderer(
      "workflow",
      (block, render) => {
        const route = ctx.ui.router.current();
        const run = route.type === "session" && client.current(route.sessionID);
        if (block.closed && route.type === "session" && run) {
          try {
            const result: unknown = JSON.parse(block.text);
            if (
              result &&
              typeof result === "object" &&
              "route" in result &&
              typeof result.route === "string" &&
              Object.keys(result).length === 1
            )
              return new TextRenderable(ctx.renderer, {
                content: `→ Workflow · ${run.history.findLast((v) => v.sessionID === route.sessionID && v.route === result.route)?.label ?? result.route}`,
                fg: ctx.theme.text.muted,
              });
          } catch {
            return render.defaultRender();
          }
        }
        return render.defaultRender();
      },
    );
    const report = (error: unknown) =>
      ctx.ui.dialog.alert({
        title: "Workflow error",
        message:
          error && typeof error === "object" && "message" in error
            ? String(error.message)
            : error === undefined
              ? String(error)
              : JSON.stringify(error),
      });
    const stop = ctx.data.on("form.replied", ({ data }) => {
      const gate = client.current(data.sessionID);
      if (gate?.status !== "waiting") return;
      const answer = decision(gate, data);
      if (!answer) return;
      if ("discuss" in answer) {
        // Multiple clients can observe the same form reply. Reuse one inbox ID.
        void ctx.client.session
          .prompt({
            sessionID: data.sessionID,
            text: answer.discuss,
            id: `msg_${data.id.slice(-36).replaceAll("-", "").slice(0, 26)}`,
          })
          .catch(report);
        return;
      }
      void client
        .send({
          action: "answer",
          id: gate.id,
          revision: gate.revision,
          answer,
        })
        .then((state) => present(ctx, client, state, "answer"))
        .catch(report);
    });
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "choralym.manage",
          title: "Manage workflows",
          palette: true,
          slash: { name: "choralym", arguments: true },
          async run(input) {
            await run(ctx, client, input ?? "").catch(report);
          },
        },
      ],
    }));
    return () => {
      removeRenderer();
      stop();
      client.stop();
    };
  },
});
