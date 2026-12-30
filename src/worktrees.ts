import { execFile } from "node:child_process";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, matchesGlob } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { name } from "./types.ts";

export const drivers = z.record(
  name,
  z.strictObject({
    command: z.tuple([z.string().min(1)], z.string()),
    directories: z.array(z.string().min(1)).min(1),
    instructions: z.string().optional(),
  }),
);
const handle = z.strictObject({
  path: z.string().refine(isAbsolute),
  data: z.json().optional(),
});
const revision = z
  .record(z.string(), z.json())
  .refine((r) => Object.keys(r).length > 0);
export type Revision = z.infer<typeof revision>;
type Handle = z.infer<typeof handle>;
type Driver = {
  name: string;
  command: [string, ...string[]];
  instructions?: string | undefined;
};
export type Worktrees = {
  driver: Driver;
  base: Revision;
  trees: Record<string, Handle>;
};

export type Drivers = z.infer<typeof drivers>;

export function selectDriver(root: string, options: Drivers = {}): Driver {
  const directory = realpathSync(root);
  const matches = Object.entries(options).filter(([, d]) =>
    d.directories.some((pattern) => {
      const glob = pattern.replace(/^~\//, homedir() + "/");
      return matchesGlob(directory, glob) || matchesGlob(directory + "/", glob);
    }),
  );
  if (matches.length > 1)
    throw Error(`Multiple worktree drivers match ${directory}`);
  if (matches[0]) {
    const [name, { command, instructions }] = matches[0];
    return { name, command, instructions };
  }
  return {
    name: "git",
    command: ["node", fileURLToPath(new URL("./git.mjs", import.meta.url))],
    instructions:
      "Git worktrees start with detached HEAD and share the repository's objects.",
  };
}

export function worktrees(
  root: string,
  stateDir: string,
  runID: string,
  driver: Driver,
) {
  const [bin, ...args] = driver.command;
  async function invoke(
    operation: "publish" | "get_or_create" | "remove",
    request: object,
  ) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    return new Promise<unknown>((resolve, reject) => {
      const child = execFile(
        bin,
        [...args, operation],
        { cwd: root, timeout: 120_000 },
        (error, stdout, stderr) => {
          if (error) {
            reject(
              Error(
                `${driver.name} ${operation}: ${stderr.trim() || error.message}`,
              ),
            );
            return;
          }
          try {
            resolve(operation === "remove" ? undefined : JSON.parse(stdout));
          } catch {
            reject(
              Error(`${driver.name} ${operation}: expected JSON on stdout`),
            );
          }
        },
      );
      if (!child.stdin) throw Error("Missing driver input pipe");
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") reject(error);
      });
      child.stdin.end(
        JSON.stringify({
          version: 1,
          root,
          run_id: runID,
          state_dir: realpathSync(stateDir),
          ...request,
        }),
      );
    });
  }
  async function publish(key: string, tree: Handle) {
    return revision.parse(await invoke("publish", { name: key, ...tree }));
  }
  return {
    async initialize(): Promise<Worktrees> {
      return {
        driver,
        base: await publish("$root", { path: root }),
        trees: {},
      };
    },
    async open(state: Worktrees, key: string) {
      const old = state.trees[key];
      const tree = handle.parse(
        await invoke("get_or_create", { name: key, base: state.base, ...old }),
      );
      const path = realpathSync(tree.path);
      if (path !== tree.path || !statSync(path).isDirectory())
        throw Error(`Expected a canonical worktree directory: ${tree.path}`);
      if (old && !isDeepStrictEqual(old, tree))
        throw Error(`Changed worktree handle: ${key}`);
      if (
        path === realpathSync(root) ||
        Object.entries(state.trees).some(
          ([k, t]) => k !== key && t.path === path,
        )
      )
        throw Error(`Worktree ${key} is not isolated`);
      state.trees[key] = tree;
      return path;
    },
    publish,
    async remove(state: Worktrees, key: string) {
      await invoke("remove", { name: key, ...state.trees[key] });
      Reflect.deleteProperty(state.trees, key);
    },
  };
}
