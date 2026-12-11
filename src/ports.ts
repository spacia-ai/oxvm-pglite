import type { Connection, Host, Kit } from "@oxvm/sdk/wasm";

/**
 * The host operations the leaf modules use, named after the capability that provides them. They are derived
 * from the SDK's `Host` type so that nothing here imports a value from the SDK (an adapter ships as one file).
 */
export type SyncFiles = Host<"files.sync">["fs"];
export type AsyncFiles = Host<"files.async">["files"];
export type NativeProcesses = Host<"process.spawn">["process"];
export type Descriptor = Connection["fd"];
export type { Connection, Kit };

/** The parts of the SDK kit that the leaf modules take, so that a test passes the real kit or a narrower one. */
export type KitErrno = Kit["errno"];
export type KitFraming = Kit["framing"];
export type KitDirectory = Kit["directory"];

/** Positional and batched sync file extensions introduced in OxVM Userspace API 158 (OXJR 5). */
export interface SyncFilesExtended {
  readonly pread?: (fd: Descriptor, count: number, offset: bigint) => Uint8Array;
  readonly pwrite?: (fd: Descriptor, bytes: Uint8Array, offset: bigint) => number;
  readonly fdatasync?: (fd: Descriptor) => void;
  readonly batch?: (ops: readonly unknown[]) => {
    readonly results: readonly unknown[];
    readonly error?: { readonly index: number; readonly errno: number };
  };
}

/** Structural contract for `@oxvm/sdk/wasm` `host.kit.posix` (Wave 2 buffered POSIX + Emscripten adapter). */
export interface KitBufferedPosixFs {
  readonly root: string;
  flushSync(): void;
  closeAll(): void;
}

export interface KitEmscriptenStats {
  readonly dev: number;
  readonly ino: number;
  readonly mode: number;
  readonly nlink: number;
  readonly uid: number;
  readonly gid: number;
  readonly rdev: number;
  readonly size: number;
  readonly blksize: number;
  readonly blocks: number;
  readonly atime: number;
  readonly mtime: number;
  readonly ctime: number;
}

export interface KitEmscriptenPosixAdapter {
  readonly buffered: KitBufferedPosixFs;
  chmod(path: string, mode: number): void;
  utimes(path: string, atime: number, mtime: number): void;
  truncate(path: string, length: number): void;
  open(path: string, mode?: string, permissions?: number): number;
  close(fd: number): void;
  lstat(path: string): KitEmscriptenStats;
  fstat(fd: number): KitEmscriptenStats;
  mkdir(path: string, options?: { readonly recursive?: boolean; readonly mode?: number }): void;
  readdir(path: string): string[];
  rename(oldPath: string, newPath: string): void;
  unlink(path: string): void;
  rmdir(path: string): void;
  read(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number;
  write(fd: number, buffer: Uint8Array | ArrayBuffer, offset: number, length: number, position: number): number;
  writeFile(path: string, data: string | Uint8Array, options?: { readonly encoding?: string; readonly mode?: number; readonly flag?: string }): void;
  flushSync(): void;
  closeAll(): void;
}

export interface KitPosix {
  bufferedFs(
    files: Pick<SyncFiles, "open" | "close" | "seek" | "read" | "write" | "fsync" | "lstat" | "fstat" | "mkdir" | "rename" | "unlink" | "readdir" | "chmod" | "truncate" | "utimes"> & SyncFilesExtended,
    options: { readonly root: string; readonly mode?: "exclusive" | "write-through"; readonly maxCacheBytes?: number; readonly pageBytes?: number },
  ): KitBufferedPosixFs;
  emscriptenFs(
    buffered: KitBufferedPosixFs,
    options?: { readonly errno?: KitErrno },
  ): KitEmscriptenPosixAdapter;
}

function isKitPosix(value: unknown): value is KitPosix {
  if (typeof value !== "object" || value === null) return false;
  const buffered: unknown = Reflect.get(value, "bufferedFs");
  const emscripten: unknown = Reflect.get(value, "emscriptenFs");
  return typeof buffered === "function" && typeof emscripten === "function";
}

/** Extracts `host.kit.posix` at runtime when running on an SDK that provides it. */
export function kitPosixOf(kit: unknown): KitPosix | undefined {
  if (typeof kit !== "object" || kit === null) return undefined;
  const candidate: unknown = Reflect.get(kit, "posix");
  return isKitPosix(candidate) ? candidate : undefined;
}
