'use strict';

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { createTempDir, cleanup } = require('./helpers.cjs');
const durableFs = require('../gsd-core/bin/lib/durable-fs.cjs');

test('#4132: durableWriteFileSync publishes complete bytes and leaves no temp', (t) => {
  const dir = createTempDir('gsd-durable-fs-write-');
  t.after(() => cleanup(dir));
  t.after(() => mock.restoreAll());
  const target = path.join(dir, 'state.json');
  const events = [];
  const realFsync = fs.fsyncSync;
  const realClose = fs.closeSync;
  const realRename = fs.renameSync;
  mock.method(fs, 'fsyncSync', (fd) => { events.push('fsync'); return realFsync(fd); });
  mock.method(fs, 'closeSync', (fd) => { events.push('close'); return realClose(fd); });
  mock.method(fs, 'renameSync', (from, to) => { events.push('rename'); return realRename(from, to); });

  durableFs.durableWriteFileSync(target, 'complete bytes\n');

  assert.equal(fs.readFileSync(target, 'utf8'), 'complete bytes\n');
  assert.ok(events.indexOf('fsync') < events.indexOf('close'));
  assert.ok(events.indexOf('close') < events.indexOf('rename'));
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.tmp.')), []);
});

test('#4132: file fsync failure preserves the old target and removes the temp', (t) => {
  const dir = createTempDir('gsd-durable-fs-fsync-fail-');
  t.after(() => cleanup(dir));
  t.after(() => mock.restoreAll());
  const target = path.join(dir, 'state.json');
  fs.writeFileSync(target, 'old bytes\n');
  mock.method(fs, 'fsyncSync', () => {
    const error = new Error('injected file fsync failure');
    error.code = 'EIO';
    throw error;
  });

  assert.throws(() => durableFs.durableWriteFileSync(target, 'new bytes\n'), /injected file fsync failure/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old bytes\n');
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.tmp.')), []);
});

test('#4132: temp create collision preserves the unowned path and old target', (t) => {
  const dir = createTempDir('gsd-durable-fs-create-collision-');
  t.after(() => cleanup(dir));
  t.after(() => mock.restoreAll());
  const target = path.join(dir, 'state.json');
  fs.writeFileSync(target, 'old bytes\n');
  const nonce = Buffer.alloc(8, 0xab);
  const collision = `${target}.tmp.${process.pid}-${nonce.toString('hex')}`;
  fs.writeFileSync(collision, 'foreign bytes\n');
  mock.method(crypto, 'randomBytes', () => nonce);

  assert.throws(() => durableFs.durableWriteFileSync(target, 'new bytes\n'), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(target, 'utf8'), 'old bytes\n');
  assert.equal(fs.readFileSync(collision, 'utf8'), 'foreign bytes\n');
});

test('#4132: temp write failure preserves the old target and removes the owned temp', (t) => {
  const dir = createTempDir('gsd-durable-fs-write-fail-');
  t.after(() => cleanup(dir));
  t.after(() => mock.restoreAll());
  const target = path.join(dir, 'state.json');
  fs.writeFileSync(target, 'old bytes\n');
  const realWrite = fs.writeFileSync;
  mock.method(fs, 'writeFileSync', (destination, data, options) => {
    if (typeof destination === 'number') throw new Error('injected temp write failure');
    return realWrite(destination, data, options);
  });

  assert.throws(() => durableFs.durableWriteFileSync(target, 'new bytes\n'), /injected temp write failure/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old bytes\n');
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.tmp.')), []);
});

test('#4132: temp close failure preserves the old target and removes the owned temp', (t) => {
  const dir = createTempDir('gsd-durable-fs-close-fail-');
  t.after(() => cleanup(dir));
  t.after(() => mock.restoreAll());
  const target = path.join(dir, 'state.json');
  fs.writeFileSync(target, 'old bytes\n');
  const realClose = fs.closeSync;
  let injected = false;
  mock.method(fs, 'closeSync', (fd) => {
    realClose(fd);
    if (!injected) {
      injected = true;
      throw new Error('injected temp close failure');
    }
  });

  assert.throws(() => durableFs.durableWriteFileSync(target, 'new bytes\n'), /injected temp close failure/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old bytes\n');
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.tmp.')), []);
});

test('#4132: terminal rename failure preserves the old target and removes the owned temp', (t) => {
  const dir = createTempDir('gsd-durable-fs-rename-fail-');
  t.after(() => cleanup(dir));
  t.after(() => mock.restoreAll());
  const target = path.join(dir, 'state.json');
  fs.writeFileSync(target, 'old bytes\n');
  mock.method(fs, 'renameSync', () => {
    const error = new Error('injected terminal rename failure');
    error.code = 'EXDEV';
    throw error;
  });

  assert.throws(() => durableFs.durableWriteFileSync(target, 'new bytes\n'), /injected terminal rename failure/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old bytes\n');
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.tmp.')), []);
});

test('#4132: durableRenameSync retries a transient Windows rename error', (t) => {
  const dir = createTempDir('gsd-durable-fs-rename-');
  t.after(() => cleanup(dir));
  t.after(() => mock.restoreAll());
  const from = path.join(dir, 'from');
  const to = path.join(dir, 'to');
  fs.writeFileSync(from, 'bytes\n');
  const realRename = fs.renameSync;
  let attempts = 0;
  mock.method(fs, 'renameSync', (source, destination) => {
    attempts += 1;
    if (attempts === 1) {
      const error = new Error('transient rename lock');
      error.code = 'EPERM';
      throw error;
    }
    return realRename(source, destination);
  });

  durableFs.durableRenameSync(from, to);

  assert.equal(attempts, 2);
  assert.equal(fs.readFileSync(to, 'utf8'), 'bytes\n');
});

test('#4132: fsyncDirectorySync rethrows real durability errors and closes the fd', (t) => {
  const dir = createTempDir('gsd-durable-fs-dir-eio-');
  t.after(() => cleanup(dir));
  t.after(() => mock.restoreAll());
  let closed = false;
  const realClose = fs.closeSync;
  mock.method(fs, 'fsyncSync', () => {
    const error = new Error('injected directory fsync failure');
    error.code = 'EIO';
    throw error;
  });
  mock.method(fs, 'closeSync', (fd) => { closed = true; return realClose(fd); });

  assert.throws(() => durableFs.fsyncDirectorySync(dir), /durability.*injected directory fsync failure/i);
  assert.equal(closed, true);
});

test('#4132: fsyncDirectorySync tolerates an unsupported-directory-fsync errno', (t) => {
  const dir = createTempDir('gsd-durable-fs-dir-unsupported-');
  t.after(() => cleanup(dir));
  t.after(() => mock.restoreAll());
  mock.method(fs, 'fsyncSync', () => {
    const error = new Error('directory fsync unsupported');
    error.code = 'EISDIR';
    throw error;
  });

  assert.doesNotThrow(() => durableFs.fsyncDirectorySync(dir));
});

test('#4132: fsyncDirectorySync tolerates an unsupported-directory-open errno', (t) => {
  const dir = createTempDir('gsd-durable-fs-dir-open-unsupported-');
  t.after(() => cleanup(dir));
  t.after(() => mock.restoreAll());
  mock.method(fs, 'openSync', () => {
    const error = new Error('directory open unsupported');
    error.code = 'EPERM';
    throw error;
  });

  assert.doesNotThrow(() => durableFs.fsyncDirectorySync(dir));
});

test('#4132: durable removal removes only the requested entry and fsyncs its parent', (t) => {
  const dir = createTempDir('gsd-durable-fs-remove-');
  t.after(() => cleanup(dir));
  t.after(() => mock.restoreAll());
  const target = path.join(dir, 'target');
  const neighbor = path.join(dir, 'neighbor');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'child'), 'child\n');
  fs.writeFileSync(neighbor, 'neighbor\n');
  let fsyncCalls = 0;
  const realFsync = fs.fsyncSync;
  mock.method(fs, 'fsyncSync', (fd) => { fsyncCalls += 1; return realFsync(fd); });

  durableFs.durableRemoveSync(target, { recursive: true, force: true });

  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(neighbor, 'utf8'), 'neighbor\n');
  assert.equal(fsyncCalls, 1);
});

test('#4132: failed removal leaves the entry intact and does not claim directory durability', (t) => {
  const dir = createTempDir('gsd-durable-fs-remove-fail-');
  t.after(() => cleanup(dir));
  t.after(() => mock.restoreAll());
  const target = path.join(dir, 'target');
  fs.writeFileSync(target, 'bytes\n');
  const realRm = fs.rmSync;
  let fsyncCalls = 0;
  mock.method(fs, 'rmSync', (entry, options) => {
    if (path.resolve(String(entry)) === path.resolve(target)) {
      const error = new Error('injected removal failure');
      error.code = 'EACCES';
      throw error;
    }
    // eslint-disable-next-line local/no-raw-rmsync-in-tests -- fault injection must delegate non-target cleanup to the captured implementation
    return realRm(entry, options);
  });
  mock.method(fs, 'fsyncSync', () => { fsyncCalls += 1; });

  assert.throws(() => durableFs.durableRemoveSync(target, { force: true }), /injected removal failure/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'bytes\n');
  assert.equal(fsyncCalls, 0);
});
