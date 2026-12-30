import { Rpc } from "@opencode/plugin/rpc";

const errors = {
  failed: { type: "object", additionalProperties: false },
} as const;

export const probe = Rpc.define({
  id: "choralym-probe",
  methods: {
    start: {
      input: { type: "object", additionalProperties: false },
      output: { type: "string" },
      errors,
    },
    finish: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          approve: { type: "boolean" },
        },
        required: ["sessionID", "approve"],
        additionalProperties: false,
      },
      output: { type: "string" },
      errors,
    },
  },
  events: {},
});
