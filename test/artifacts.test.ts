import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  statSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repository } from "../src/artifacts.ts";
import { artifact, validators } from "../src/types.ts";
import { execFileSync } from "node:child_process";

void test("seal managed trees, restore writable output copies and detect tampering", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "sealed-"));
  t.after(() => {
    execFileSync("chmod", ["-R", "u+w", root]);
    rmSync(root, { recursive: true });
  });
  const artifacts = { bundle: artifact("bundle", "directory") };
  const repo = repository(root, join(root, "state"), artifacts, async () => {});
  const initial = repo.prepare({}, "1", "writer", [], ["bundle"]);
  const bundle = initial.outputs.bundle!.path!;
  mkdirSync(bundle);
  writeFileSync(join(bundle, "run"), "original");
  chmodSync(join(bundle, "run"), 0o775);
  const bindings = await initial.publish({ outputs: ["bundle"] }, {}, "");
  const published = bindings.bundle!.path!;
  const reader = repo.prepare(bindings, "2", "reader", ["bundle"], []);
  const copy = reader.inputs.bundle!.path!;
  for (const path of [copy, published]) {
    assert.equal(statSync(path).mode & 0o222, 0);
    assert.equal(statSync(join(path, "run")).mode & 0o777, 0o555);
  }
  const writer = repo.prepare(bindings, "3", "writer", ["bundle"], ["bundle"]);
  assert.equal(
    statSync(join(writer.outputs.bundle!.path!, "run")).mode & 0o777,
    0o775,
  );
  assert.deepEqual(
    await writer.publish({ outputs: ["bundle"] }, {}, ""),
    bindings,
  );
  chmodSync(join(copy, "run"), 0o755);
  writeFileSync(join(copy, "run"), "modified");
  chmodSync(join(copy, "run"), 0o555);
  await assert.rejects(
    reader.publish({}, {}, ""),
    /integrity violation.*bundle/,
  );
  assert.equal(readFileSync(join(published, "run"), "utf8"), "original");
  chmodSync(join(published, "run"), 0o755);
  assert.throws(
    () => repo.prepare(bindings, "4", "reader", ["bundle"], []),
    /integrity violation.*bundle/,
  );
});

void test("publish validated versions through a stable working directory and pin schemas", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "artifacts-"));
  t.after(() => rmSync(root, { recursive: true }));
  const artifacts = {
    plan: artifact("plan", {
      schema: "plan.json",
      location: "planning/current.json",
      initial: [1],
    }),
    count: artifact("count", {
      type: "integer",
      location: "inline",
      initial: 0,
    }),
    file: artifact("file", { type: "text", location: "workspace:" }),
  };
  writeFileSync(
    join(root, "plan.json"),
    JSON.stringify({ type: "array", items: { type: "integer" } }),
  );
  const flow = { directory: root, artifacts, schemas: {} };
  await validators(flow, true);
  rmSync(join(root, "plan.json"));
  const store = repository(
    root,
    join(root, "state"),
    artifacts,
    await validators(JSON.parse(JSON.stringify(flow)) as typeof flow),
  );
  const initial = await store.initialize();
  const contract = { outputs: ["plan", "count"] };
  const first = store.prepare(
    initial,
    "1",
    "writer",
    ["plan"],
    contract.outputs,
  );
  const path = first.inputs.plan!.path!;
  assert.equal(path, join(first.link, "planning/current.json"));
  writeFileSync(path, '["oops"]');
  await assert.rejects(
    first.publish(contract, { count: true }, ""),
    /integer[\s\S]*count/,
  );
  writeFileSync(path, "[2]");
  const next = await first.publish(contract, { count: 1 }, "");
  writeFileSync(path, "[]");
  assert.equal(readFileSync(initial.plan!.path!, "utf8"), "[1]");
  const second = store.prepare(
    next,
    "2",
    "writer",
    ["plan", "count"],
    contract.outputs,
  );
  assert.equal(second.inputs.count!.value, 1);
  assert.equal(second.inputs.plan!.path, path);
  assert.equal(readFileSync(path, "utf8"), "[2]");
  assert.deepEqual(await second.publish(contract, { count: 1 }, ""), next);
  symlinkSync(root, join(root, "outside"));
  const third = store.prepare(next, "3", "writer", [], ["file"]);
  await assert.rejects(
    third.publish(
      { outputs: ["file"] },
      { file: { path: "outside/data" } },
      "",
    ),
    /symlink/,
  );
});
