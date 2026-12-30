import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SessionRequest } from "@opencode/plugin/promise/session";
import { instructionFilter } from "../src/instructions.ts";

const text = (text: string) => ({ type: "text" as const, text });
const section = (path: string, body: string) =>
  `Instructions from: ${path}\n${body}`;

void test("select global and local files independently within OpenCode's instruction source", (t) => {
  const home = mkdtempSync(join(tmpdir(), "instructions-"));
  t.after(() => rmSync(home, { recursive: true }));
  const config = join(home, "settings");
  mkdirSync(join(config, "opencode"), { recursive: true });
  const target = join(home, "shared.md");
  writeFileSync(target, "personal");
  symlinkSync(target, join(config, "opencode/AGENTS.md"));
  const filter = instructionFilter(home, config);
  const global = section(target, "personal");
  const local = section("/project/AGENTS.md", "project\n\nanother paragraph");
  const parent = section("/CLAUDE.md", "ancestor");
  const extra = section("/project/guide.md", "configured");
  const files = [global, local, parent, extra].join("\n\n");
  for (const globalInstructions of [false, true]) {
    for (const localInstructions of [false, true]) {
      const instructions = [{ key: "core/instructions", text: files }];
      const request = {
        system: [
          {
            ...text(`skills\n\n${files}\n\ndate`),
            metadata: { experimental: { instructions } },
          },
        ],
        messages: [],
      } as unknown as SessionRequest;
      filter(request, { globalInstructions, localInstructions });
      assert.equal(
        request.system[0]?.text,
        [
          "skills",
          ...(globalInstructions ? [global] : []),
          ...(localInstructions ? [local, parent] : []),
          extra,
          "date",
        ].join("\n\n"),
      );
    }
  }
});

void test("filter instruction changes, nested discovery and checkpoint replay without rewriting chat", () => {
  const filter = instructionFilter("/home/user", "/config");
  const fallback = section("/home/user/.claude/CLAUDE.md", "personal");
  const update = `The instructions changed:\n${fallback}`;
  const project =
    "The instructions from /project/AGENTS.md changed. Here's the diff:\n```diff\n+edit\n```";
  const nested = section("/project/lib/AGENTS.md", "child\n\nmore");
  const recent = `[User]: task\n\n[Synthetic context]: ${nested}\n\n[Assistant]: done\n\n[Synthetic context]: report`;
  const checkpoint = (history: string) =>
    `<summary>memory</summary>\n<recent-context>\n${history}\n</recent-context>`;
  const chat = { role: "user", content: [text(nested)] };
  const discovery = {
    ...chat,
    metadata: { instruction: { paths: ["/project/lib/AGENTS.md"] } },
  };
  const system = (value: string) => ({
    role: "system",
    content: [text(value)],
  });
  const replay = {
    role: "user",
    content: [text(checkpoint(recent))],
    metadata: { recent },
  };
  const messages = [system(`${update}\n\n${project}`), chat, discovery, replay];
  function run(localInstructions: boolean) {
    const request = { system: [], messages } as unknown as SessionRequest;
    filter(request, { globalInstructions: false, localInstructions });
    return request.messages;
  }
  assert.deepEqual(run(true), [system(project), chat, discovery, replay]);
  assert.deepEqual(run(false), [
    chat,
    {
      ...replay,
      content: [
        text(
          checkpoint(
            "[User]: task\n\n[Assistant]: done\n\n[Synthetic context]: report",
          ),
        ),
      ],
    },
  ]);
});
