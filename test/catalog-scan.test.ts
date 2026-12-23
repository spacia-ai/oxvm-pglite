import { strict as assert } from "node:assert";
import { it } from "vitest";
import type { SyncFiles as Files } from "../src/ports.ts";
import { createNodeFiles } from "./support/node-files.ts";
import { catalogScan, startupFiles } from "../src/catalog-scan.ts";

const root = "/workspace/pgdata";
const dir = root + "/base/5";
const names = Array.from({ length: 310 }, (_, index) => String(1000 + index));
const file = (name: string) => dir + "/" + name;
const stat = (id: number) => ({
  device: 1n, inode: BigInt(id), links: 1n, mode: 0o100600, uid: 1000, gid: 1000,
  size: 8192n, accessedNs: 0n, modifiedNs: 0n, changedNs: 0n,
});
function fixture(onBatch?: Files["batch"]) {
  const calls: number[] = [];
  const singles: string[] = [];
  const io: Pick<Files, "batch" | "lstat"> = {
    batch(ops) {
      calls.push(ops.length);
      if (onBatch !== undefined) return onBatch(ops);
      return { results: ops.map(op => {
        if (op.kind !== "lstat" || typeof op.path !== "string") throw Error("Unexpected operation");
        return { kind: "lstat", stat: stat(Number(op.path.slice(dir.length + 1))) };
      }) };
    },
    lstat(path) { singles.push(String(path)); return stat(42); },
  };
  return { scan: catalogScan(root, io), calls, singles, io };
}

it("a PostgreSQL relation scan needs at most one round trip per 64 entries", () => {
  const { scan, calls, singles } = fixture();
  scan.listed(dir, names);
  assert.deepEqual(calls, []);
  for (const name of names) assert.equal(scan.lstat(file(name)).inode, BigInt(name));
  assert.deepEqual(calls, [64, 64, 64, 64, 54]);
  assert.deepEqual(singles, []);
});

it("a write, a different listing, or completing startup drops every pending lookup", () => {
  const { scan, calls } = fixture();
  for (const reset of [scan.reset, () => { scan.listed(root, names); }, scan.finish]) {
    scan.listed(dir, names);
    assert.equal(scan.lstat(file("1000")).inode, 1000n);
    reset();
    assert.equal(scan.lstat(file("1001")).inode, 42n);
  }
  scan.listed(dir, names);
  assert.equal(scan.lstat(file("1000")).inode, 42n);
  assert.equal(calls.length, 3);
});

it("incomplete or unsupported batches read the requested file normally, including errors", () => {
  for (const scanBatch of [
    () => ({ results: [], error: { index: 0, errno: 2 } }),
    () => ({ results: [] }),
    () => { throw Error("Batch unavailable"); },
  ]) {
    const { scan, io } = fixture(scanBatch);
    scan.listed(dir, names);
    assert.equal(scan.lstat(file("1000")).inode, 42n);
    io.lstat = () => { throw Error("permission denied"); };
    assert.throws(() => scan.lstat(file("1001")), /permission denied/u);
  }
});

it("the helper never speculates on control files, invalid names, small or oversized directories", () => {
  const { scan, calls } = fixture();
  scan.listed(root + "/global", ["pg_control", ".oxidevm-storage.json"]);
  scan.lstat(root + "/global/pg_control");
  for (const path of [root, root + "/pg_wal", dir + "/..", "/workspace/other/base/5"]) {
    scan.listed(path, names);
    scan.lstat(path + "/1000");
  }
  for (const files of [["1000"], Array.from({ length: 5000 }, (_, i) => String(1000 + i))]) {
    scan.listed(dir, files);
    scan.lstat(file("1000"));
  }
  scan.listed(dir, ["../PG_VERSION", "12/34", "1000\u0000", ...names]);
  for (const name of ["../PG_VERSION", "12/34", "1000\u0000"]) scan.lstat(file(name));
  assert.deepEqual(calls, []);
});

it("drops speculative metadata before a failed mutation and after startup", () => {
  const { io, calls, singles } = fixture();
  const host = {
    ...createNodeFiles().files, ...io,
    readdir: () => names.map(name => ({ name, nameBytes: new TextEncoder().encode(name), type: 8 })),
    truncate() { throw Error("Read-only"); },
  };
  const { files, finish } = startupFiles(host, root);
  files.readdir(dir);
  assert.equal(files.lstat(file("1000")).inode, 1000n);
  assert.throws(() => { files.truncate(file("1001"), 0); }, /Read-only/u);
  assert.equal(files.lstat(file("1001")).inode, 42n);
  files.readdir(dir);
  assert.equal(files.lstat(file("1000")).inode, 1000n);
  finish();
  files.readdir(dir);
  assert.equal(files.lstat(file("1001")).inode, 42n);
  assert.deepEqual(calls, [64, 64]);
  assert.deepEqual(singles, [file("1001"), file("1001")]);
});

it("leaves a host without batch support unchanged", () => {
  const files = createNodeFiles().files;
  assert.equal(Reflect.deleteProperty(files, "batch"), true);
  assert.equal(startupFiles(files, root).files, files);
});
