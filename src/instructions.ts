import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type {
  SessionRequest,
  SessionRequestMessage,
} from "@opencode/plugin/promise/session";
import type { Role } from "./sessions.ts";

export function isNestedInstruction(metadata?: Record<string, unknown>) {
  const entry = metadata?.instruction;
  return (
    metadata?.source === undefined &&
    typeof entry === "object" &&
    entry !== null &&
    "paths" in entry &&
    Array.isArray(entry.paths) &&
    entry.paths.length > 0
  );
}

type Policy = Pick<Role, "globalInstructions" | "localInstructions">;
type Sources = { instructions?: { key: string; text: string }[] };

// Keep explicitly configured sources when filtering discovery and subsequent edits.
function selectFiles(text: string, keep: (path: string) => boolean) {
  return text
    .split(
      /\n\n(?=Instructions from: |New instructions apply from:\n|The instructions changed:\n|The instructions from )/,
    )
    .filter((block) => {
      const path =
        /^(?:(?:New instructions apply from|The instructions changed):\n)?Instructions from: (.+)\n/.exec(
          block,
        )?.[1] ??
        /^The instructions from (.+) (?:no longer apply\.|changed\. Here's the diff:)/.exec(
          block,
        )?.[1];
      return !path || keep(path);
    })
    .join("\n\n");
}

// Compaction replays recent synthetic messages as plain text alongside the summary.
function filterRecent(
  message: Extract<SessionRequestMessage, { role: "user" }>,
) {
  const recent = message.metadata?.recent;
  if (
    typeof recent !== "string" ||
    !recent.includes("[Synthetic context]: Instructions from: ")
  )
    return message;
  const filtered = recent
    .split(
      /\n\n(?=\[(?:(?:User|Assistant|Assistant tool call|Synthetic context|Shell)\]: |Skill activated: |Attached ))/,
    )
    .filter(
      (entry) => !entry.startsWith("[Synthetic context]: Instructions from: "),
    )
    .join("\n\n");
  const content = message.content.map((part) =>
    part.type === "text"
      ? {
          ...part,
          text: part.text.replace(
            `<recent-context>\n${recent}\n</recent-context>`,
            () => `<recent-context>\n${filtered}\n</recent-context>`,
          ),
        }
      : part,
  );
  return Object.assign({}, message, { content });
}

export function instructionFilter(
  home = homedir(),
  config = process.env.XDG_CONFIG_HOME || join(home, ".config"),
) {
  const paths = [
    join(config, "opencode/AGENTS.md"),
    join(home, ".claude/CLAUDE.md"),
  ];
  const global = new Set(paths);

  return (request: SessionRequest, policy: Policy) => {
    if (policy.globalInstructions && policy.localInstructions) return;
    // Retain earlier symlink targets for history after a configuration switch.
    for (const path of paths) {
      if (existsSync(path)) global.add(realpathSync(path));
    }
    function keep(path: string) {
      if (global.has(path)) return policy.globalInstructions;
      const name = basename(path);
      return (
        policy.localInstructions ||
        (name !== "AGENTS.md" && name !== "CLAUDE.md")
      );
    }

    request.system = request.system.map((part) => {
      const sources = part.metadata?.experimental as Sources | undefined;
      const files = sources?.instructions?.find(
        (s) => s.key === "core/instructions",
      );
      if (!files) return part;
      const text = part.text.replace(files.text, () =>
        selectFiles(files.text, keep),
      );
      return { ...part, text };
    });

    request.messages = request.messages.flatMap<SessionRequestMessage>(
      (message) => {
        if (message.role === "user" && !policy.localInstructions)
          return isNestedInstruction(message.metadata)
            ? []
            : filterRecent(message);
        if (message.role !== "system") return message;
        const content = message.content
          .map((part) =>
            part.type === "text"
              ? { ...part, text: selectFiles(part.text, keep) }
              : part,
          )
          .filter((part) => part.type !== "text" || part.text);
        return content.length ? Object.assign({}, message, { content }) : [];
      },
    );
  };
}
