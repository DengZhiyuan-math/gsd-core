"use strict";
/**
 * Durable filesystem leaf.
 *
 * Owns policy-free synchronous primitives for already-authorized filesystem
 * mutations. Callers retain serialization, confinement, ownership, journal,
 * and recovery policy.
 */
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const node_crypto_1 = require("node:crypto");
const RENAME_RETRY_ERRNOS = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_MAX_ATTEMPTS = 3;
const RENAME_RETRY_BACKOFF_MS = 50;
const DIR_FSYNC_TOLERATED_ERRNOS = new Set(['EISDIR', 'EPERM', 'EINVAL', 'EBADF', 'ENOTSUP']);
let renameSleepBuffer = null;
function renameBackoff() {
    renameSleepBuffer ??= new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(renameSleepBuffer, 0, 0, RENAME_RETRY_BACKOFF_MS);
}
function retryRenameSync(fromPath, toPath) {
    for (let attempt = 1; attempt <= RENAME_MAX_ATTEMPTS; attempt += 1) {
        try {
            (0, node_fs_1.renameSync)(fromPath, toPath);
            return;
        }
        catch (error) {
            const code = error.code ?? '';
            if (attempt < RENAME_MAX_ATTEMPTS && RENAME_RETRY_ERRNOS.has(code)) {
                renameBackoff();
                continue;
            }
            throw error;
        }
    }
}
function closeAfterSync(fd, primaryError) {
    try {
        (0, node_fs_1.closeSync)(fd);
    }
    catch (closeError) {
        if (primaryError === undefined)
            throw closeError;
    }
    if (primaryError !== undefined) {
        throw primaryError instanceof Error ? primaryError : new Error('Unknown filesystem error');
    }
}
function fsyncFileSync(filePath) {
    const fd = (0, node_fs_1.openSync)(filePath, 'r');
    let primaryError;
    try {
        if (!(0, node_fs_1.fstatSync)(fd).isFile())
            throw new Error(`Cannot fsync non-regular file: ${filePath}`);
        (0, node_fs_1.fsyncSync)(fd);
    }
    catch (error) {
        primaryError = error;
    }
    closeAfterSync(fd, primaryError);
}
function directoryFsyncError(dirPath, error) {
    const code = error.code ?? '';
    const wrapped = new Error(`Directory fsync of "${dirPath}" failed${code ? ` (${code})` : ''}; ` +
        `durability of the preceding filesystem mutation could not be confirmed: ${error.message}`, { cause: error });
    if (code)
        wrapped.code = code;
    return wrapped;
}
function openDirectoryForFsync(dirPath) {
    try {
        return (0, node_fs_1.openSync)(dirPath, 'r');
    }
    catch (error) {
        const code = error.code ?? '';
        if (DIR_FSYNC_TOLERATED_ERRNOS.has(code))
            return undefined;
        throw directoryFsyncError(dirPath, error);
    }
}
function fsyncDirectorySync(dirPath) {
    const fd = openDirectoryForFsync(dirPath);
    if (fd === undefined)
        return;
    let primaryError;
    try {
        (0, node_fs_1.fsyncSync)(fd);
    }
    catch (error) {
        const code = error.code ?? '';
        if (!DIR_FSYNC_TOLERATED_ERRNOS.has(code))
            primaryError = directoryFsyncError(dirPath, error);
    }
    closeAfterSync(fd, primaryError);
}
function durableRenameSync(fromPath, toPath) {
    retryRenameSync(fromPath, toPath);
    const fromParent = (0, node_path_1.dirname)(fromPath);
    const toParent = (0, node_path_1.dirname)(toPath);
    fsyncDirectorySync(fromParent);
    if (toParent !== fromParent)
        fsyncDirectorySync(toParent);
}
function durableWriteFileSync(filePath, data, options = {}) {
    const dir = (0, node_path_1.dirname)(filePath);
    (0, node_fs_1.mkdirSync)(dir, { recursive: true });
    const tempPath = `${filePath}.tmp.${process.pid}-${(0, node_crypto_1.randomBytes)(8).toString('hex')}`;
    let fd;
    let ownsTemp = false;
    try {
        fd = options.mode === undefined
            ? (0, node_fs_1.openSync)(tempPath, 'wx')
            : (0, node_fs_1.openSync)(tempPath, 'wx', options.mode);
        ownsTemp = true;
        let primaryError;
        try {
            (0, node_fs_1.writeFileSync)(fd, data);
            (0, node_fs_1.fsyncSync)(fd);
        }
        catch (error) {
            primaryError = error;
        }
        const openFd = fd;
        fd = undefined;
        closeAfterSync(openFd, primaryError);
        durableRenameSync(tempPath, filePath);
    }
    catch (error) {
        if (fd !== undefined) {
            try {
                (0, node_fs_1.closeSync)(fd);
            }
            catch { /* preserve the primary error */ }
        }
        if (ownsTemp) {
            try {
                (0, node_fs_1.rmSync)(tempPath, { force: true });
            }
            catch { /* best-effort temp cleanup */ }
        }
        throw error;
    }
}
function durableRemoveSync(entryPath, options = {}) {
    (0, node_fs_1.rmSync)(entryPath, options);
    fsyncDirectorySync((0, node_path_1.dirname)(entryPath));
}
function durableRemoveEmptyDirectorySync(dirPath) {
    try {
        (0, node_fs_1.rmdirSync)(dirPath);
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
    }
    fsyncDirectorySync((0, node_path_1.dirname)(dirPath));
}
module.exports = {
    durableWriteFileSync,
    fsyncFileSync,
    fsyncDirectorySync,
    durableRenameSync,
    durableRemoveSync,
    durableRemoveEmptyDirectorySync,
};
