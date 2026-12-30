import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";
import type { Status } from "./runner.ts";

const revision = z.string();
const id = z.uuid();
const command = z.union([
  z.strictObject({
    action: z.literal("extend"),
    id,
    revision,
    amount: z.int().positive().nullable(),
  }),
  z.strictObject({
    action: z.literal("start"),
    name: z.string(),
  }),
  z.strictObject({
    action: z.enum(["resume", "retry", "pause", "cancel", "cleanup"]),
    id,
    revision,
  }),
  z.strictObject({
    action: z.literal("answer"),
    id,
    revision,
    answer: z.strictObject({ choice: z.string(), text: z.string().optional() }),
  }),
]);

export type Command = z.infer<typeof command>;

export const api = Rpc.define({
  id: "workflows",
  methods: {
    validate: {
      input: z.strictObject({ name: z.string() }),
      output: z.string(),
      errors: { failed: z.strictObject({}) },
    },
    list: { input: z.strictObject({}), output: z.array(z.string()) },
    tools: { input: z.strictObject({}), output: z.array(z.string()) },
    runs: {
      input: z.strictObject({}),
      output: z.array(z.custom<NonNullable<Status>>()),
    },
    status: {
      input: z.strictObject({ id }),
      output: z.custom<NonNullable<Status> | null>(),
    },
    run: {
      input: command,
      output: z.custom<NonNullable<Status>>(),
      errors: { failed: z.strictObject({}) },
    },
  },
  events: {
    changed: { schema: z.strictObject({ directory: z.string(), id }) },
    present: { schema: z.strictObject({ revision, runID: id, id }) },
  },
});
