import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentState } from "./agent.ts";
import type { Baseline } from "./workspace.ts";
import type { Counts, Usage } from "./usage.ts";
import type { Block } from "./budget.ts";

type Discussion = { agent: string; sessionID: string };
export type Consultation = {
  agent: string;
  message: string;
  sessionID?: string;
  reply?: string;
  error?: string;
};
export type Visit = {
  usage?: Counts | undefined;
  consultations?: Consultation[];
  discussion?: Discussion | undefined;
  node: string;
  worktree?: string | undefined;
  id: string;
  warnings?: string[];
  admission?: string;
  repair?: { prompt: string; body?: string | undefined };
  dialogue?: AgentState["dialogue"];
  handoff?: AgentState["handoff"];
  versions?: Record<string, number>;
  sessionID?: string;
  route?: string | undefined;
  label?: string | undefined;
  output?: string | undefined;
  log?: string | undefined;
  error?: string;
};

export type Run = AgentState & {
  usage?: Usage;
  block?: Block;
  id: string;
  updated: number;
  revision: string;
  gate?: {
    message: string;
    discussion?: Discussion | undefined;
    usage?: Counts;
  };
  pending?: string;
  baseline?: { workspace: Baseline; visit: string };
  paused?: boolean;
  cancelled?: boolean;
  history?: Visit[];
};

function replace(path: string, text: string) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flush: true });
  renameSync(tmp, path);
}

export function store(
  root: string,
  base = process.env.XDG_STATE_HOME || join(homedir(), ".local/state"),
) {
  const key = createHash("sha256").update(realpathSync(root)).digest("hex");
  const stateDir = join(base, "choralym");
  const dir = join(stateDir, key);
  const path = (id: string) => join(dir, id, "checkpoint.json");
  const artifacts = (id: string) => join(dir, id, "artifacts");
  const worktrees = (id: string) => join(dir, id, "worktrees");

  function read(id: string): Run | undefined {
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id)) return;
    const file = path(id);
    if (!existsSync(file)) return;
    const run = JSON.parse(readFileSync(file, "utf8")) as Run;
    if (run.id !== id) throw Error(`Mismatched workflow checkpoint: ${id}`);
    return run;
  }

  function list() {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap(({ name }) => read(name) ?? [])
      .sort((a, b) => b.updated - a.updated);
  }

  function persist(run: Run) {
    replace(path(run.id), JSON.stringify(run));
  }
  function save(run: Run) {
    run.revision = randomUUID();
    run.updated = Date.now();
    persist(run);
  }

  async function create(
    state: AgentState,
    initialize?: (base: string) => Promise<AgentState["bindings"]>,
    id: string = randomUUID(),
  ) {
    const run: Run = { ...state, id, revision: "", updated: 0 };
    mkdirSync(artifacts(run.id), { recursive: true, mode: 0o700 });
    if (initialize) run.bindings = await initialize(artifacts(run.id));
    save(run);
    return run;
  }

  async function exclusive<T>(work: () => Promise<T>, runID?: string) {
    // A Linux abstract socket releases the checkout lock even if the service crashes.
    const lock = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      lock.once("error", (error: NodeJS.ErrnoException) =>
        reject(
          error.code === "EADDRINUSE"
            ? new Error(
                "Workflow is already running. Use /choralym pause first.",
              )
            : error,
        ),
      );
      if (!process.getuid) throw Error("Workflow locks require Linux");
      lock.listen(`\0choralym-${process.getuid()}-${runID ?? key}`, resolve);
    });
    try {
      return await work();
    } finally {
      lock.close();
    }
  }
  return {
    read,
    list,
    create,
    save,
    persist,
    artifacts,
    worktrees,
    exclusive,
    stateDir,
  };
}
