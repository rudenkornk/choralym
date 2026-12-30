import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import type { Run } from "../../src/store.ts";
import type { definition } from "../../src/graph.ts";
import type { z } from "zod";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";

const plugin =
  process.env.WORKFLOW_PLUGIN ?? resolve(import.meta.dirname, "../..");
const provider = join(import.meta.dirname, "provider");
type Message = { role: string; content: string };
type RequestBody = {
  messages: Message[];
  tools: { function: { name: string } }[];
};
type Exchange = RequestBody & { stage: string; session: string };
type Flow = z.input<typeof definition>;
type Task = Extract<Flow["nodes"][string], { agent: string }> & {
  routes: { next: string };
  outputs: string[];
};
type Agents = NonNullable<Flow["agents"]>;

const interfaces = JSON.parse(
  execFileSync("ip", ["-j", "link"], { encoding: "utf8" }),
) as { ifname: string; flags: string[] }[];
assert.deepEqual(
  interfaces.map((i) => i.ifname),
  ["lo"],
);
if (!interfaces[0]?.flags.includes("UP"))
  execFileSync("ip", ["link", "set", "lo", "up"]);
const summary = `## Objective
- Report marker.
## Requirements
- Use one read.
## Decisions
- Read the file directly.
## Work State
### Completed
- Found EMERALD in marker.txt.
### Active
- Return result.
### Blocked
- (none)
## Next Move
1. Return the result without further tools.
## Relevant Files
- marker.txt: already read.
## Important Context
- The marker is EMERALD.`;

function stream(
  res: ServerResponse,
  delta: ReturnType<typeof respond>,
  tokens: number,
) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  function chunk(delta: object, finish_reason: string | null = null) {
    const usage = finish_reason
      ? {
          prompt_tokens: tokens,
          completion_tokens: 10,
          total_tokens: tokens + 10,
        }
      : undefined;
    res.write(
      `data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", created: 1700000000, model: "scripted", choices: [{ index: 0, delta, finish_reason }], usage })}\n\n`,
    );
  }
  chunk({ role: "assistant" });
  chunk(delta);
  chunk({}, "tool_calls" in delta ? "tool_calls" : "stop");
  res.end("data: [DONE]\n\n");
}
function call(name: string, args: object) {
  return {
    tool_calls: [
      {
        index: 0,
        id: "call_1",
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
}
function respond(scenario: string, stage: string, messages: Message[]) {
  const history = JSON.stringify(messages.filter((m) => m.role !== "system"));
  const last = messages.at(-1)!.content;
  if (stage === "compaction") return { content: summary };
  if (stage === "title") return { content: "Test" };
  if (scenario === "protect") {
    const writes = messages.filter((m) => m.role === "tool");
    const manifest = messages.find(
      (m) => m.role === "system" && m.content.includes("Artifact root:"),
    );
    const base = /Artifact root: (.+?)\. Use the provided/.exec(
      manifest!.content,
    )![1];
    const path = [
      "blocked.txt",
      `${base}/private.md`,
      `${base}/somewhere`,
      `${base}/output.txt`,
    ][writes.length];
    if (path) return call("write", { path, content: "written" });
    return { content: "Checked" };
  }
  if (scenario === "worktrees") {
    if (last.includes("Produce ALPHA"))
      return call("read", { path: "marker.txt" });
    if (last.includes("Inspect LIME"))
      return call("read", { path: "denied.txt" });
    if (last.includes("Permission denied"))
      return call("read", { path: "marker.txt" });
    if (last.includes("SAPPHIRE")) return { content: "SAPPHIRE" };
    if (last.includes("LIME")) return { content: "LIME" };
    if (
      last.includes("Revise") &&
      history.includes("LIME") &&
      !history.includes("SAPPHIRE")
    )
      return { content: "RESUMED" };
    return { content: "Unexpected context" };
  }
  if (scenario === "managed") {
    if (last.includes("Produce ALPHA"))
      return call("consult", { agent: "designer", message: "Check draft" });
    if (last.includes("Check draft"))
      return call("read", { path: "marker.txt" });
    if (last.includes("Outside the consultation workspace")) {
      const contract = messages.find(
        (m) =>
          m.role === "system" &&
          m.content.includes("managed working directory"),
      );
      const path = contract?.content.match(
        /managed working directory \(read-only\): (.+)/,
      )?.[1];
      return call("read", { path: `${path}/draft.md` });
    }
    if (last.includes("Draft contents")) return { content: "Seen" };
    if (last.includes("Seen")) return { content: "Confirmed" };
    return { content: `Unexpected consultation: ${last}` };
  }
  if (scenario === "consult") {
    if (last.includes("Produce ALPHA")) return { content: "ALPHA" };
    if (last.includes("Inspect ALPHA"))
      return call("consult", { agent: "developer", message: "Check marker" });
    if (last.includes("Check marker"))
      return call("read", { path: "marker.txt" });
    if (last.includes("EMERALD")) return { content: "Verified" };
    if (last.includes("Verified"))
      return call("consult", { agent: "developer", message: "Which color?" });
    if (
      last.includes("Which color?") &&
      history.includes("EMERALD") &&
      history.includes("Produce ALPHA")
    )
      return { content: "Green" };
    if (last.includes("Green")) return { content: "Approved" };
    return { content: `Unexpected consultation: ${last}` };
  }
  if (scenario === "restart") {
    if (last.includes("Produce ALPHA")) return { content: "ALPHA" };
    if (last.includes("Inspect ALPHA")) return { content: "BETA" };
    if (last.includes("validation failed"))
      return { content: '```workflow\n{"route":"fix"}\n```' };
    if (
      last.includes("From designer:") &&
      last.includes("BETA") &&
      history.includes("ALPHA")
    )
      return { content: "GAMMA" };
    return { content: "Unexpected context" };
  }
  if (scenario === "request") {
    if (last === "Use caching") return { content: "Got it" };
    if (last.includes("Produce ALPHA") && history.includes("Use caching"))
      return { content: "Cache plan" };
    return { content: "Lost request" };
  }
  if (scenario === "discussion" && last === "What about this?")
    return call("present_decision", {});
  if (scenario === "discussion")
    return {
      content: last.includes("ALPHA")
        ? "Draft ready"
        : last === "approve"
          ? "Discussing approval"
          : "Discussing further",
    };
  if (scenario === "replay") return { content: "Recovered" };
  if (scenario === "helper") {
    if (history.includes("LIME-REPORT")) return { content: "LIME" };
    if (last.includes("DELEGATED-TASK"))
      return call("write", { path: "blocked.txt", content: "not allowed" });
    if (last.includes("Permission denied")) return { content: "LIME-REPORT" };
    if (messages.some((m) => m.role === "tool")) return { content: "Waiting" };
    return call("subagent", {
      agent: "helper",
      description: "Return lime",
      prompt: "DELEGATED-TASK",
    });
  }
  if (history.includes("EMERALD"))
    return { content: history.includes("TANGERINE") ? "STEERED" : "EMERALD" };
  return call("read", { path: "marker.txt" });
}

for (const fixture of [
  "worktrees",
  "worktree-discussion",
  "stock",
  "auth",
  "restart",
  "steer",
  "helper",
  "consult",
  "managed",
  "protect",
  "compact",
  "budget",
  "budget-restart",
  "budget-cancel",
  "replay",
  "discussion",
  "request",
  "picker",
  "global",
  "multiple",
  "pause",
  "pause-consult",
])
  void test(fixture, async (t) => {
    const isolated = fixture === "worktree-discussion";
    const scenario = isolated ? "discussion" : fixture;
    const dir = mkdtempSync(join(tmpdir(), "wf-"));
    const root = join(dir, "project"),
      cfg = join(dir, ".config/opencode"),
      wf =
        scenario === "global"
          ? join(cfg, "choralym/workflows/test")
          : join(root, ".opencode/choralym/workflows/test");
    const events: Exchange[] = [];
    const notice = "This workflow sets the agent and model.";
    const read = (path: string) => readFileSync(path, "utf8");
    function savedRun(path = checkpoint()) {
      const run = JSON.parse(read(path)) as Run;
      assert.ok(run.usage);
      return { ...run, usage: run.usage, history: run.history ?? [] };
    }
    function output(run: Run, key: string) {
      const path = run.bindings[key]?.path;
      assert.ok(path, `Missing ${key} output`);
      return read(path);
    }
    const tm = (...args: string[]) =>
      execFileSync("tmux", ["-S", join(dir, "socket"), ...args], {
        encoding: "utf8",
      });
    async function screen(phrase: string, visible = true) {
      let content;
      for (let n = 0; n < 150; n++) {
        content = tm("capture-pane", "-p");
        if (content.replace(/\s+/g, " ").includes(phrase) === visible)
          return content;
        if (scenario === "worktrees" && content.includes("local:test: failure"))
          break;
        await delay(80);
      }
      assert.fail(`Expected ${phrase}:\n${content}`);
    }
    function checkpoints() {
      const base = join(dir, ".local/state/choralym");
      const project = join(base, readdirSync(base)[0]!);
      return readdirSync(project).map((id) =>
        join(project, id, "checkpoint.json"),
      );
    }
    function checkpoint() {
      const paths = checkpoints();
      assert.equal(paths.length, 1);
      return paths[0]!;
    }
    let pending: string | undefined;
    const assigned: PromiseWithResolvers<void> = Promise.withResolvers();
    const consulted: PromiseWithResolvers<void> = Promise.withResolvers();
    t.after(() => {
      assigned.resolve();
      consulted.resolve();
    });
    const server = createServer((req, res) => {
      async function reply() {
        const { messages, tools } = JSON.parse(await text(req)) as RequestBody;
        const stage = String(req.headers["x-stage"]);
        events.push({
          stage,
          session: String(req.headers["x-session"]),
          messages,
          tools,
        });
        if (scenario === "replay") pending ??= read(checkpoint());
        if (["consult", "pause"].includes(scenario) && events.length === 1)
          await assigned.promise;
        if (
          ["consult", "pause-consult"].includes(scenario) &&
          events.length === 3
        )
          await consulted.promise;
        stream(
          res,
          respond(
            scenario === "pause-consult" ? "consult" : scenario,
            stage,
            messages,
          ),
          scenario === "compact" && events.length === 1 ? 185000 : 160,
        );
      }
      void reply().catch((error: unknown) =>
        res.destroy(error instanceof Error ? error : Error(String(error))),
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const endpoint = `http://127.0.0.1:${address.port}/v1`;
    t.after(() => {
      try {
        tm("kill-server");
      } finally {
        server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
    mkdirSync(cfg, { recursive: true });
    mkdirSync(root);
    if (scenario === "managed")
      writeFileSync(
        join(cfg, "cli.json"),
        JSON.stringify({
          keybinds: {
            "agent.cycle": "tab",
            "agent.cycle.reverse": "shift+tab",
          },
        }),
      );
    mkdirSync(join(wf, "agents"), { recursive: true });
    const copy = join(dir, "plugin");
    mkdirSync(join(copy, "src"), { recursive: true });
    copyFileSync(join(plugin, "package.json"), join(copy, "package.json"));
    const production = ["stock", "auth"].includes(scenario);
    for (const f of readdirSync(join(plugin, "src")))
      if ((production || f !== "provider.ts") && /\.tsx?$|^git\.mjs$/.test(f))
        copyFileSync(join(plugin, "src", f), join(copy, "src", f));
    symlinkSync(join(plugin, "node_modules"), join(copy, "node_modules"));
    if (!production)
      writeFileSync(
        join(copy, "src/provider.ts"),
        `export const provider='fixture',endpoint=${JSON.stringify(endpoint)};export async function requireSubscription(){}`,
      );
    writeFileSync(join(cfg, "choralym.path"), copy);
    if (isolated)
      writeFileSync(
        join(cfg, "choralym.yaml"),
        `worktree_drivers:
  external:
    directories: ["~/project/**"]
    command: [node, ${JSON.stringify(join(copy, "src/git.mjs"))}]
    instructions: Use the configured driver.
`,
      );
    if (scenario === "global")
      writeFileSync(
        join(cfg, "choralym.yaml"),
        "model_profiles: {selected: fixture/scripted}",
      );
    writeFileSync(
      join(cfg, "opencode.json"),
      JSON.stringify({
        update: "disable",
        plugins: [provider, "{file:./choralym.path}"],
        permissions: ["managed", "protect"].includes(scenario)
          ? [{ action: "external_directory", resource: "*", effect: "allow" }]
          : undefined,
        model: "fixture/scripted",
        compaction: { background: false, keep: { tokens: 300 } },
      }),
    );
    for (const id of ["developer", "designer", "helper"])
      writeFileSync(
        join(wf, "agents", id + ".md"),
        `---\nmode: all\nmodel: ${scenario === "auth" ? "openai/gpt-6-luna" : "fixture/scripted"}\ndescription: Test ${id}\n---\nYou are ${id}.`,
      );
    if (scenario === "consult")
      writeFileSync(
        join(wf, "agents/developer.md"),
        '---\nmodel: fixture/scripted\ncolor: "#CBA6F7"\n---\nYou are developer.',
      );
    writeFileSync(join(root, "marker.txt"), "EMERALD");
    writeFileSync(join(wf, "task.md"), "Produce ALPHA");
    writeFileSync(join(wf, "review.md"), "Inspect ${answer.content}");
    writeFileSync(join(wf, "correct.md"), "Revise");
    writeFileSync(
      join(wf, "schema.ts"),
      'import {z} from "zod"; export default z.string().refine(s=>s==="ALPHA")',
    );
    const nodes: Flow["nodes"] & { task: Task } = {
      task: {
        agent: "developer",
        prompt: "task.md",
        outputs: ["$response:answer"],
        routes: { next: "$success" },
      },
    };
    const graph: Flow & {
      agents: Agents & { developer: Agents[string] };
      artifacts: NonNullable<Flow["artifacts"]>;
    } = {
      start: "task",
      agents: { developer: { persistent: true } },
      artifacts: { answer: "text" },
      nodes,
    };
    if (scenario.startsWith("budget")) nodes.task.budget = { tokens: 200 };
    if (scenario === "global") {
      graph.agents.developer.model_profile = "selected";
      writeFileSync(join(wf, "agents/developer.md"), "You are developer.");
    }
    if (scenario === "protect" || scenario === "helper")
      graph.artifacts.blocked = {
        type: "text",
        location: "workspace:blocked.txt",
      };
    if (scenario === "protect") {
      graph.artifacts.private = { type: "markdown", initial: "input only" };
      graph.artifacts.output = "text";
      nodes.task.inputs = ["private"];
      nodes.task.outputs.push("output");
    }
    if (scenario === "consult" || scenario === "pause-consult") {
      graph.agents.designer = { consult: ["developer"] };
      if (scenario === "consult")
        graph.agents.designer.budget = { consultations: 1 };
      graph.agents.developer.interactive = true;
      nodes.task.routes.next = "review";
      nodes.review = {
        agent: "designer",
        prompt: "review.md",
        inputs: ["answer"],
        outputs: ["$response:final"],
      };
      graph.artifacts.final = "text";
    }
    if (scenario === "managed") {
      graph.artifacts.draft = { type: "markdown", initial: "Draft contents" };
      nodes.task.inputs = ["draft"];
      nodes.task.workspace = "none";
      nodes.task.consult = ["designer"];
    }
    if (scenario === "restart") {
      graph.artifacts.answer = { schema: "schema.ts", type: "yaml" };
      nodes.task.routes.next = "gate";
      nodes.gate = {
        human: { message: "Persist this gate" },
        routes: { accept: { label: "Accept", to: "review" } },
      };
      nodes.review = {
        agent: "designer",
        prompt: "review.md",
        inputs: ["answer"],
        routes: {
          fix: { to: "correct", outputs: ["$response:$message"] },
          approve: "correct",
        },
      };
      nodes.correct = {
        agent: "developer",
        prompt: "correct.md",
        inputs: ["$message?"],
        outputs: ["$response:final"],
      };
      graph.artifacts.final = "text";
    }
    if (scenario === "request" || scenario === "multiple") {
      graph.start = "request";
      nodes.request = {
        human: { message: "Ready to prepare the plan?" },
        routes: { proceed: "task", cancel: "$failure" },
      };
    }
    if (scenario === "discussion") {
      nodes.task.routes.next = "gate";
      nodes.gate = {
        human: { message: "Approve the draft?", discuss: "designer" },
        routes: {
          approve: { to: "$success", label: "Accept" },
          revise: {
            to: "$success",
            label: "Revise",
            input: "text",
            outputs: ["$response:comment"],
          },
        },
      };
      graph.artifacts.comment = "text";
    }
    if (isolated || scenario === "worktrees") {
      const git = (...args: string[]) =>
        execFileSync(
          "git",
          [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.org",
            ...args,
          ],
          { cwd: root, env: { PATH: process.env.PATH, HOME: dir } },
        );
      git("init", "-q");
      git("add", "marker.txt");
      git("commit", "-qm", "test: seed a location marker");
    }
    if (isolated) {
      graph.artifacts.dev = "worktree";
      nodes.task.workspace = "dev";
    }
    if (scenario === "worktrees") {
      graph.start = "develop";
      Object.assign(graph.artifacts, {
        dev: "worktree",
        reviewer: "worktree",
        checked: "text",
        final: "text",
      });
      nodes.develop = {
        workspace: "dev",
        run: ["sh", "-c", "echo LIME > marker.txt"],
        routes: { next: "task" },
      };
      nodes.task.routes.next = "gate";
      nodes.gate = {
        human: { message: "Persist this gate" },
        routes: { accept: { label: "Accept", to: "inspect" } },
      };
      nodes.inspect = {
        workspace: "reviewer",
        run: [
          "sh",
          "-c",
          "echo SAPPHIRE > marker.txt; echo forbidden > denied.txt",
        ],
        routes: { next: "review" },
      };
      nodes.review = {
        agent: "developer",
        prompt: "review.md",
        workspace: "read",
        permissions: {
          rules: [{ action: "read", resource: "*denied.txt", effect: "deny" }],
        },
        inputs: ["answer", "dev"],
        outputs: ["$response:checked"],
        routes: { next: "correct" },
      };
      nodes.correct = {
        workspace: "dev",
        agent: "developer",
        prompt: "correct.md",
        outputs: ["$response:final"],
      };
    }
    writeFileSync(join(wf, "workflow.yaml"), JSON.stringify(graph));
    if (scenario === "picker") symlinkSync(wf, join(wf, "../another"));
    if (scenario === "request" || scenario === "picker") {
      mkdirSync(join(cfg, "choralym/workflows"), { recursive: true });
      symlinkSync(wf, join(cfg, "choralym/workflows/other"));
    }
    async function launch(cmd: string) {
      tm(
        "-f",
        "/dev/null",
        "new-session",
        "-d",
        "-x",
        "146",
        "-y",
        "44",
        "-c",
        root,
        "env",
        "-i",
        `HOME=${dir}`,
        `PATH=${process.env.PATH}`,
        "TERM=xterm-256color",
        "LANG=C.UTF-8",
        `TMPDIR=${dir}`,
        "BUN_CONFIG_NO_INSTALL=1",
        "OPENCODE_DISABLE_MODELS_FETCH=1",
        `FIXTURE_ENDPOINT=${endpoint}`,
        ...(scenario === "steer" ? ["STEER=1"] : []),
        process.env.OPENCODE_BIN ?? "opencode",
        "--standalone",
      );
      await screen("Build · Scripted");
      if (scenario === "managed") {
        tm("send-keys", "Tab");
        await screen("Plan · Scripted");
        tm("send-keys", "BTab");
        await screen("Build · Scripted");
      }
      await command(cmd);
    }
    async function command(cmd: string) {
      tm("send-keys", cmd);
      if (cmd === "/choralym") {
        await screen("/choralym Manage workflows");
        tm("send-keys", "Enter");
        await screen("/choralym Manage workflows", false);
      }
      tm("send-keys", "Enter");
    }
    await launch(
      isolated ||
        ["request", "picker", "global", "worktrees"].includes(scenario)
        ? "/choralym"
        : "/choralym test",
    );
    if (scenario === "picker") {
      const menu = await screen("Start workflow");
      assert.match(menu, /local:another/);
      assert.doesNotMatch(menu, /global:other/);
      tm("send-keys", "test");
      await screen("local:another", false);
      tm("send-keys", "Enter");
    }
    if (production) {
      await screen(
        scenario === "stock"
          ? "requires an OpenAI model"
          : "require Sign in with ChatGPT",
      );
      assert.equal(events.length, 0);
      return;
    }
    if (scenario.startsWith("budget")) {
      await screen("Budget exhausted");
      assert.equal(events.length, 1);
      assert.match(JSON.stringify(events[0]!.messages), /200 weighted tokens/);
      assert.doesNotMatch(JSON.stringify(events[0]!.messages), /unlimited/i);
      const before = savedRun();
      assert.deepEqual(before.block, { scope: "node:task", metric: "tokens" });
      assert.equal(before.usage.accounts.workflow!.used.tokens, 210);
      if (scenario === "budget-cancel") {
        await command("/choralym cancel");
        await screen("local:test: cancelled");
        assert.equal(events.length, 1);
        return;
      }
      if (scenario === "budget-restart") {
        tm("kill-server");
        await launch("/choralym resume");
      } else await command("/choralym budget");
      await screen("Extend to 260");
      tm("send-keys", "Enter");
      if (scenario === "budget-restart") {
        await screen("Retry task?");
        tm("send-keys", "Enter");
      }
      await screen("local:test: success");
      const after = savedRun();
      assert.equal(after.usage.accounts["node:task"]!.limits.tokens, 260);
      assert.equal(after.usage.accounts.workflow!.used.visits, 1);
      assert.equal(after.usage.accounts.workflow!.used.tokens, 420);
      assert.equal(events.length, 2);
      assert.equal(events[0]!.session, events[1]!.session);
      assert.equal(output(after, "answer"), "EMERALD");
      tm("send-keys", "Enter");
      await screen("local:test: success", false);
      await command("/choralym status");
      await screen("420/260");
      return;
    }
    if (scenario === "worktrees") {
      await screen("1. Accept");
      const old = savedRun();
      assert.equal(output(old, "answer"), "LIME");
      tm("kill-server");
      await launch("/choralym");
      await screen("1. Accept");
      tm("send-keys", "1", "Enter");
      await screen("local:test: success");
      const run = savedRun();
      assert.equal(output(run, "checked"), "SAPPHIRE");
      assert.equal(output(run, "final"), "RESUMED");
      assert.equal(
        events.at(-1)!.session,
        old.worktreeSessions?.dev?.developer,
      );
      assert.notEqual(events[2]!.session, events[0]!.session);
      assert.equal(events.length, 6);
      assert.equal(read(join(root, "marker.txt")), "EMERALD");
      return;
    }
    if (scenario === "restart") {
      await screen("1. Accept");
      tm("kill-server");
      rmSync(join(wf, "schema.ts"));
      await launch("/choralym resume");
      await screen("1. Accept");
      tm("send-keys", "1", "Enter");
    }
    if (scenario === "multiple") {
      const question = "1. proceed";
      await screen(question);
      const firstPath = checkpoint();
      const first = savedRun(firstPath);
      const short = first.id.slice(0, 8);
      tm("send-keys", "Escape");
      await screen(question, false);
      await command("/choralym pause");
      await screen(`local:test: paused #${short}`);
      const saved = read(firstPath);
      tm("send-keys", "Enter");
      await screen("local:test: paused", false);
      await command("/choralym new test");
      await screen(question);
      const secondPath = checkpoints().find((path) => path !== firstPath);
      const second = savedRun(secondPath);
      assert.notEqual(first.sessions.developer, second.sessions.developer);
      tm("kill-server");
      await launch("/choralym");
      const menu = await screen(`#${short}`);
      assert.ok(menu.includes(`#${second.id.slice(0, 8)}`));
      assert.match(menu, /New run/);
      tm("send-keys", short, "Enter");
      await screen(`local:test: paused #${short}`);
      assert.equal(read(firstPath), saved);
      tm("send-keys", "Enter");
      await screen("local:test: paused", false);
      await command("/choralym resume");
      await screen(question);
      tm("send-keys", "2", "Enter");
      await screen(`local:test: failure #${short}`);
      assert.deepEqual(savedRun(secondPath), second);
      tm("send-keys", "Enter");
      await screen("local:test: failure", false);
      await command("/choralym test");
      await screen(question);
      tm("send-keys", "Escape");
      await screen(question, false);
      await command("/choralym cancel");
      await screen(`local:test: cancelled #${second.id.slice(0, 8)}`);
      tm("send-keys", "Enter");
      await screen("local:test: cancelled", false);
      await command("/choralym list");
      const list = await screen("New run");
      assert.match(list, /failure/);
      assert.match(list, /cancelled/);
      assert.equal(checkpoints().length, 2);
      assert.equal(events.length, 0);
      return;
    }
    if (scenario === "pause-consult") {
      await screen("Developer · Scripted · Consultation");
      await command("/choralym pause");
      await screen("local:test: paused");
      const saved = savedRun();
      assert.ok(saved.paused && saved.pending);
      assert.equal(saved.current, "review");
      assert.ok(saved.history[1]?.consultations?.[0]?.error);
      assert.equal(events.length, 3);
      tm("send-keys", "Enter");
      await screen("local:test: paused", false);
      await command("/choralym cancel");
      await screen("local:test: cancelled");
      return;
    }
    if (scenario === "pause") {
      await screen("Developer · Scripted · Assignment");
      await command("/choralym new");
      await screen("already running");
      tm("send-keys", "Enter");
      await screen("already running", false);
      await command("/choralym pause");
      await screen("local:test: paused");
      assigned.resolve();
      const saved = savedRun();
      assert.ok(saved.paused && saved.pending);
      tm("kill-server");
      await launch("/choralym test");
      await screen("local:test: paused");
      assert.deepEqual(savedRun(), saved);
      tm("send-keys", "Enter");
      await screen("local:test: paused", false);
      await command("/choralym resume");
      await screen("Retry task?");
      tm("send-keys", "Enter");
      await screen("local:test: success");
      assert.equal(savedRun().sessions.developer, saved.sessions.developer);
      return;
    }
    if (scenario === "consult") {
      await screen("┃  Developer · Scripted · Assignment");
      assert.ok(
        tm("capture-pane", "-p", "-e").includes(
          "38;2;203;166;247m┃   \x1b[1mDeveloper",
        ),
      );
      assigned.resolve();
      await screen("┃  Developer · Scripted · Consultation");
      tm("resize-window", "-x", "36");
      await screen("┃  Developer · Consultation");
      tm("resize-window", "-x", "146");
      consulted.resolve();
      await screen("Budget exhausted");
      const suspended = savedRun();
      assert.deepEqual(suspended.block, {
        scope: "agent:designer",
        metric: "consultations",
      });
      assert.equal(suspended.history[1]?.consultations?.length, 1);
      await command("/choralym resume");
      await screen("Extend to 2");
      tm("send-keys", "Enter");
    }
    if (scenario === "request") {
      await screen("1. proceed");
      assert.equal(events.length, 0);
      tm("send-keys", "Escape");
      await screen(" Developer · Scripted · Discussion");
      tm("send-keys", "Use caching", "Enter");
      await screen("Got it");
      tm("send-keys", "/choralym resume", "Enter");
      await screen("1. proceed");
      tm("send-keys", "1", "Enter");
    }
    if (scenario === "discussion") {
      await screen("local:test / gate ◉");
      const label = isolated ? "Designer @ dev" : "Designer";
      tm("send-keys", "/choralym resume", "Enter");
      await screen("3. Type your own answer");
      const revision = savedRun().revision;
      tm("send-keys", "3", "Enter");
      await screen("esc close");
      tm("send-keys", "approve", "Enter");
      await screen("Discussing approval");
      await screen(` ${label} · Scripted · Discussion`);
      tm("send-keys", "C-t");
      await screen(notice);
      tm("send-keys", "What about this?", "Enter");
      await screen("Discussing further");
      await screen("3. Type your own answer");
      tm("send-keys", "Escape");
      await screen(` ${label} · Scripted · Discussion`);
      tm("send-keys", "/choralym resume", "Enter");
      await screen("3. Type your own answer");
      assert.equal(savedRun().revision, revision);
      tm("send-keys", "2", "Enter");
      await screen("Answer required");
      tm("send-keys", "Revise the draft", "Enter", "Enter");
    }
    await screen(
      scenario === "global" ? "global:test: success" : "local:test: success",
    );
    if (scenario === "replay") {
      tm("kill-server");
      assert.ok(pending);
      writeFileSync(checkpoint(), pending);
      await launch("/choralym resume");
      await screen("Retry task?");
      tm("send-keys", "Enter");
      await screen("local:test: success");
      assert.equal(events.length, 1);
    }
    const run = savedRun();
    const expected: Record<string, string> = {
      restart: "GAMMA",
      steer: "STEERED",
      compact: "EMERALD",
      helper: "LIME",
      consult: "Approved",
      managed: "Confirmed",
      protect: "Checked",
      replay: "Recovered",
      discussion: "Draft ready",
      request: "Cache plan",
      picker: "EMERALD",
      global: "EMERALD",
    };
    assert.equal(
      output(run, run.bindings.final ? "final" : "answer"),
      expected[scenario],
    );
    if (scenario === "protect") {
      const tools = events.at(-1)!.messages.filter((m) => m.role === "tool");
      assert.equal(tools.length, 4);
      for (const m of tools.slice(0, 3))
        assert.match(m.content, /Permission denied/);
      assert.equal(output(run, "output"), "written");
      assert.equal(output(run, "private"), "input only");
    }
    if (scenario === "restart") {
      assert.equal(events.length, 4);
      assert.equal(events[0]!.session, events[3]!.session);
      assert.equal(events[1]!.session, events[2]!.session);
      assert.notEqual(events[0]!.session, events[1]!.session);
      assert.equal(
        run.history.find((h) => h.node === "review")?.warnings?.length,
        1,
      );
    }
    if (scenario === "request") {
      assert.equal(events.length, 2);
      assert.equal(events[0]!.session, events[1]!.session);
      assert.ok(
        events[0]!.tools.some((t) => t.function.name === "present_decision"),
      );
      assert.ok(
        !events[1]!.tools.some((t) => t.function.name === "present_decision"),
      );
    }
    if (scenario === "discussion") {
      assert.equal(events.length, 4);
      assert.match(
        JSON.stringify(events[3]!.messages),
        /Requested the decision form/,
      );
      assert.match(JSON.stringify(events[1]!.messages), /Approve the draft\?/);
      assert.notEqual(events[0]!.session, events[1]!.session);
      assert.equal(events[1]!.session, events[2]!.session);
      assert.equal(output(run, "comment"), "Revise the draft");
      assert.equal(run.visits.gate, 1);
      if (isolated) {
        assert.equal(run.worktrees?.driver.name, "external");
        assert.match(
          JSON.stringify(events[0]!.messages),
          /Use the configured driver/,
        );
        tm("send-keys", "Escape");
        await screen("local:test: success", false);
        await command("/choralym cleanup");
        await screen("Remove worktrees for");
        tm("send-keys", "Enter");
        await screen("local:test: success");
        assert.deepEqual(savedRun().worktrees?.trees, {});
      }
    }
    if (scenario === "consult") {
      const [writer, reviewer, consultant] = events;
      assert.ok(writer && reviewer && consultant);
      const accounts = run.usage.accounts;
      assert.equal(accounts.workflow!.used.consultations, 2);
      assert.equal(accounts["agent:developer"]!.used.consultations, 0);
      assert.equal(accounts["agent:designer"]!.used.consultations, 2);
      assert.equal(
        accounts["agent:designer"]!.used.tokens,
        run.history[1]?.usage?.tokens,
      );
      assert.equal(
        accounts["agent:designer"]!.direct +
          accounts["agent:developer"]!.direct,
        accounts.workflow!.used.tokens,
      );
      assert.equal(consultant.session, writer.session);
      assert.notEqual(consultant.session, reviewer.session);
      assert.match(
        JSON.stringify(consultant.messages),
        /Consultation from designer \(review #1\)/,
      );
      const tools = (event: Exchange) =>
        event.tools.map((t) => t.function.name);
      assert.ok(tools(reviewer).includes("consult"));
      assert.ok(!tools(writer).includes("consult"));
      assert.deepEqual(tools(consultant).sort(), ["glob", "grep", "read"]);
      assert.deepEqual(
        run.history[1]?.consultations?.map((c) => c.reply),
        ["Verified", "Green"],
      );
    }
    if (scenario === "managed") {
      assert.deepEqual(
        events[1]!.tools.map((t) => t.function.name),
        ["read"],
      );
      assert.equal(run.history[0]?.consultations?.[0]?.reply, "Seen");
      assert.equal(run.sessions.designer, undefined);
      tm("send-keys", "Enter");
      await screen("local:test: success", false);
      await screen(" Developer · Scripted · Discussion");
      tm("send-keys", "Tab");
      await screen(notice);
      await screen(notice, false);
      tm("send-keys", "/mod");
      await screen("/models Switch model");
      tm("send-keys", "Tab");
      await screen("/models Switch model", false);
      await screen(notice);
      await screen(notice, false);
      tm("send-keys", "C-p");
      await screen("Search commands");
      tm("send-keys", "Switch agent");
      await screen("Switch session", false);
      tm("send-keys", "Enter");
      await screen(notice);
      tm("send-keys", "/choralym history");
      await screen("/choralym history");
      tm("send-keys", "Enter");
      await screen("Open requester session");
      tm("send-keys", "designer", "Enter");
      await screen("task → designer");
      await screen("Check draft");
      await screen("Seen");
      tm("send-keys", "Enter");
      await screen("task → designer", false);
      tm("send-keys", "C-x", "n");
      await screen(" Developer", false);
      tm("send-keys", "Tab");
      await screen("Plan · Scripted");
    }
    if (scenario === "compact") {
      assert.equal(run.usage.accounts.workflow!.used.requests, 3);
      assert.equal(run.usage.models["fixture/scripted"]!.raw.input, 185320);
      assert.deepEqual(
        events.map((e) => e.stage),
        ["primary", "compaction", "primary"],
      );
      assert.match(
        JSON.stringify(events.at(-1)!.messages),
        /conversation-checkpoint/,
      );
    }
    if (scenario === "helper") {
      assert.equal(run.usage.accounts.workflow!.used.delegations, 1);
      assert.ok(
        run.usage.accounts["agent:developer"]!.direct <
          run.usage.accounts.workflow!.used.tokens,
      );
      assert.equal(run.usage.accounts.workflow!.used.requests, events.length);
      assert.equal(
        run.usage.models["fixture/scripted"]!.raw.input,
        events.length * 160,
      );
      assert.match(
        JSON.stringify(events.at(-1)!.messages),
        /<background-result.*LIME-REPORT/,
      );
    }
  });
