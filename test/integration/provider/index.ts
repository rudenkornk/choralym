import { Model, Plugin, Provider } from "@opencode/plugin";

export default Plugin.define({
  id: "scripted-provider",
  async setup(ctx) {
    const providerID = Provider.ID.make("fixture");
    const model = {
      ...Model.Info.default(providerID, Model.ID.make("scripted")),
      name: "Scripted",
    };
    await ctx.provider.transform((editor) =>
      editor.add({
        info: Object.assign({}, Provider.Info.empty(providerID), {
          name: "Fixture",
          activation: "enabled" as const,
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: process.env.FIXTURE_ENDPOINT },
        }),
        models: [model],
      }),
    );
    await ctx.session.hook("model.request", (e) => {
      if (e.model.providerID !== "fixture") throw Error("Unexpected provider");
      e.headers["x-stage"] = e.kind;
      e.headers["x-session"] = e.sessionID;
    });
    if (process.env.STEER)
      await ctx.tool.hook("execute.before", async (e) => {
        if (e.tool === "read")
          await ctx.session.prompt({
            sessionID: e.sessionID,
            text: "Also include TANGERINE.",
          });
      });
  },
});
