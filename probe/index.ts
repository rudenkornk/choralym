import { Plugin } from "@opencode/plugin";
import { requestResult } from "./result.ts";
import { workflowSessions, type Role } from "../src/sessions.ts";
import { probe } from "./rpc.ts";

const instructions = `Return an object with just one key, "marker". Its value is the workflow marker supplied in this conversation,
or null if none was supplied. Use only this conversation. Do not use tools.`;

const persistent: Role = {
  name: "build",
  globalInstructions: false,
  localInstructions: true,
  model: { providerID: "openai", id: "gpt-6-astra-fast", variant: "low" },
  policy: [{ action: "*", resource: "*", effect: "deny" }],
};

const isolated: Role = {
  name: "build",
  globalInstructions: false,
  localInstructions: true,
  model: { providerID: "openai", id: "gpt-6-luna-fast", variant: "medium" },
  policy: [{ action: "*", resource: "*", effect: "deny" }],
};

function check(result: unknown, expected: string | null) {
  if (
    !result ||
    typeof result !== "object" ||
    Object.keys(result).length !== 1 ||
    !("marker" in result) ||
    result.marker !== expected
  ) {
    throw new Error("Incorrect workflow marker");
  }
}

export default Plugin.define({
  id: "choralym-probe",
  async setup(ctx) {
    const sessions = await workflowSessions(ctx);
    const pending = new Map<string, string>();
    const recall =
      'Report the workflow marker as a JSON object with one field "marker" (string or null).';
    const ask = (sessionID: string, prompt: string) =>
      requestResult(
        (text) => sessions.turn(sessionID, text),
        `${instructions}\n${prompt}`,
      );
    await ctx.rpc.register(probe, {
      async start(_, context) {
        const marker = crypto.randomUUID();
        let sessionID: string | undefined;
        try {
          sessionID = await sessions.create(persistent);
          const result = await ask(
            sessionID,
            `The workflow marker is "${marker}". ${recall}`,
          );
          check(result, marker);
          pending.set(sessionID, marker);
          return sessionID;
        } catch (error) {
          if (sessionID) await sessions.remove(sessionID);
          return context.error("failed", String(error), {});
        }
      },
      async finish(input, context) {
        const { sessionID, approve } = input as {
          sessionID: string;
          approve: boolean;
        };
        const marker = pending.get(sessionID);
        if (!marker)
          return context.error(
            "failed",
            "No pending probe for this session",
            {},
          );
        pending.delete(sessionID);
        try {
          if (!approve) return "Cancelled";
          const result = await requestResult(
            (text) => sessions.once(isolated, text),
            `${instructions}\n${recall}`,
          );
          check(result, null);
          check(await ask(sessionID, recall), marker);
          return "Passed: only the original session recalled the marker.";
        } catch (error) {
          return context.error("failed", String(error), {});
        } finally {
          await sessions.remove(sessionID);
        }
      },
    });
  },
});
