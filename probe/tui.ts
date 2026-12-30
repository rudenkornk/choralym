import { Plugin } from "@opencode/plugin/tui";
import { probe } from "./rpc.ts";

export default Plugin.define({
  id: "choralym-probe.tui",
  setup(ctx) {
    const client = ctx.client.rpc(probe);
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "choralym.probe",
          title: "Test workflow sessions",
          slash: { name: "choralym-probe" },
          palette: true,
          async run() {
            const location = ctx.location ?? ctx.data.location.default();
            const title = "Workflow probe";
            try {
              ctx.ui.toast.show({ message: "Starting workflow probe…" });
              const sessionID = await client.start({}, { location });
              const approve = await ctx.ui.dialog.confirm({
                title,
                message:
                  "Astra stored the marker. Test isolation with Luna and resume Astra?",
              });
              const result = await client.finish(
                { sessionID, approve: approve === true },
                { location },
              );
              await ctx.ui.dialog.alert({ title, message: String(result) });
            } catch (error) {
              await ctx.ui.dialog.alert({ title, message: String(error) });
            }
          },
        },
      ],
    }));
  },
});
