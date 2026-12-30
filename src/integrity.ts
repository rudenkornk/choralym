import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";

export class IntegrityError extends Error {
  constructor(message: string) {
    super(`Artifact integrity violation: ${message}`);
  }
}

// Store write bits separately so sealing a publication doesn't change its logical digest.
export type Modes = Record<string, number>;

export function digest(
  path: string,
  directory: boolean,
  skip?: ReadonlySet<string>,
  sealed?: Modes,
) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  function visit(file: string, dir?: boolean) {
    const stat = lstatSync(file);
    const key = file.slice(path.length);
    if (sealed && stat.mode & 0o222)
      throw new IntegrityError(`Expected a read-only copy: ${file}`);
    const mode = stat.mode | (sealed ? (sealed[key] ?? 0o200) : 0);
    if (stat.isDirectory() && dir !== false) {
      hash.update(`d${mode}:`);
      for (const entry of readdirSync(file).sort()) {
        const child = join(file, entry);
        if (skip?.has(child)) continue;
        hash.update(JSON.stringify(entry));
        visit(child);
      }
      hash.update(";");
    } else if (stat.isFile() && !dir) {
      hash.update(`f${mode}:${stat.size}:`);
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        let count;
        while ((count = readSync(fd, buffer)) > 0)
          hash.update(buffer.subarray(0, count));
      } finally {
        closeSync(fd);
      }
    } else throw Error(`Unexpected file type: ${file}`);
  }
  visit(path, directory);
  return hash.digest("hex");
}

export function setAccess(path: string, restore?: Modes, writable = false) {
  const modes: Modes = {};
  function visit(file: string) {
    const stat = lstatSync(file);
    if (!stat.isFile() && !stat.isDirectory())
      throw new IntegrityError(`Unexpected file type: ${file}`);
    const key = file.slice(path.length);
    if (restore) {
      chmodSync(
        file,
        (stat.mode & 0o555) | (restore[key] ?? 0o200) | (writable ? 0o200 : 0),
      );
    } else {
      const bits = stat.mode & 0o222;
      if (bits !== 0o200) modes[key] = bits;
      chmodSync(file, stat.mode & 0o555);
    }
    if (stat.isDirectory())
      for (const entry of readdirSync(file)) visit(join(file, entry));
  }
  visit(path);
  return modes;
}
