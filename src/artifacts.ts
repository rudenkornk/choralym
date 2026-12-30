import { defined, lookup } from "./lookup.ts";
import { randomUUID } from "node:crypto";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { parse, stringify } from "yaml";
import { relativePath, type Artifact, type Validate } from "./types.ts";
import { digest, IntegrityError, setAccess, type Modes } from "./integrity.ts";
import type { Revision } from "./worktrees.ts";

export type Binding = {
  version: number;
  path?: string;
  value?: unknown;
  digest?: string;
  modes?: Modes;
  revision?: Revision;
  source?: string;
  snapshot?: string;
};
export type Bindings = Record<string, Binding>;
export type Contract = { outputs?: string[] | undefined };
export function outputNames(c: Contract) {
  return (c.outputs ?? [])
    .filter((k) => k !== "$response:$message")
    .map((k) => k.replace(/^\$response:/, ""));
}
export function captures(c: Contract, key: string) {
  return c.outputs?.includes(`$response:${key}`);
}
export const inputName = (key: string) => key.replace(/\?$/, "");
export function workspacePath(root: string, path: string) {
  let file = root;
  for (const part of relativePath.parse(path).split("/")) {
    file = join(file, part);
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
      throw Error(`Unexpected symlink: ${file}`);
  }
  return file;
}
export function verifyCopy(
  key: string,
  spec: Artifact,
  binding: Binding,
  file: string,
) {
  try {
    if (
      digest(file, spec.type === "directory", undefined, binding.modes) !==
      binding.digest
    )
      throw Error("contents or mode changed");
  } catch (error) {
    throw new IntegrityError(`${key} (${file}): ${String(error)}`);
  }
}
function decode(spec: Artifact, text: string): unknown {
  switch (spec.type) {
    case "text":
    case "markdown":
    case "string":
      return text;
    case "yaml":
      return parse(text, { maxAliasCount: 0 });
    default:
      return JSON.parse(text);
  }
}
function encode(spec: Artifact, value: unknown) {
  if (spec.type === "yaml") return stringify(value);
  if (["text", "string", "markdown"].includes(spec.type)) return String(value);
  return JSON.stringify(value);
}
export type Entry = {
  type: string;
  driver?: string;
  revision?: Revision;
  path?: string;
  value?: unknown;
  version?: number;
  schema?: string;
};
export type Entries = Record<string, Entry>;

export function repository(
  root: string,
  base: string,
  specs: Record<string, Artifact>,
  validate: Validate,
  tree?: { name: string; driver: string },
) {
  function materialize(bindings: Bindings, reads: string[]) {
    if (!tree) return;
    for (const key of reads.map(inputName)) {
      const binding = bindings[key];
      if (!binding?.snapshot || binding.source === tree.name) continue;
      verifyCopy(key, lookup(specs, key), binding, binding.snapshot);
      if (!binding.path) throw Error(`Missing snapshot path for ${key}`);
      const target = workspacePath(root, binding.path);
      if (
        binding.path
          .split("/")
          .some((part) => part === ".git" || part === ".arc")
      )
        throw Error(`Invalid workspace destination: ${target}`);
      mkdirSync(dirname(target), { recursive: true });
      const tmp = join(dirname(target), `.workflow-${randomUUID()}`);
      try {
        cpSync(binding.snapshot, tmp, { recursive: true });
        setAccess(tmp, binding.modes);
        rmSync(target, { force: true, recursive: true });
        renameSync(tmp, target);
      } finally {
        rmSync(tmp, { force: true, recursive: true });
      }
    }
  }
  function prepare(
    bindings: Bindings,
    visit: string,
    owner: string,
    reads: string[],
    writes: string[],
    priorVisit?: string,
  ) {
    const dir = join(base, "visits", visit);
    const work = join(dir, "artifacts");
    mkdirSync(work, { recursive: true });
    const link = join(base, "working", owner);
    mkdirSync(dirname(link), { recursive: true });
    const tmp = link + "." + randomUUID();
    symlinkSync(work, tmp);
    renameSync(tmp, link);
    const inputs: Entries = {},
      outputs: Entries = {};
    const reading = reads.map(inputName).filter((k) => k !== "$message");
    const protectedInputs = new Map<string, string>();
    for (const key of new Set([...reading, ...writes])) {
      const spec = lookup(specs, key),
        old = bindings[key];
      const entry: Entry = { type: spec.type };
      if (old?.revision) {
        if (!tree) throw Error(`Missing driver for ${key}`);
        entry.driver = tree.driver;
        entry.revision = old.revision;
      }
      if (spec.schema) entry.schema = spec.schema;
      if (spec.storage === "managed") {
        if (!spec.path) throw Error(`Missing managed path for ${key}`);
        entry.path = join(link, spec.path);
        mkdirSync(dirname(entry.path), { recursive: true });
        if (reading.includes(key) && old) {
          if (!old.path) throw Error(`Missing published path for ${key}`);
          verifyCopy(key, spec, old, old.path);
          if (priorVisit && !writes.includes(key)) {
            const prior = workspacePath(
              join(base, "visits", priorVisit, "artifacts"),
              spec.path,
            );
            verifyCopy(key, spec, old, prior);
          }
          const copy = workspacePath(work, spec.path);
          if (!lstatSync(copy, { throwIfNoEntry: false })) {
            cpSync(old.path, copy, { recursive: true });
            if (writes.includes(key)) setAccess(copy, old.modes, true);
          }
          if (!writes.includes(key)) protectedInputs.set(key, copy);
        }
      } else if (spec.storage === "workspace") {
        const path = spec.path === "" ? old?.path : spec.path;
        if (path) entry.path = workspacePath(root, path);
      }
      if (reading.includes(key) && old)
        inputs[key] = {
          ...entry,
          version: old.version,
          ...(spec.storage === "inline" ? { value: old.value } : {}),
        };
      if (writes.includes(key)) outputs[key] = entry;
    }
    function verifyInputs() {
      for (const [key, path] of protectedInputs) {
        verifyCopy(key, lookup(specs, key), lookup(bindings, key), path);
      }
    }
    async function publish(
      contract: Contract,
      values: Record<string, unknown>,
      body: string,
    ) {
      verifyInputs();
      const next = { ...bindings };
      const names = outputNames(contract);
      for (const key of Object.keys(values))
        if (!names.includes(key)) throw Error(`Undeclared output: ${key}`);
      const problems: string[] = [];
      const copies = new Map<string, { file: string; key: string }>();
      for (const key of names) {
        try {
          const spec = lookup(specs, key),
            previous = bindings[key],
            version = (previous?.version ?? 0) + 1;
          const response = captures(contract, key);
          if (spec.storage === "inline") {
            if (response && key in values)
              throw Error("Redundant inline output for response");
            const value = response ? decode(spec, body) : values[key];
            await validate(key, spec, value);
            if (
              !previous ||
              JSON.stringify(value) !== JSON.stringify(previous.value)
            )
              next[key] = { version, value };
            continue;
          }
          let path = lookup(outputs, key).path;
          const dynamic = spec.storage === "workspace" && !spec.path;
          if (key in values) {
            const result = values[key];
            if (
              !dynamic ||
              !result ||
              typeof result !== "object" ||
              !("path" in result) ||
              typeof result.path !== "string"
            )
              throw Error("Expected a dynamic workspace path");
            path = workspacePath(root, result.path);
          }
          if (!path)
            throw Error("Supply {path: ...} for this workspace output");

          const file =
            spec.storage === "workspace"
              ? workspacePath(root, relative(root, path))
              : workspacePath(work, defined(spec.path, key));
          if (response) {
            if (!body.trim()) throw Error("Missing response body");
            const existing = lstatSync(file, { throwIfNoEntry: false });
            if (existing && (!existing.isFile() || existing.nlink !== 1))
              throw new IntegrityError(`Unsafe response destination: ${file}`);
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, body);
          }
          if (spec.type !== "file" && spec.type !== "directory") {
            if (!lstatSync(file).isFile())
              throw Error(`Expected a file at ${file}`);
            await validate(key, spec, decode(spec, readFileSync(file, "utf8")));
          }
          if (spec.storage === "workspace") {
            if (
              spec.type === "directory"
                ? !lstatSync(file).isDirectory()
                : !lstatSync(file).isFile()
            )
              throw Error(`Unexpected file type: ${file}`);
            next[key] = { path: relative(root, file), version };
            if (tree) {
              const snapshot = join(
                base,
                "published",
                key,
                randomUUID(),
                "snapshot",
              );
              next[key].digest = digest(file, spec.type === "directory");
              copies.set(snapshot, { file, key });
              next[key].source = tree.name;
              next[key].snapshot = snapshot;
            }
          } else {
            const sum = digest(file, spec.type === "directory");
            if (sum === previous?.digest) {
              if (!previous.path)
                throw Error(`Missing published path for ${key}`);
              verifyCopy(key, spec, previous, previous.path);
              continue;
            }
            const published = join(
              base,
              "published",
              key,
              randomUUID(),
              defined(spec.path, key),
            );
            copies.set(published, { file, key });
            next[key] = { version, path: published, digest: sum };
          }
        } catch (e) {
          if (e instanceof IntegrityError) throw e;
          problems.push(`${key}: ${String(e)}`);
        }
      }
      if (problems.length) throw Error(problems.join("\n"));
      for (const [published, { file, key }] of copies) {
        mkdirSync(dirname(published), { recursive: true });
        cpSync(file, published, { recursive: true });
        lookup(next, key).modes = setAccess(published);
        verifyCopy(key, lookup(specs, key), lookup(next, key), published);
      }
      return next;
    }
    return { dir, link, inputs, outputs, publish, verifyInputs };
  }
  async function initialize() {
    const names = Object.keys(specs).filter((k) => {
      const spec = lookup(specs, k);
      if (spec.external === "optional")
        return !!lstatSync(workspacePath(root, defined(spec.path, k)), {
          throwIfNoEntry: false,
        });
      return spec.external === "required" || spec.initial !== undefined;
    });
    if (!names.length) return {};
    const area = prepare({}, "initial", "initial", [], names);
    const values: Record<string, unknown> = {};
    for (const key of names) {
      const spec = lookup(specs, key);
      if (spec.storage === "inline") values[key] = spec.initial;
      if (spec.storage === "managed")
        writeFileSync(
          defined(lookup(area.outputs, key).path, key),
          encode(spec, spec.initial),
        );
    }
    return area.publish({ outputs: names }, values, "");
  }
  return { prepare, initialize, materialize };
}
export type Area = ReturnType<ReturnType<typeof repository>["prepare"]>;
