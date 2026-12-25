import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { kit } from "@oxvm/sdk/wasm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/storage.ts";
import type { KitPosix } from "../src/ports.ts";
import { VMPostgresFS } from "../src/vm-fs.ts";
import { createNodeFiles } from "./support/node-files.ts";
import type { NodeFilesHarness } from "./support/node-files.ts";

let base = "";
let harness: NodeFilesHarness;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pglite-buffered-")));
  harness = createNodeFiles();
});
afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe("Wave 2 lazy initdb and buffered POSIX FS delegation", () => {
  it.each(["clean", "interrupted"])("skips initdb and preserves rows after a %s shutdown", async shutdown => {
    const dataDir = path.join(base, "pgdata");
    const stagingDir = path.join(base, "_oxidevm", "pgdata-migrating");
    fs.mkdirSync(path.join(base, "_oxidevm"));
    let initdbCompiles = 0;
    const initdbBytes = fs.readFileSync(path.join(import.meta.dirname, "../node_modules/@electric-sql/pglite/dist/initdb.wasm"));
    const compileInitdb = async (): Promise<WebAssembly.Module> => {
      initdbCompiles++;
      return WebAssembly.compile(initdbBytes);
    };

    const first = await openDatabase(
      { files: harness.files, kit, log: () => undefined },
      { dataDir, stagingDir, pglite: {}, compileInitdb },
    );
    expect(first.origin).toBe("created");
    expect(initdbCompiles).toBe(1);
    await first.db.exec("CREATE TABLE lazy_check(v int); INSERT INTO lazy_check VALUES (99);");
    // Preserve the flushed files before clean shutdown. Reopening this copy
    // exercises the relation scan PostgreSQL performs after interruption.
    const interrupted = path.join(base, "interrupted");
    if (shutdown === "interrupted") fs.cpSync(dataDir, interrupted, { recursive: true });
    await first.db.close();

    // Second open on existing dataDir must NOT compile initdb.wasm at all!
    const scans: number[] = [];
    const files = {
      ...harness.files,
      batch(ops: Parameters<typeof harness.files.batch>[0]) {
        if (ops.every(op => op.kind === "lstat")) scans.push(ops.length);
        return harness.files.batch(ops);
      },
    };
    const second = await openDatabase(
      { files, kit, log: () => undefined },
      { dataDir: shutdown === "interrupted" ? interrupted : dataDir, stagingDir, pglite: {}, compileInitdb },
    );
    expect(second.origin).toBe("existing");
    expect(initdbCompiles).toBe(1);
    expect((await second.db.query("SELECT v FROM lazy_check")).rows).toEqual([{ v: 99 }]);
    await second.db.close();
    if (shutdown === "interrupted") expect(scans.some(size => size > 1)).toBe(true);
    expect(scans.every(size => size <= 64)).toBe(true);
  });

  it("delegates all PostgreSQL I/O to host.kit.posix when supplied by the SDK", async () => {
    const dataDir = path.join(base, "buffered-pgdata");
    fs.mkdirSync(dataDir);
    let bufferedCreated = 0;
    let emscriptenCreated = 0;
    let flushes = 0;

    // Minimal recording KitPosix backed by a standard VMPostgresFS to verify delegation end-to-end.
    const posix: KitPosix = {
      bufferedFs(files, options) {
        bufferedCreated++;
        expect(options.mode).toBe("exclusive");
        const inner = new VMPostgresFS(options.root, { files, errno: kit.errno, directory: kit.directory });
        return {
          root: options.root,
          flushSync() { flushes++; inner.flushSync(); },
          closeAll() { void inner.closeFs(); },
        };
      },
      emscriptenFs(buffered, options) {
        emscriptenCreated++;
        const inner = new VMPostgresFS(buffered.root, { files: harness.files, errno: options?.errno ?? kit.errno, directory: kit.directory });
        return {
          buffered,
          chmod: (p, m) => { inner.chmod(p, m); },
          utimes: (p, a, m) => { inner.utimes(p, a, m); },
          truncate: (p, l) => { inner.truncate(p, l); },
          open: (p, m, perm) => inner.open(p, m, perm),
          close: fd => { inner.close(fd); },
          lstat: p => inner.lstat(p),
          fstat: fd => inner.fstat(fd),
          mkdir: (p, o) => { inner.mkdir(p, o); },
          readdir: p => inner.readdir(p),
          rename: (a, b) => { inner.rename(a, b); },
          unlink: p => { inner.unlink(p); },
          rmdir: p => { inner.rmdir(p); },
          read: (fd, buf, off, len, pos) => inner.read(fd, buf, off, len, pos),
          write: (fd, buf, off, len, pos) => inner.write(fd, buf, off, len, pos),
          writeFile: (p, d, o) => { inner.writeFile(p, d, o); },
          flushSync: () => { buffered.flushSync(); inner.flushSync(); },
          closeAll: () => { buffered.closeAll(); },
        };
      },
    };

    const vmfs = new VMPostgresFS(dataDir, { files: harness.files, errno: kit.errno, directory: kit.directory, posix });
    const db = await PGlite.create({ fs: vmfs });
    await db.exec("CREATE TABLE kit_posix(id int); INSERT INTO kit_posix VALUES (7);");
    expect((await db.query("SELECT id FROM kit_posix")).rows).toEqual([{ id: 7 }]);
    expect(bufferedCreated).toBe(1);
    expect(emscriptenCreated).toBe(1);
    expect(flushes).toBeGreaterThan(0);
    await db.close();
  });
});
