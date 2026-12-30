import { defined, lookup } from "./lookup.ts";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { render, sender } from "./context.ts";
import type { Action } from "./definition.ts";
import { incoming, select, type Result, type State } from "./engine.ts";
import type { Area } from "./artifacts.ts";
import type { Sessions } from "./sessions.ts";
import type { Visit } from "./store.ts";
import { consultations } from "./consult.ts";
import { IntegrityError } from "./integrity.ts";
import type { Meter } from "./meter.ts";

export type AgentState = State & {
  sessions: Record<string, string>;
  worktreeSessions?: Record<string, Record<string, string>>;
};
export function sessionPool(s: AgentState) {
  if (!s.worktree || s.worktree === "$root") return s.sessions;
  return ((s.worktreeSessions ??= {})[s.worktree] ??= {});
}
type Agent = Extract<Action, { agent: string }>;
const metadata = z.strictObject({
  route: z.string().optional(),
  outputs: z.record(z.string(), z.json()).optional(),
});
function instructions(n: Agent, s: State, area: Area) {
  const routes = Object.entries(n.routes).map(([route, e]) => ({
    route,
    label: e.label,
    to: e.destination ?? e.to,
    outputs: e.outputs,
  }));
  const handoff = s.handoff;
  const message = incoming(s);
  const outputs = Object.keys(area.outputs).filter((k) => {
    const d = lookup(s.workflow.artifacts, k);
    if (d.storage === "workspace") return !d.path;
    return (
      d.storage === "inline" &&
      (n.outputs?.includes(k) === true ||
        routes.some((route) => route.outputs?.includes(k)))
    );
  });
  return [
    `Assignment: ${n.processor?.name ?? s.current}. Workspace access: ${n.workspace}.`,
    s.worktrees
      ? `Worktree: ${s.worktree} (${s.worktrees.driver.name}). Only committed revisions are shared as worktree inputs.`
      : "",
    s.worktrees?.driver.instructions,
    handoff ? `Incoming transition: ${JSON.stringify(handoff)}` : "",
    message ? `Message from ${sender(s)} (${message.sender.node}).` : "",
    `Artifact root: ${area.link}. Use the provided symlink paths, never their resolved targets or older working copies.`,
    `Inputs: ${JSON.stringify(area.inputs)}. Outputs: ${JSON.stringify(area.outputs)}. Schema paths are relative to ${s.workflow.directory}.`,
    `Outputs on all routes: ${JSON.stringify(n.outputs ?? [])}. $response:<target> automatically captures the Markdown body; $response:$message sends it to the destination. Do not write captured outputs yourself.`,
    routes.length
      ? `${routes.length === 1 ? "Automatic route" : "Choose one route by ID"}: ${JSON.stringify(routes)}`
      : "This is the final assignment. Do not select a route.",
    outputs.length
      ? `Put inline values and dynamic workspace locations ({"path":"relative/path"}) in outputs for the selected route only: ${outputs.join(", ")}.`
      : "",
    routes.length > 1 || outputs.length
      ? "Finish with exactly one fenced ```workflow block containing a JSON object with only route and/or outputs as needed. Put all ordinary Markdown before it."
      : "Respond in ordinary Markdown.",
  ]
    .filter(Boolean)
    .join("\n");
}
export async function runAgent(
  n: Agent,
  s: AgentState,
  sessions: Pick<Sessions, "create" | "turn" | "archive">,
  visit: Visit,
  save: () => void,
  signal: AbortSignal,
  area: Area,
  root: string,
  publish: (r: Result) => Promise<void>,
  protection: { verify: () => void; canEdit: (path: string) => boolean },
  meter?: Meter,
) {
  const role = lookup(s.workflow.agents, n.agent);
  const task = render(n.prompt, s, root, area);
  const contract = instructions(n, s, area);
  const pool = sessionPool(s);
  signal.throwIfAborted();
  const id =
    visit.sessionID ??
    pool[n.agent] ??
    (await sessions.create({ ...role, scope: s.workflow.scope }));
  if (role.persistent) pool[n.agent] = id;
  visit.sessionID = id;
  const consult = n.consult.length
    ? consultations(
        n,
        s,
        sessions,
        visit,
        save,
        signal,
        root,
        area.link,
        pool,
        meter,
      )
    : undefined;
  const received = incoming(s);
  const initial = [received ? `From ${sender(s)}:\n${received.text}` : "", task]
    .filter(Boolean)
    .join("\n\n");
  try {
    while (true) {
      const retry = !!visit.admission;
      const newID = () => `msg_${randomBytes(13).toString("hex")}`;
      visit.admission ??= newID();
      save();
      const dialogue = visit.repair ? undefined : received;
      const human = !!dialogue?.sender.human && !dialogue.transformedBy;
      const message = human ? dialogue.text : (visit.repair?.prompt ?? initial);
      const description = dialogue
        ? `${sender(s)} · ${dialogue.sender.node} #${dialogue.sender.visit}\n${dialogue.text}`
        : `Workflow · ${s.current}\n${message}`;
      const text = await sessions.turn(id, message, signal, n.policy, {
        id: visit.admission,
        meter,
        description,
        contract: human ? `${contract}\nCurrent task: ${task}` : contract,
        human,
        retry: retry
          ? () => {
              visit.admission = newID();
              save();
              return visit.admission;
            }
          : undefined,
        visit: visit.id,
        metadataOnly: visit.repair?.body !== undefined,
        canEdit: protection.canEdit,
        consult,
        workspace: n.workspace,
        root,
        artifacts: area.link,
        source: dialogue?.id,
      });
      signal.throwIfAborted();
      const marker = /^```workflow[ \t]*\r?$/m.exec(text);
      const body =
        visit.repair?.body ??
        (marker ? text.slice(0, marker.index).trimEnd() : text);
      let parsed = false;
      try {
        const block =
          marker &&
          /^```workflow[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(
            text.slice(marker.index),
          );
        if (marker && !block) throw Error("Malformed workflow trailer");
        const result = {
          ...metadata.parse(
            block ? JSON.parse(defined(block[1], "trailer body")) : {},
          ),
          message: body,
        };
        select(n, result);
        parsed = true;
        await publish(result);
        delete visit.repair;
        return result;
      } catch (e) {
        signal.throwIfAborted();
        if (e instanceof IntegrityError) throw e;
        protection.verify();
        delete visit.admission;
        (visit.warnings ??= []).push(String(e));
        if (visit.warnings.length > n.retries) throw e;
        const metadataOnly = !parsed && !!body.trim();
        visit.repair = {
          prompt: `Workflow validation failed: ${String(e)}\n${metadataOnly ? "The response body is saved. Return ONLY the corrected workflow trailer. Do not use tools." : "Correct the invalid outputs and return the complete result. Do not repeat completed work."}`,
          body: metadataOnly ? body : undefined,
        };
      }
    }
  } finally {
    await consult?.drain();
    if (!role.persistent && !signal.aborted) await sessions.archive(id);
  }
}
