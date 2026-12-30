import { readFileSync, writeFileSync } from "node:fs";
if (!process.env.WORKFLOW_CONTEXT) throw Error("Missing workflow context");
/** @type {unknown} */
const context = JSON.parse(readFileSync(process.env.WORKFLOW_CONTEXT, "utf8"));
const { dialogue, outputs } =
  /** @type {{dialogue:{text:string},outputs:{note:{path:string}}}} */ (
    context
  );
writeFileSync(outputs.note.path, `# Note\n\n${dialogue.text}\n`);
