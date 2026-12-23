import { PGlite } from "@electric-sql/pglite";
import type { PGliteOptions } from "@electric-sql/pglite";
import { startupFiles } from "./catalog-scan.ts";
import { fingerprint } from "./fingerprint.ts";
import { decodeMarker, encodeMarker, MARKER_NAME, MAX_MARKER_BYTES } from "./marker.ts";
import type { Kit, KitPosix, SyncFiles } from "./ports.ts";
import { kitPosixOf } from "./ports.ts";
import { uniqueSuffix } from "./unique.ts";
import { VMPostgresFS } from "./vm-fs.ts";
import type { VmFiles } from "./vm-fs.ts";

/** The VM file operations opening a database needs. */
export type StorageFiles = VmFiles & Pick<SyncFiles, "readFile" | "writeFile">;

export interface StorageHost {
  readonly files: StorageFiles;
  readonly kit: Pick<Kit, "errno" | "directory"> & { readonly posix?: KitPosix };
  readonly log: (line: string) => void;
}

/** A database to start from: a tar archive of a PGlite data directory (`dumpDataDir`), from a file of the VM. */
export interface ImportedArchive {
  readonly archive: Blob;
  /** The guest path of the archive; it is kept, and the marker names it. */
  readonly path: string;
}

export interface ImportSource {
  /** Reads the archive; it fails rather than letting a missing or oversized archive become an empty database. */
  load(): Promise<ImportedArchive>;
}

export interface StorageOptions {
  /** Where the live database is; it appears here only once it is complete and verified. */
  readonly dataDir: string;
  /** Where a database is built before it replaces `dataDir`. */
  readonly stagingDir: string;
  /** PGlite's options: the compiled WebAssembly, the file bundle and the durability of the live database. */
  readonly pglite: PGliteOptions;
  /** Lazily compiles `initdb.wasm` only when creating or importing a new data directory. */
  readonly compileInitdb?: () => Promise<WebAssembly.Module>;
  /** The archive a new data directory is loaded from; without it, a new data directory is initialized empty. */
  readonly source?: ImportSource;
}

export interface OpenedDatabase {
  readonly db: PGlite;
  readonly fs: VMPostgresFS;
  /** `created` and `imported` mean this call built the data directory. */
  readonly origin: "existing" | "created" | "imported";
}

/** The largest archive a new data directory is loaded from. */
export const MAX_ARCHIVE_BYTES = 256 * 1024 ** 2;
const ENOENT = 2;

function exists(host: StorageHost, path: string): boolean {
  try {
    host.files.lstat(path);
    return true;
  } catch (error: unknown) {
    if (host.kit.errno.of(error) === ENOENT) return false;
    throw error;
  }
}

function filesystem(host: StorageHost, root: string, files: VmFiles = host.files): VMPostgresFS {
  const posix = kitPosixOf(host.kit);
  return new VMPostgresFS(root, {
    files,
    errno: host.kit.errno,
    directory: host.kit.directory,
    ...(posix === undefined ? {} : { posix }),
    log: host.log,
  });
}

/** Creates the directories above the data directory, flushing each new entry into its parent. */
function ensureParents(host: StorageHost, dataDir: string): void {
  const parts = dataDir.split("/").filter(part => part !== "");
  parts.pop();
  let current = "";
  for (const part of parts) {
    const parent = current === "" ? "/" : current;
    current += `/${part}`;
    if (exists(host, current)) continue;
    host.files.mkdir(current, 0o755);
    host.kit.directory.sync(host.files, parent, "directory");
  }
}

/**
 * Builds the database in the staging directory: initializes it, or loads the archive into it, fingerprints it and
 * writes the marker. The staging database is always flushed strictly, whatever the live database's durability
 * is, because it is published by one rename.
 */
async function populate(host: StorageHost, options: StorageOptions, directory: string): Promise<"created" | "imported"> {
  const [imported, initdbWasmModule] = await Promise.all([
    options.source?.load(),
    options.pglite.initdbWasmModule === undefined && options.compileInitdb !== undefined
      ? options.compileInitdb()
      : Promise.resolve(options.pglite.initdbWasmModule),
  ]);
  const staged = await PGlite.create({
    ...options.pglite,
    ...(initdbWasmModule === undefined ? {} : { initdbWasmModule }),
    relaxedDurability: false,
    fs: filesystem(host, directory),
    ...(imported === undefined ? {} : { loadDataDir: imported.archive }),
  });
  let verified: string;
  try {
    verified = await fingerprint(staged);
  } finally {
    await staged.close();
  }
  const markerPath = `${directory}/${MARKER_NAME}`;
  host.files.writeFile(markerPath, encodeMarker({ version: 1, source: imported === undefined ? "new" : "archive", fingerprint: verified, backup: imported?.path ?? null }));
  host.kit.directory.sync(host.files, markerPath, "file");
  if (imported !== undefined) host.log(`imported ${imported.path} (${String(imported.archive.size)} bytes) into ${options.dataDir}; the archive is kept`);
  return imported === undefined ? "created" : "imported";
}

/** Refuses a data directory this module did not create and verify. */
function verifyMarker(host: StorageHost, dataDir: string): void {
  const marker = `${dataDir}/${MARKER_NAME}`;
  if (!exists(host, marker) || !exists(host, `${dataDir}/PG_VERSION`)) {
    throw new Error(`Existing ${dataDir} has no verified migration marker. Preserve it and inspect it before starting PostgreSQL.`);
  }
  let bytes: Uint8Array;
  try {
    bytes = host.files.readFile(marker, MAX_MARKER_BYTES);
  } catch {
    throw new Error("Unreadable VM PostgreSQL storage marker");
  }
  decodeMarker(bytes);
}

/**
 * Minimal valid empty WebAssembly module (8-byte magic + version). PGlite's `PGlite.create` eagerly
 * falls back to `new URL("./initdb.wasm", import.meta.url)` whenever `initdbWasmModule` is falsy —
 * even when opening an already-initialized `PGDATA` that never instantiates `initdb`. In a sandboxed
 * module worker (`import.meta.url` is a `blob:null/...` URL), relative `new URL()` throws `Invalid URL`.
 * Passing this 8-byte sentinel after verifying `PG_VERSION` avoids compiling `initdb.wasm` on warm starts.
 */
let unusedInitdbPromise: Promise<WebAssembly.Module> | undefined;
function unusedInitdbSentinel(): Promise<WebAssembly.Module> {
  unusedInitdbPromise ??= WebAssembly.compile(Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00));
  return unusedInitdbPromise;
}

/**
 * Opens PGlite on the live files of the VM. A missing data directory is built next to its destination and
 * renamed into place once complete, so a crash leaves either nothing or a whole, verified database; one
 * that exists must carry the marker this module writes.
 */
export async function openDatabase(host: StorageHost, options: StorageOptions): Promise<OpenedDatabase> {
  let origin: OpenedDatabase["origin"] = "existing";
  if (!exists(host, options.dataDir)) {
    ensureParents(host, options.dataDir);
    let built: "created" | "imported" | undefined;
    const result = await host.kit.directory.createAtomically(host.files, {
      destination: options.dataDir,
      staging: options.stagingDir,
      unique: uniqueSuffix,
      populate: async directory => { built = await populate(host, options, directory); },
    });
    if (result === "created") {
      // Flush the published data directory itself so a decoupled durable volume mounted at `dataDir`
      // persists the adopted subtree immediately before returning.
      host.kit.directory.sync(host.files, options.dataDir, "directory");
      if (built !== undefined) origin = built;
    }
    if (origin === "created") host.log(`created a new PostgreSQL database in ${options.dataDir}`);
  }
  verifyMarker(host, options.dataDir);
  const scan = startupFiles(host.files, options.dataDir);
  try {
    const fs = filesystem(host, options.dataDir, scan.files);
    const db = await PGlite.create({
      ...options.pglite,
      initdbWasmModule: options.pglite.initdbWasmModule ?? await unusedInitdbSentinel(),
      fs,
    });
    return { db, fs, origin };
  } finally {
    scan.finish();
  }
}
