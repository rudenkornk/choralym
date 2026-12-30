import { defined } from "./lookup.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { z } from "zod";

export const name = z
  .string()
  .regex(/^[a-zA-Z][\w-]*$/)
  .refine((s) => !(s in Object.prototype));
export const identifier = name.refine(
  (s) => !["workflow_dir", "artifacts_dir", "node", "sender"].includes(s),
);
export const relativePath = z
  .string()
  .refine(
    (s) =>
      !s.includes("\0") &&
      s.split("/").every((p) => p !== "" && p !== ".." && p !== "."),
    "Expected a relative path without . or .. components",
  );

const scalar = {
  integer: z.int(),
  number: z.number(),
  boolean: z.boolean(),
  string: z.string(),
  text: z.string(),
  markdown: z.string(),
  json: z.json(),
  yaml: z.json(),
};
const valueType = z.enum([
  "integer",
  "number",
  "boolean",
  "string",
  "text",
  "markdown",
  "json",
  "yaml",
]);
const type = valueType.or(z.enum(["file", "directory", "worktree"]));
const schema = relativePath.refine(
  (s) => /\.(json|ts)$/.test(s),
  "Expected .json or .ts",
);
function resolveType<T extends z.infer<typeof type>>(spec: {
  type?: T | undefined;
  schema?: string | undefined;
}) {
  if (spec.schema && spec.type && !["json", "yaml"].includes(spec.type))
    throw Error("Schemas require json or yaml");
  if (!spec.type && !spec.schema) throw Error("Specify type or schema");
  return spec.type ?? ("json" as const);
}
const declaration = z.strictObject({
  schema: schema.optional(),
  type: type.optional(),
  location: z.string().optional(),
  initial: z.json().optional(),
});
const extensions: Record<string, string> = {
  text: ".txt",
  markdown: ".md",
  json: ".json",
  yaml: ".yaml",
  directory: "",
  file: "",
};
export function artifact(
  key: string,
  decl: z.infer<typeof declaration> | z.infer<typeof type>,
) {
  const d: z.infer<typeof declaration> =
    typeof decl === "string" ? { type: decl } : decl;
  const kind = resolveType(d);
  if (kind === "worktree") {
    if (d.location !== undefined || d.initial !== undefined)
      throw Error("Worktrees cannot specify location or initial");
    if (["read", "write", "none"].includes(key))
      throw Error(`Reserved workspace mode: ${key}`);
    return { ...d, type: kind, storage: "worktree", path: undefined } as const;
  }
  const storage =
    d.location === "inline"
      ? "inline"
      : d.location?.startsWith("workspace:")
        ? "workspace"
        : "managed";
  const path =
    storage === "inline"
      ? undefined
      : (d.location?.replace(/^(managed|workspace):/, "") ??
        key + (extensions[kind] ?? ".json"));
  if (path !== undefined && !(storage === "workspace" && !path))
    relativePath.parse(path);
  if (storage === "workspace" && d.initial !== undefined)
    throw Error("Cannot initialize workspace files");
  if ((storage === "inline" || d.initial !== undefined) && !(kind in scalar))
    throw Error(
      "Files and directories require filesystem storage and cannot have initial values",
    );
  return { ...d, type: kind, storage, path };
}
export const artifactSpec = z.union([type, declaration]);
export type Artifact = ReturnType<typeof artifact> & {
  external?: "required" | "optional";
};
export type Schemas = Record<string, string>;
type Check = (value: unknown) => Promise<void>;

// A checkpoint pins the local TypeScript module graph, including custom refinements.
async function bundle(file: string) {
  const result = await Bun.build({
    entrypoints: [file],
    target: "bun",
    plugins: [
      {
        name: "workflow-zod",
        setup(builder) {
          builder.onResolve({ filter: /^zod$/ }, () => ({
            path: import.meta.resolve("zod"),
            external: true,
          }));
        },
      },
    ],
  });
  if (!result.success || !result.outputs[0])
    throw Error(result.logs.map((l) => l.message).join("\n"));
  return await result.outputs[0].text();
}

async function validator(path: string, source: string): Promise<Check> {
  if (path.endsWith(".ts")) {
    const mod: unknown = await import(
      `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
    );
    if (
      !mod ||
      typeof mod !== "object" ||
      !("default" in mod) ||
      !(mod.default instanceof z.ZodType)
    )
      throw Error("Expected a default Zod schema export");
    const schema = mod.default;
    return async (value) => {
      await schema.parseAsync(value);
    };
  }
  const spec = JSON.parse(source) as boolean | { $schema?: string };
  const ajv =
    typeof spec === "object" && spec.$schema?.includes("2020-12")
      ? new Ajv2020({ allErrors: true })
      : new Ajv({ allErrors: true });
  const valid = ajv.compile(spec);
  return async (value) => {
    if (!(await Promise.resolve(valid(value))))
      throw Error(ajv.errorsText(valid.errors));
  };
}

export async function validators(
  flow: {
    directory: string;
    schemas: Schemas;
    artifacts: Record<string, Artifact>;
  },
  loading = false,
) {
  const checks = new Map<string, Check>();
  for (const { schema: path } of Object.values(flow.artifacts)) {
    if (!path || checks.has(path)) continue;
    try {
      const file = join(flow.directory, path);
      if (loading)
        flow.schemas[path] = path.endsWith(".ts")
          ? await bundle(file)
          : readFileSync(file, "utf8");
      const source = flow.schemas[path];
      if (source === undefined) throw Error(`Missing schema: ${path}`);
      checks.set(path, await validator(path, source));
    } catch (e) {
      throw Error(`${path}: ${String(e)}`, { cause: e });
    }
  }
  async function check(key: string, spec: Artifact, value: unknown) {
    try {
      if (
        spec.type === "file" ||
        spec.type === "directory" ||
        spec.type === "worktree"
      )
        throw Error("Expected a filesystem artifact");
      scalar[spec.type].parse(value);
      if (spec.schema)
        await defined(checks.get(spec.schema), spec.schema)(value);
    } catch (e) {
      throw Error(
        `${key}${spec.schema ? ` (${spec.schema})` : ""}: ${String(e)}`,
        { cause: e },
      );
    }
  }
  if (loading) {
    for (const [key, d] of Object.entries(flow.artifacts))
      if (d.initial !== undefined) await check(key, d, d.initial);
  }
  return check;
}
export type Validate = Awaited<ReturnType<typeof validators>>;
