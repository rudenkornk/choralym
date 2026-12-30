import { lookup } from "./lookup.ts";
import { lstatSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  outputNames,
  workspacePath,
  type Bindings,
  type Contract,
  type Area,
} from "./artifacts.ts";
import { digest, IntegrityError } from "./integrity.ts";
import type { Artifact } from "./types.ts";

export type Baseline = { path: string; hash: string | null }[];

function contains(parent: string, path: string) {
  return (
    path === parent ||
    path.startsWith(parent.endsWith(sep) ? parent : parent + sep)
  );
}

export function editPolicy(
  root: string,
  mode: "write" | "read" | "none",
  stateDir: string,
  otherTrees: string[],
  area: Area,
  canEdit: (path: string) => boolean,
) {
  const project = realpathSync(root);
  const work = realpathSync(area.link);
  const state = realpathSync(stateDir);
  const outputs = Object.values(area.outputs).filter(
    (e) => e.path && contains(area.link, e.path),
  );
  return (resource: string) => {
    const file = resolve(root, resource);
    // OpenCode may present either the stable link or its canonical target.
    const alias = contains(area.link, file) ? area.link : work;
    if (contains(alias, file)) {
      const path = relative(alias, file);
      if (
        !outputs.some((e) =>
          e.type === "directory"
            ? e.path && contains(e.path, join(area.link, path))
            : e.path === join(area.link, path),
        )
      )
        return false;
      return realpathSync(area.link) === work && safeTarget(work, path);
    }
    if (mode !== "write") return false;
    const path = relative(contains(root, file) ? root : project, file);
    const target = resolve(project, path);
    if (!contains(project, target) || !safeTarget(project, path)) return false;
    if (contains(state, target) && !contains(state, project)) return false;
    if (
      otherTrees.some(
        (tree) => contains(project, tree) && contains(tree, target),
      )
    )
      return false;
    return canEdit(join(root, path));
  };
}

function safeTarget(root: string, path: string) {
  try {
    const stat = lstatSync(workspacePath(root, path), {
      throwIfNoEntry: false,
    });
    return !stat || (stat.isFile() && stat.nlink === 1);
  } catch {
    return false;
  }
}

export function workspaceGuard(
  root: string,
  specs: Record<string, Artifact>,
  bindings: Bindings,
  possible: string[],
  required: string[],
) {
  const entries = Object.entries(specs).flatMap(([key, spec]) => {
    const path = spec.path === "" ? bindings[key]?.path : spec.path;
    return spec.storage === "workspace" && path
      ? [{ key, path: join(root, path) }]
      : [];
  });
  const paths = new Set(entries.map((e) => e.path));
  function targets(keys: string[]) {
    return new Set(
      entries.filter((e) => keys.includes(e.key)).map((e) => e.path),
    );
  }
  const writable = targets(possible);
  const unconditional = targets(
    required.filter((key) => lookup(specs, key).path),
  );
  const ordered = [...paths].sort((a, b) => b.length - a.length);
  function canEdit(path: string) {
    const owner = ordered.find((p) => contains(p, path));
    return !owner || writable.has(owner);
  }

  // Each declaration owns its subtree up to the next, more specific declaration.
  function fingerprint(path: string) {
    try {
      workspacePath(root, relative(root, path));
      const stat = lstatSync(path, { throwIfNoEntry: false });
      return stat ? digest(path, stat.isDirectory(), paths) : null;
    } catch (error) {
      throw new IntegrityError(`${path}: ${String(error)}`);
    }
  }
  function capture(): Baseline {
    return [...paths]
      .filter((path) => !unconditional.has(path))
      .map((path) => ({ path, hash: fingerprint(path) }));
  }
  function verify(
    baseline: Baseline,
    contract?: Contract,
    values: Record<string, unknown> = {},
  ) {
    const keys = contract ? outputNames(contract) : possible;
    const allowed = targets(keys);
    const occupied = new Set(paths);
    for (const key of keys) {
      const value = values[key];
      if (
        lookup(specs, key).storage !== "workspace" ||
        lookup(specs, key).path ||
        !value ||
        typeof value !== "object" ||
        !("path" in value) ||
        typeof value.path !== "string"
      )
        continue;
      const target = workspacePath(root, value.path);
      const old = entries.find((e) => e.key === key);
      if (old?.path === target) continue;
      if (old) allowed.delete(old.path);
      for (const path of occupied) {
        if (contains(path, target) || contains(target, path))
          throw new IntegrityError(
            `Dynamic output ${key} (${target}) overlaps ${path}`,
          );
      }
      occupied.add(target);
    }
    const changed = baseline.filter(
      ({ path, hash }) => !allowed.has(path) && fingerprint(path) !== hash,
    );
    if (changed.length)
      throw new IntegrityError(
        changed
          .map(
            ({ path }) =>
              `${entries
                .filter((e) => e.path === path)
                .map((e) => e.key)
                .join(", ")} (${path}) changed`,
          )
          .join("\n"),
      );
  }
  return { capture, verify, canEdit };
}
