import type { Plugin } from "@opencode/plugin";
export const provider = "openai";
export const endpoint = "https://chatgpt.com/backend-api/codex";
export async function requireSubscription(ctx: Plugin.Context) {
  const connection = await ctx.integration.connection.active(provider);
  if (connection?.type !== "credential" || connection.method !== "oauth") {
    throw new Error("Workflow sessions require Sign in with ChatGPT");
  }
}
