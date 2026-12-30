import { defined, lookup } from "./lookup.ts";
import { randomUUID } from "node:crypto";
import { render } from "./context.ts";
import { destinations, contract, sends, executionTree } from "./graph.ts";
import { isDeepStrictEqual } from "node:util";
import { selectDriver, worktrees, type Drivers } from "./worktrees.ts";
import { outputNames, repository } from "./artifacts.ts";
import { editPolicy, workspaceGuard } from "./workspace.ts";
import { validators, type Validate } from "./types.ts";
import { runScript } from "./actions.ts";
import { runAgent, sessionPool } from "./agent.ts";
import {
  incoming,
  discussionAgent,
  start,
  current,
  select,
  move,
  type Result,
  answer,
  type Answer,
} from "./engine.ts";
import type { Workflow } from "./definition.ts";
import type { Sessions } from "./sessions.ts";
import { store, type Run, type Visit } from "./store.ts";
import { meter } from "./meter.ts";
import { counts } from "./usage.ts";
import { extend, gate } from "./budget.ts";

type Command =
  | { action: "extend"; id: string; revision: string; amount: number | null }
  | { action: "start"; workflow: Workflow; drivers?: Drivers | undefined }
  | {
      action: "resume" | "retry" | "pause" | "cancel" | "cleanup";
      id: string;
      revision: string;
    }
  | { action: "answer"; id: string; revision: string; answer: Answer };

function done(run: Run) {
  return run.cancelled === true || "end" in current(run);
}

export function runner(
  root: string,
  sessions: Sessions,
  base?: string,
  changed: (id: string) => void = () => undefined,
  at?: (directory: string) => Promise<Sessions>,
) {
  const files = store(root, base);
  const discussions = new Map<string, string>();
  for (const run of files.list()) {
    if (run.gate?.discussion && !done(run))
      discussions.set(run.gate.discussion.sessionID, run.id);
  }
  let active:
    | {
        run: Run;
        controller: AbortController;
        task: Promise<void>;
        suspension: ReturnType<typeof gate>;
      }
    | undefined;

  async function location(directory: string) {
    const target = directory === root ? sessions : await at?.(directory);
    if (!target) throw Error(`Missing session provider for ${directory}`);
    return target;
  }

  async function reopen(run: Run) {
    const { worktree: key, worktrees: state } = run;
    if (!state || !key || key === "$root") return sessions;
    const driver = worktrees(
      root,
      files.worktrees(run.id),
      run.id,
      state.driver,
    );
    return location(await driver.open(state, key));
  }

  function restore(run: Run, target: Sessions) {
    const roles = new Map(
      Object.entries(sessionPool(run)).map(([name, id]) => [id, name]),
    );
    for (const visit of run.history ?? []) {
      if (visit.worktree !== run.worktree) continue;
      for (const call of visit.consultations ?? [])
        if (call.sessionID) roles.set(call.sessionID, call.agent);
      if (visit.discussion)
        roles.set(visit.discussion.sessionID, visit.discussion.agent);
      const node = lookup(run.workflow.nodes, visit.node);
      if (visit.sessionID && "agent" in node)
        roles.set(visit.sessionID, node.agent);
    }
    if (run.gate?.discussion)
      roles.set(run.gate.discussion.sessionID, run.gate.discussion.agent);
    for (const [id, name] of roles)
      target.restore(id, {
        ...lookup(run.workflow.agents, name),
        scope: run.workflow.scope,
      });
  }
  function snapshot(run: Run) {
    const node = current(run);
    const info = {
      id: run.id,
      updated: run.updated,
      discussion: run.gate?.discussion ?? null,
      history: run.history ?? [],
      accounts: run.usage?.accounts ?? {},
      models: run.usage?.models ?? {},
      worktree: run.worktree ?? null,
      driver: run.worktrees?.driver.name ?? null,
      worktrees: Object.fromEntries(
        Object.entries(run.worktrees?.trees ?? {}).map(([key, tree]) => [
          key,
          tree.path,
        ]),
      ),
      revisions: Object.fromEntries(
        Object.entries(run.bindings).flatMap(([key, b]) =>
          b.revision
            ? [[key, { version: b.version, revision: b.revision }]]
            : [],
        ),
      ),
      published: Object.fromEntries(
        Object.entries(run.bindings).flatMap(([k, b]) =>
          b.path ? [[k, b.snapshot ?? b.path] as const] : [],
        ),
      ),
      nodes: Object.entries(run.workflow.nodes).map(([name, node]) => ({
        name,
        agent: "agent" in node ? node.agent : null,
      })),
      agents: Object.values(run.workflow.agents).map(
        ({ name, tab, model, color }) => ({
          name,
          tab,
          model,
          ...(color && { color }),
        }),
      ),
      name: run.workflow.name,
      node: run.current,
      revision: run.revision,
      artifacts: files.artifacts(run.id),
    };
    if (run.cancelled) return { ...info, status: "cancelled" as const };
    if ("end" in node)
      return {
        ...info,
        status: node.end,
        message: node.message,
      };
    if (run.block)
      return {
        ...info,
        status: "budget" as const,
        block: run.block,
        live: active?.run.id === run.id,
        message: `Budget exhausted: ${run.block.scope} · ${run.block.metric}`,
      };
    if (run.paused)
      return {
        ...info,
        status: "paused" as const,
        retry: !!run.pending,
        message: run.pending ?? run.gate?.message ?? "",
      };
    if ("human" in node && run.gate)
      return {
        ...info,
        status: "waiting" as const,
        message: run.gate.message,
        choices: Object.entries(node.routes).map(([value, edge]) => ({
          value,
          label: edge.label ?? value,
          text: !!edge.input,
        })),
      };
    if (active?.run.id === run.id)
      return { ...info, status: "running" as const };
    if (run.pending)
      return { ...info, status: "interrupted" as const, message: run.pending };
    return { ...info, status: "ready" as const };
  }

  function status(id: string) {
    const run = files.read(id);
    if (run) return snapshot(run);
    return undefined;
  }

  function list() {
    return files.list().map(snapshot);
  }

  function pending(sessionID: string) {
    const id = discussions.get(sessionID);
    if (!id) return;
    const gate = status(id);
    if (gate?.status === "waiting" && gate.discussion?.sessionID === sessionID)
      return gate;
    return undefined;
  }

  async function drive(
    run: Run,
    signal: AbortSignal,
    validate: Validate,
    suspension: ReturnType<typeof gate>,
    resume?: Visit,
  ) {
    const state = run.worktrees;
    const driver =
      state && worktrees(root, files.worktrees(run.id), run.id, state.driver);
    const opened = new Map<string, string>([["$root", root]]);
    async function open(key: string) {
      let directory = opened.get(key);
      if (!directory) {
        if (!driver) throw Error(`Missing worktree driver for ${key}`);
        directory = await driver.open(state, key);
        opened.set(key, directory);
        files.save(run);
        changed(run.id);
      }
      const repo = repository(
        directory,
        files.artifacts(run.id),
        run.workflow.artifacts,
        validate,
        state && { name: key, driver: state.driver.name },
      );
      return { repo, directory };
    }
    const restored = new Set<Sessions>();
    async function participants(directory: string) {
      const target = await location(directory);
      if (!restored.has(target)) {
        restore(run, target);
        restored.add(target);
      }
      return target;
    }
    const stopped = () => signal.aborted;
    while (!run.cancelled) {
      const node = current(run);
      if ("end" in node || stopped()) return;
      if (run.gate) return;
      const save = () => {
        files.save(run);
        changed(run.id);
      };
      const clock = meter(run, save, suspension, signal);
      const stats = resume?.usage ?? counts();
      if (!clock.enter(stats, !!run.pending)) return;
      const key = executionTree(node, run.worktree ?? "$root");
      if (state) run.worktree = key;
      if ("human" in node) {
        const agent = discussionAgent(run, node);
        try {
          const { repo, directory } = await open(key);
          if (signal.aborted) return;
          repo.materialize(run.bindings, node.inputs);
          const from = incoming(run);
          const message = [
            from && `${from.sender.agent ?? from.sender.node}: ${from.text}`,
            render(node.human.message, run, directory),
          ]
            .filter(Boolean)
            .join("\n\n");
          if (!Object.keys(node.routes).length)
            run.outcome = { end: "success", message };
          else run.gate = { message, usage: stats };
          if (agent && run.gate) {
            const target = await participants(directory);
            const pool = sessionPool(run);
            const role = lookup(run.workflow.agents, agent);
            const last = run.history?.findLast((v) => {
              const origin = lookup(run.workflow.nodes, v.node);
              return (
                v.worktree === run.worktree &&
                v.sessionID &&
                "agent" in origin &&
                origin.agent === agent
              );
            });
            const sessionID =
              pool[agent] ??
              last?.sessionID ??
              (await target.create({ ...role, scope: run.workflow.scope }));
            if (role.persistent) pool[agent] = sessionID;
            run.gate.discussion = { agent, sessionID };
            discussions.set(sessionID, run.id);
          }
        } catch (error) {
          run.outcome = { end: "failure", message: String(error) };
        }
        clock.tick();
        files.save(run);
        return;
      }
      run.pending = `Interrupted at ${run.current}. Check for side effects before retrying.`;
      const visit: Visit = resume ?? {
        node: run.current,
        worktree: run.worktree,
        id: randomUUID(),
        handoff: run.handoff,
        dialogue: run.dialogue,
      };
      if (!resume) (run.history ??= []).push(visit);
      visit.usage = stats;
      resume = undefined;
      delete visit.error;
      files.save(run);
      changed(run.id);
      const heartbeat = setInterval(() => {
        if (!run.block && !signal.aborted) {
          clock.tick();
          files.persist(run);
        }
      }, 5000);
      try {
        const { repo, directory } = await open(key);
        signal.throwIfAborted();
        if (!run.baseline) repo.materialize(run.bindings, node.inputs);
        const writes = destinations(node);
        const guard = workspaceGuard(
          directory,
          run.workflow.artifacts,
          run.bindings,
          writes,
          outputNames(node),
        );
        const baseline = run.baseline?.workspace ?? guard.capture();
        if (run.baseline) guard.verify(baseline);
        const owner =
          "agent" in node
            ? `agent-${Buffer.from(JSON.stringify([key, node.agent])).toString("base64url")}`
            : `script-${visit.id}`;
        const area = repo.prepare(
          run.bindings,
          visit.id,
          owner,
          node.inputs,
          writes,
          run.baseline?.visit,
        );
        run.baseline = { workspace: baseline, visit: visit.id };
        files.save(run);
        const verify = () => {
          guard.verify(baseline);
          area.verifyInputs();
        };
        let bindings = run.bindings;
        const publish = async (result: Result) => {
          const edge = select(node, result);
          const selected = contract(node, edge);
          guard.verify(baseline, selected, result.outputs);
          if (sends(node, edge) && !result.message?.trim())
            throw Error("Missing $response:$message body");
          bindings = await area.publish(
            selected,
            result.outputs ?? {},
            result.message ?? "",
          );
        };
        let result: Result;
        if ("run" in node) {
          const script = await runScript(
            node,
            run,
            directory,
            area,
            visit.id,
            run.id,
            1,
            signal,
          ).catch((error: unknown) => {
            if (!signal.aborted) verify();
            throw error;
          });
          result = script;
          visit.output = script.stdout;
          visit.log = script.log;
          await publish(result);
        } else
          result = await runAgent(
            node,
            run,
            await participants(directory),
            visit,
            save,
            signal,
            area,
            directory,
            publish,
            {
              verify,
              canEdit: editPolicy(
                directory,
                node.workspace,
                files.stateDir,
                Object.entries(state?.trees ?? {})
                  .filter(([name]) => name !== key)
                  .map(([, tree]) => tree.path),
                area,
                guard.canEdit,
              ),
            },
            clock,
          );
        signal.throwIfAborted();
        if (driver && key !== "$root" && node.workspace === "write") {
          const revision = await driver.publish(key, lookup(state.trees, key));
          signal.throwIfAborted();
          const previous = bindings[key];
          if (!isDeepStrictEqual(previous?.revision, revision))
            bindings[key] = { revision, version: (previous?.version ?? 0) + 1 };
        }
        run.bindings = bindings;
        visit.versions = Object.fromEntries(
          Object.entries(bindings).map(([k, b]) => [k, b.version]),
        );
        const edge = select(node, result);
        visit.route = result.route ?? Object.keys(node.routes)[0];
        visit.label = edge.label;
        move(run, edge, result);
        delete run.pending;
        delete run.baseline;
      } catch (error) {
        visit.error = String(error);
        if (!signal.aborted) {
          run.outcome = {
            end: "failure",
            message: `${run.current}: ${String(error)}\nVisit: ${visit.id}`,
          };
          delete run.pending;
        }
      } finally {
        clearInterval(heartbeat);
      }
      clock.tick();
      files.save(run);
      if (run.pending) return;
    }
  }

  async function execute(command: Command) {
    const id = command.action === "start" ? randomUUID() : command.id;
    const stop = command.action === "pause" || command.action === "cancel";
    if (
      active &&
      (stop || command.action === "extend") &&
      active.run.id === id
    ) {
      if (
        command.revision !== active.run.revision ||
        active.controller.signal.aborted
      )
        throw Error("Stale workflow command");
      if (command.action === "extend") {
        extend(active.run, command.amount);
        files.save(active.run);
        active.suspension.release();
        changed(id);
        return defined(status(id), "workflow checkpoint");
      }
      active.controller.abort(command.action);
      await active.task;
      return defined(status(id), "workflow checkpoint");
    }
    if (active && !stop)
      throw Error(
        `Workflow ${active.run.workflow.name} #${active.run.id.slice(0, 8)} is already running. Use /choralym pause first.`,
      );
    const change = () => files.exclusive(() => apply(command, id), id);
    return stop ? change() : files.exclusive(change);
  }

  async function apply(command: Command, id: string) {
    let run: Run;
    let validate: Validate;
    let resume: Visit | undefined;
    if (command.action === "start") {
      validate = await validators(command.workflow, true);
      const initial = start(command.workflow);
      if (
        Object.values(command.workflow.artifacts).some(
          (a) => a.type === "worktree",
        )
      ) {
        const driver = selectDriver(root, command.drivers);
        initial.worktrees = await worktrees(
          root,
          files.worktrees(id),
          id,
          driver,
        ).initialize();
        initial.worktree = "$root";
      }
      run = await files.create(
        { ...initial, sessions: {} },
        (base) =>
          repository(
            root,
            base,
            command.workflow.artifacts,
            validate,
            initial.worktrees && {
              name: "$root",
              driver: initial.worktrees.driver.name,
            },
          ).initialize(),
        id,
      );
    } else {
      const saved = files.read(id);
      if (command.revision !== saved?.revision)
        throw new Error("Stale or missing workflow decision");
      run = saved;
      if (command.action === "cleanup") {
        const state = run.worktrees;
        if (!done(run) || !state)
          throw Error("Cleanup requires a finished workflow with worktrees");
        const driver = worktrees(root, files.worktrees(id), id, state.driver);
        for (const key of Object.keys(state.trees)) {
          await driver.remove(state, key);
          files.save(run);
          changed(id);
        }
        return snapshot(run);
      }
      if (done(run)) throw new Error("Stale or missing workflow decision");
      if (command.action === "extend") {
        extend(run, command.amount);
        files.save(run);
        changed(id);
        return snapshot(run);
      }
      if (run.block && command.action !== "cancel")
        throw Error("Extend the exhausted budget before resuming");
      if (command.action === "pause") {
        if (run.paused || run.pending)
          throw Error("Workflow is already stopped");
        run.paused = true;
        files.save(run);
        changed(id);
        return snapshot(run);
      }
      if (run.paused && command.action === "answer")
        throw Error("Resume the paused workflow first");
      if (command.action === "resume" && run.gate?.discussion)
        restore(run, await reopen(run));
      if (run.pending) {
        if (command.action !== "retry" && command.action !== "cancel")
          throw new Error(
            "Interrupted step requires explicit retry or cancellation",
          );
        const node = current(run);
        const visit = run.history?.at(-1);
        if (visit) {
          if ("agent" in node && command.action === "retry") resume = visit;
          visit.error = run.pending;
          if (visit.sessionID) {
            const target = await reopen(run);
            restore(run, target);
            for (const call of visit.consultations ?? []) {
              if (!call.sessionID || call.reply || call.error) continue;
              await target.interrupt(call.sessionID);
              if (!lookup(run.workflow.agents, call.agent).persistent)
                await target.archive(call.sessionID);
              call.error = run.pending;
            }
            await target.interrupt(visit.sessionID);
            if (
              "agent" in node &&
              !resume &&
              !lookup(run.workflow.agents, node.agent).persistent
            )
              await target.archive(visit.sessionID);
          }
        }
      } else if (command.action === "retry")
        throw new Error("No interrupted step");
      if (command.action === "cancel") {
        run.cancelled = true;
        files.save(run);
        changed(id);
        return snapshot(run);
      }
      validate = await validators(run.workflow);
      if (run.paused) {
        delete run.paused;
        files.save(run);
      }
      if (command.action === "answer") {
        if (!run.gate) throw Error("No pending decision");
        const node = run.current;
        const task = lookup(run.workflow.nodes, node);
        const edge = answer(run, command.answer);
        const id = randomUUID();
        const outputs = contract(task, edge);
        if (outputs.outputs.some((k) => k !== "$response:$message")) {
          const area = repository(
            root,
            files.artifacts(run.id),
            run.workflow.artifacts,
            validate,
          ).prepare(run.bindings, id, `human-${id}`, [], destinations(task));
          run.bindings = await area.publish(
            outputs,
            {},
            defined(command.answer.text, "answer"),
          );
        }
        (run.history ??= []).push({
          node,
          worktree: run.worktree,
          id,
          route: command.answer.choice,
          label: edge.label,
          handoff: run.handoff,
          dialogue: run.dialogue,
          output: command.answer.text,
          discussion: run.gate.discussion,
          usage: run.gate.usage,
        });
        delete run.gate;
        move(run, edge, {
          route: command.answer.choice,
          message: command.answer.text,
        });
        files.save(run);
      }
    }
    const controller = new AbortController();
    const suspension = gate(run, controller.signal, () => {
      files.save(run);
      changed(id);
    });
    const task = Promise.resolve().then(async () => {
      await drive(run, controller.signal, validate, suspension, resume);
      const reason: unknown = controller.signal.reason;
      if (!done(run) && (reason === "pause" || reason === "cancel")) {
        if (reason === "pause") run.paused = true;
        else run.cancelled = true;
        files.save(run);
      }
    });
    active = { run, controller, task, suspension };
    try {
      await task;
    } finally {
      active = undefined;
      changed(id);
    }
    return defined(status(id), "workflow checkpoint");
  }

  async function shutdown() {
    active?.controller.abort("shutdown");
    await active?.task;
  }
  return { status, list, pending, execute, shutdown };
}

export type Status = ReturnType<ReturnType<typeof runner>["status"]>;
