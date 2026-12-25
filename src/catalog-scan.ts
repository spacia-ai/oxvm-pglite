import type { VmFiles } from "./vm-fs.ts";

type Metadata = Pick<VmFiles, "lstat" | "batch">;
type Stat = ReturnType<VmFiles["lstat"]>;

const batchSize = 64; // LinuxSyncFiles.batch limit
const maxEntries = 4096;

// During PostgreSQL startup a directory walk asks for hundreds of consecutive
// lstat results. Only look ahead within a single listing of relation files.
// No database contents, permissions or timestamps are inferred from names.
export function catalogScan(root: string, io: Metadata) {
  let active = true;
  let paths: string[] = [];
  const offsets = new Map<string, number>();
  const pending = new Map<string, Stat>();

  const reset = () => {
    if (paths.length === 0) return;
    paths = [];
    offsets.clear();
    pending.clear();
  };
  const finish = () => {
    active = false;
    reset();
  };
  const listed = (directory: string, names: readonly string[]) => {
    reset();
    if (!active || io.batch === undefined || names.length < 16 || names.length > maxEntries) return;
    if (!directory.startsWith(root + "/")) return;
    const relative = directory.slice(root.length + 1);
    if (!/^(?:global|base\/[0-9]+)$/u.test(relative)) return;
    for (const name of names) {
      if (name.length > 64 || !/^\d+(?:_(?:fsm|vm|init))?(?:\.\d+)?$/u.test(name)) continue;
      const path = directory + "/" + name;
      offsets.set(path, paths.length);
      paths.push(path);
    }
  };

  function load(start: number): void {
    if (io.batch === undefined) return;
    const group = paths.slice(start, start + batchSize);
    pending.clear();
    try {
      const { results, error } = io.batch(group.map(path => ({ kind: "lstat", path })));
      if (error !== undefined || results.length !== group.length) { reset(); return; }
      for (const [index, result] of results.entries()) {
        const path = group[index];
        if (path === undefined || result.kind !== "lstat") { reset(); return; }
        pending.set(path, result.stat);
        offsets.delete(path);
      }
    } catch {
      // Only a speculative read failed. The exact lstat below still reports
      // any real file error. No mutation or durability barrier is retried.
      reset();
    }
  }

  const lstat: VmFiles["lstat"] = path => {
    if (!active || typeof path !== "string") return io.lstat(path);
    const start = offsets.get(path);
    if (start !== undefined) load(start - start % batchSize);
    const value = pending.get(path);
    pending.delete(path);
    return value ?? io.lstat(path);
  };
  return { listed, lstat, reset, finish, get active() { return active; } };
}

/** Decorate raw lookups below the POSIX adapter. It still owns buffered lengths and durability. */
export function startupFiles(files: VmFiles, root: string) {
  if (files.batch === undefined) return { files, finish: () => undefined };
  const scan = catalogScan(root, files);
  const batch = files.batch.bind(files);
  const pwrite = files.pwrite?.bind(files);
  function next() {
    scan.reset();
    return files;
  }
  const access: VmFiles = {
    lstat: scan.lstat,
    readdir(path) {
      const entries = next().readdir(path);
      if (scan.active && typeof path === "string" && entries.length <= maxEntries) {
        scan.listed(path, entries.map(item => item.name));
      }
      return entries;
    },
    open: (...args) => next().open(...args),
    close: fd => { next().close(fd); },
    read: (...args) => next().read(...args),
    seek: (...args) => next().seek(...args),
    fstat: fd => next().fstat(fd),
    write: (...args) => next().write(...args),
    fsync: fd => { next().fsync(fd); },
    mkdir: (...args) => { next().mkdir(...args); },
    rename: (...args) => { next().rename(...args); },
    unlink: (...args) => { next().unlink(...args); },
    chmod: (...args) => { next().chmod(...args); },
    truncate: (...args) => { next().truncate(...args); },
    utimes: (...args) => { next().utimes(...args); },
    batch(ops) { scan.reset(); return batch(ops); },
    ...(pwrite === undefined ? {} : { pwrite(...args) { scan.reset(); return pwrite(...args); } }),
    ...(files.pread === undefined ? {} : { pread: files.pread.bind(files) }),
    ...(files.fdatasync === undefined ? {} : { fdatasync: files.fdatasync.bind(files) }),
  };
  return { files: access, finish: scan.finish };
}
