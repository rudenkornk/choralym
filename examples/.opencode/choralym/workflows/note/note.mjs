import { readFileSync, writeFileSync } from "node:fs";
if (!process.env.WORKFLOW_CONTEXT) throw Error("Missing workflow context");
/** @type {{dialogue:{text:string},outputs:{note:{path:string}}}} */
const { dialogue, outputs } = JSON.parse(
  readFileSync(process.env.WORKFLOW_CONTEXT, "utf8"),
);
writeFileSync(outputs.note.path, `# Note\n\n${dialogue.text}\n`);
