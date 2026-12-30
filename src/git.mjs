import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";

const op = process.argv[2];
const { root, run_id, name, state_dir, path, base } = z
  .object({
    root: z.string(),
    run_id: z.string(),
    name: z.string().regex(/^(?:\$root|[a-zA-Z][\w-]*)$/),
    state_dir: z.string(),
    path: z.string().optional(),
    base: z.object({ commit: z.string() }).optional(),
  })
  .parse(JSON.parse(readFileSync(0, "utf8")));
/** @param {string} cwd
 * @param {...string} args */
function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}
function run() {
  const repo = realpathSync(git(root, "rev-parse", "--show-toplevel"));
  const checkout = join(state_dir, name);
  const project = join(checkout, relative(repo, realpathSync(root)));
  if (op === "publish" && name === "$root") {
    const commit = git(root, "rev-parse", "--verify", "HEAD^{commit}");
    git(root, "update-ref", `refs/choralym/${run_id}/base`, commit);
    return { commit };
  }
  if (path && path !== project)
    throw Error(`Unexpected worktree path: ${path}`);
  const create = !existsSync(checkout);
  if (create) {
    if (op === "remove") return;
    if (path || op !== "get_or_create" || !base)
      throw Error(`Missing worktree: ${checkout}`);
    git(root, "worktree", "add", "--detach", checkout, base.commit);
  }
  if (
    realpathSync(checkout) !== checkout ||
    git(checkout, "rev-parse", "--show-toplevel") !== checkout ||
    git(root, "rev-parse", "--path-format=absolute", "--git-common-dir") !==
      git(checkout, "rev-parse", "--path-format=absolute", "--git-common-dir")
  )
    throw Error(`Unrecognized worktree: ${checkout}`);
  const owner = join(
    git(checkout, "rev-parse", "--absolute-git-dir"),
    "choralym-owner",
  );
  const identity = `${run_id}/${name}`;
  if (create) writeFileSync(owner, identity, { flag: "wx" });
  else if (!existsSync(owner) || readFileSync(owner, "utf8") !== identity)
    throw Error(`Worktree was replaced: ${checkout}`);
  if (op === "remove") {
    git(root, "worktree", "remove", checkout);
    return;
  }
  if (!existsSync(project) || realpathSync(project) !== project) {
    if (create) git(root, "worktree", "remove", checkout);
    throw Error(`Missing or unexpected project path: ${project}`);
  }
  if (op === "get_or_create") return { path: project };
  if (op === "publish") {
    const commit = git(checkout, "rev-parse", "--verify", "HEAD^{commit}");
    git(
      root,
      "update-ref",
      `refs/choralym/${run_id}/published/${commit}`,
      commit,
    );
    return { commit };
  }
  throw Error(`Unknown operation ${op}`);
}
try {
  const result = run();
  if (result) console.log(JSON.stringify(result));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
