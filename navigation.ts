import type { Status } from "./runner.ts";

export type Snapshot = NonNullable<Status>;

export function activity(run: Snapshot, sessionID: string) {
  const visit = run.history.at(-1);
  if (
    (run.status === "running" || run.status === "budget") &&
    visit?.node === run.node &&
    !visit.route
  ) {
    if (visit.sessionID === sessionID) return "Assignment";
    if (
      visit.consultations?.some(
        (call) => call.sessionID === sessionID && !call.reply && !call.error,
      )
    )
      return "Consultation";
  }
  return "Discussion";
}

export function conversations(run: Snapshot) {
  const byNode = new Map(run.nodes.map(({ name, agent }) => [name, agent]));
  const sessions = new Map<string, string>();
  for (const { node, sessionID, discussion, consultations } of run.history) {
    if (discussion) sessions.set(discussion.sessionID, discussion.agent);
    const agent = byNode.get(node);
    if (agent && sessionID) sessions.set(sessionID, agent);
    for (const call of consultations ?? [])
      if (call.sessionID) sessions.set(call.sessionID, call.agent);
  }
  if (run.discussion)
    sessions.set(run.discussion.sessionID, run.discussion.agent);
  return sessions;
}

export function runLabel(run: Snapshot) {
  return `${run.name} #${run.id.slice(0, 8)}`;
}
export function sessionTree(run: Snapshot, id: string) {
  if (run.discussion?.sessionID === id) return run.worktree ?? undefined;
  return run.history.find(
    (v) =>
      v.sessionID === id ||
      v.discussion?.sessionID === id ||
      v.consultations?.some((c) => c.sessionID === id),
  )?.worktree;
}

export function unfinished(run: Snapshot) {
  return !["success", "failure", "cancelled"].includes(run.status);
}

export function runOption(run: Snapshot) {
  const updated = new Date(run.updated).toLocaleString(undefined, {
    dateStyle: "short",
    timeStyle: "short",
  });
  return {
    title: `${runLabel(run)} · ${run.node}`,
    footer: `${run.status} · ${updated}`,
    value: run.id,
  };
}

export function reopenTabs(run: Snapshot) {
  const sessions = conversations(run);
  const focus =
    run.discussion?.sessionID ??
    run.history.findLast((visit) => visit.sessionID)?.sessionID ??
    [...sessions.keys()].at(-1);
  if (!focus) return [];
  return [
    { id: focus, focus: true },
    ...newTabs(undefined, run)
      .filter((tab) => tab.id !== focus)
      .map(({ id }) => ({ id, focus: false })),
  ];
}

export function newTabs(previous: Status, run: Snapshot) {
  const known =
    previous?.id === run.id
      ? conversations(previous)
      : new Map<string, string>();
  const key = (id: string, agent: string) =>
    JSON.stringify([agent, sessionTree(run, id)]);
  const seen = new Set([...known].map(([id, agent]) => key(id, agent)));
  const tabs = [];
  for (const [id, agent] of conversations(run)) {
    if (seen.has(key(id, agent))) continue;
    const focus = !seen.size;
    if (focus || run.agents.find((a) => a.name === agent)?.tab)
      tabs.push({ id, focus });
    seen.add(key(id, agent));
  }
  return tabs;
}
