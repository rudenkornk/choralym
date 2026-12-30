import { readFileSync, writeFileSync } from "node:fs";
const { dialogue, outputs } = JSON.parse(
  readFileSync(process.env.WORKFLOW_CONTEXT, "utf8"),
);
writeFileSync(outputs.note.path, `# Note\n\n${dialogue.text}\n`);
