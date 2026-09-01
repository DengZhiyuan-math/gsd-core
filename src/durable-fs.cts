/**
 * Durable filesystem leaf.
 *
 * Owns policy-free synchronous primitives for already-authorized filesystem
 * mutations. Callers retain serialization, confinement, ownership, journal,
 * and recovery policy.
 */

import {
  closeSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const RENAME_RETRY_ERRNOS = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_MAX_ATTEMPTS = 3;
const RENAME_RETRY_BACKOFF_MS = 50;
const DIR_FSYNC_TOLERATED_ERRNOS = new Set(['EISDIR', 'EPERM', 'EINVAL', 'EBADF', 'ENOTSUP']);

let renameSleepBuffer: Int32Array | null = null;

function renameBackoff(): void {
  renameSleepBuffer ??= new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(renameSleepBuffer, 0, 0, RENAME_RETRY_BACKOFF_MS);
}

function retryRenameSync(fromPath: string, toPath: string): void {
  for (let attempt = 1; attempt <= RENAME_MAX_ATTEMPTS; attempt += 1) {
    try {
      renameSync(fromPath, toPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (attempt < RENAME_MAX_ATTEMPTS && RENAME_RETRY_ERRNOS.has(code)) {
        renameBackoff();
        continue;
      }
      throw error;
    }
  }
}

function closeAfterSync(fd: number, primaryError: unknown): void {
  try {
    closeSync(fd);
  } catch (closeError) {
    if (primaryError === undefined) throw closeError;
  }
  if (primaryError !== undefined) {
    throw primaryError instanceof Error ? primaryError : new Error('Unknown filesystem error');
  }
}

function fsyncFileSync(filePath: string): void {
  const fd = openSync(filePath, 'r');
  let primaryError: unknown;
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`Cannot fsync non-regular file: ${filePath}`);
    fsyncSync(fd);
  } catch (error) {
    primaryError = error;
  }
  closeAfterSync(fd, primaryError);
}

function directoryFsyncError(dirPath: string, error: unknown): NodeJS.ErrnoException {
  const code = (error as NodeJS.ErrnoException).code ?? '';
  const wrapped = new Error(
    `Directory fsync of "${dirPath}" failed${code ? ` (${code})` : ''}; ` +
    `durability of the preceding filesystem mutation could not be confirmed: ${(error as Error).message}`,
    { cause: error },
  ) as NodeJS.ErrnoException;
  if (code) wrapped.code = code;
  return wrapped;
}

function openDirectoryForFsync(dirPath: string): number | undefined {
  try {
    return openSync(dirPath, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (DIR_FSYNC_TOLERATED_ERRNOS.has(code)) return undefined;
    throw directoryFsyncError(dirPath, error);
  }
}

function fsyncDirectorySync(dirPath: string): void {
  const fd = openDirectoryForFsync(dirPath);
  if (fd === undefined) return;
  let primaryError: Error | undefined;
  try {
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (!DIR_FSYNC_TOLERATED_ERRNOS.has(code)) primaryError = directoryFsyncError(dirPath, error);
  }
  closeAfterSync(fd, primaryError);
}

function durableRenameSync(fromPath: string, toPath: string): void {
  retryRenameSync(fromPath, toPath);
  const fromParent = dirname(fromPath);
  const toParent = dirname(toPath);
  fsyncDirectorySync(fromParent);
  if (toParent !== fromParent) fsyncDirectorySync(toParent);
}

function durableWriteFileSync(
  filePath: string,
  data: string | NodeJS.ArrayBufferView,
  options: { mode?: number } = {},
): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.tmp.${process.pid}-${randomBytes(8).toString('hex')}`;
  let fd: number | undefined;
  let ownsTemp = false;
  try {
    fd = options.mode === undefined
      ? openSync(tempPath, 'wx')
      : openSync(tempPath, 'wx', options.mode);
    ownsTemp = true;
    let primaryError: unknown;
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } catch (error) {
      primaryError = error;
    }
    const openFd = fd;
    fd = undefined;
    closeAfterSync(openFd, primaryError);
    durableRenameSync(tempPath, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* preserve the primary error */ }
    }
    if (ownsTemp) {
      try { rmSync(tempPath, { force: true }); } catch { /* best-effort temp cleanup */ }
    }
    throw error;
  }
}

function durableRemoveSync(
  entryPath: string,
  options: { force?: boolean; recursive?: boolean } = {},
): void {
  rmSync(entryPath, options);
  fsyncDirectorySync(dirname(entryPath));
}

function durableRemoveEmptyDirectorySync(dirPath: string): void {
  try {
    rmdirSync(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  fsyncDirectorySync(dirname(dirPath));
}

export = {
  durableWriteFileSync,
  fsyncFileSync,
  fsyncDirectorySync,
  durableRenameSync,
  durableRemoveSync,
  durableRemoveEmptyDirectorySync,
};
