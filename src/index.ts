import { validators } from "./types.ts";
import { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { workflows, loadSettings, loadWorkflow } from "./definition.ts";
import { toolIDs } from "./permissions.ts";
import { api } from "./rpc.ts";
import { runner } from "./runner.ts";
import { workflowSessions } from "./sessions.ts";
import { workflowRegistry } from "./registry.ts";
import { registerConsult } from "./consult.ts";

type Location = {
  sessions: Awaited<ReturnType<typeof workflowSessions>>;
  runner: ReturnType<typeof runner>;
};
// Each location loads its own copy of this module, but hooks must run in the session's location.
const server = globalThis as typeof globalThis & {
  choralymLocations?: Map<string, Location>;
  choralymLoading?: Map<string, string>;
};
const locations = (server.choralymLocations ??= new Map());
const loading = (server.choralymLoading ??= new Map());

async function participants(ctx: Plugin.Context, directory: string) {
  if (!locations.has(directory)) {
    // On 2.4.1 session creation alone doesn't load destination plugins. Command dispatch does.
    const name = `choralym-init-${crypto.randomUUID()}`;
    loading.set(directory, name);
    let session;
    try {
      session = await ctx.session.create({ location: { directory } });
      await ctx.session.command({ sessionID: session.id, name, text: "" });
    } finally {
      loading.delete(directory);
      if (session) await ctx.session.remove({ sessionID: session.id });
    }
  }
  const target = locations.get(directory);
  if (!target) throw Error(`Workflow plugin unavailable in ${directory}`);
  return target.sessions;
}

function pending(id: string) {
  for (const entry of locations.values()) {
    const gate = entry.runner.pending(id);
    if (gate) return gate;
  }
  return undefined;
}

export default Plugin.define({
  id: "choralym",
  async setup(ctx) {
    const root = ctx.location.directory;
    const discover = () => workflows(root, ctx.location.project.directory);
    async function load(name: string) {
      const settings = loadSettings();
      const workflow = loadWorkflow(
        discover(),
        name,
        settings,
        (await ctx.agent.list()).data,
      );
      return { workflow, drivers: settings.worktree_drivers };
    }
    const sessions = await workflowSessions(
      ctx,
      await workflowRegistry(ctx),
      pending,
    );
    await registerConsult(ctx, sessions);
    const driver: ReturnType<typeof runner> = runner(
      root,
      sessions,
      undefined,
      changed,
      (directory) => participants(ctx, directory),
    );
    function changed(id: string) {
      void registration.events
        .emit("changed", { directory: root, id })
        .catch(() => undefined);
    }
    const registration = await ctx.rpc.register(api, {
      async validate({ name }, context) {
        try {
          const { workflow } = await load(name);
          await validators(workflow, true);
          return workflow.name;
        } catch (e) {
          return context.error("failed", String(e), {});
        }
      },
      list() {
        return Promise.resolve([...discover().keys()].sort());
      },
      async tools() {
        return toolIDs(await ctx.tool.list()).sort();
      },
      runs() {
        return Promise.resolve(driver.list());
      },
      status({ id }) {
        return Promise.resolve(driver.status(id) ?? null);
      },
      async run(input, context) {
        try {
          const command =
            input.action === "start"
              ? { ...input, ...(await load(input.name)) }
              : input;
          return await driver.execute(command);
        } catch (error) {
          return context.error("failed", String(error), {});
        }
      },
    });
    const empty = z.strictObject({});
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "present_decision",
        description:
          "When discussion is settled, show the pending workflow decision to the user. Only the user can choose a route.",
        options: { codemode: false },
        input: z.toJSONSchema(empty),
        async execute(input, context) {
          empty.parse(input);
          const gate = pending(context.sessionID);
          if (!gate) throw Error("No pending decision in this session");
          await registration.events.emit("present", {
            revision: gate.revision,
            runID: gate.id,
            id: crypto.randomUUID(),
          });
          return {
            content:
              "Requested the decision form. End this turn and let the user choose.",
          };
        },
      });
    });
    const name = loading.get(root);
    if (name) {
      const registration = await ctx.command.transform((editor) =>
        editor.add({
          name,
          description: "Initialize workflow worktree",
          execute: async () => registration.dispose(),
        }),
      );
    }
    locations.set(root, { sessions, runner: driver });
    return async () => {
      if (locations.get(root)?.runner === driver) locations.delete(root);
      await driver.shutdown();
    };
  },
});
