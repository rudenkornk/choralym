import { readFileSync, writeFileSync } from "node:fs";
if (!process.env.WORKFLOW_CONTEXT || !process.env.WORKFLOW_RESULT)
  throw Error("Missing workflow environment");
/** @type {unknown} */
const context = JSON.parse(readFileSync(process.env.WORKFLOW_CONTEXT, "utf8"));
const { inputs } = /** @type {{inputs:{headline:{path:string}}}} */ (context);
const text = readFileSync(inputs.headline.path, "utf8");
if (!text.trim() || text.length > 80 || text.includes("\n"))
  writeFileSync(
    process.env.WORKFLOW_RESULT,
    JSON.stringify({
      route: "shorten",
      message: "Write one nonempty line of at most 80 characters.",
    }),
  );
else
  writeFileSync(
    process.env.WORKFLOW_RESULT,
    JSON.stringify({ route: "valid" }),
  );
