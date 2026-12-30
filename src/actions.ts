import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { render, context } from "./context.ts";
import type { Area } from "./artifacts.ts";
import { spawn } from "node:child_process";
import { z } from "zod";
import type { Action } from "./definition.ts";
import type { Result, State } from "./engine.ts";

const result = z.strictObject({
  route: z.string().optional(),
  message: z.string().optional(),
  outputs: z.record(z.string(), z.json()).optional(),
});
export type Script = Extract<Action, { run: unknown }>;

export async function runScript(
  node: Script,
  state: State,
  root: string,
  area: Area,
  visit: string,
  runID: string,
  attempt: number,
  signal: AbortSignal,
): Promise<Result & { log?: string; stdout: string }> {
  const [command, ...args] = node.run.map((arg) =>
    render(arg, state, root, area),
  );
  const stdin = render(node.stdin ?? "", state, root, area);
  signal.throwIfAborted();
  const input = join(area.dir, "context.json"),
    output = join(area.dir, "result.json");
  writeFileSync(
    input,
    JSON.stringify(context(state, node, root, area, visit, runID, attempt)),
  );
  if (!command) throw Error("Missing script executable");
  const child = spawn(command, args, {
    cwd: node.workspace === "none" ? area.link : root,
    detached: true,
    env: { ...process.env, WORKFLOW_CONTEXT: input, WORKFLOW_RESULT: output },
  });
  let stdout = "";
  let stderr = "";
  let failure: Error | undefined;
  function stop(reason: Error) {
    if (failure) return;
    failure = reason;
    if (child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH")
          child.kill("SIGKILL");
      }
    }
  }
  const abort = () => stop(new Error("Script cancelled"));
  signal.addEventListener("abort", abort);
  const timeout = setTimeout(
    () => stop(new Error(`Script timed out after ${node.timeout_ms} ms`)),
    node.timeout_ms,
  );
  try {
    await new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (failure) return;
        stdout = (stdout + chunk).slice(-4096);
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-4096);
      });
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") stop(error);
      });
      child.on("close", (code, reason) => {
        if (failure) reject(failure);
        else if (code !== 0)
          reject(
            new Error(`${command} exited with ${code ?? reason}: ${stderr}`),
          );
        else resolve();
      });
      child.stdin.end(stdin);
    });
    const response = result.parse(
      existsSync(output) ? JSON.parse(readFileSync(output, "utf8")) : {},
    );
    return { ...response, log: stderr, stdout };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}
