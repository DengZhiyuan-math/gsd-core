'use strict';

const fs = require('node:fs');
const path = require('node:path');
const fixture = require('../helpers/surface-transaction-fixture.cjs');

const [root, mode, selectedEvent] = process.argv.slice(2);
if (!root || !['changing', 'neutral'].includes(mode) || !selectedEvent) {
  throw new Error('usage: surface-transaction-crash-child.cjs <root> <changing|neutral> <event>');
}

const journalPath = path.join(root, '.gsd-surface.pending.json');
const surfacePath = path.join(root, '.gsd-surface.json');
const eventPath = path.join(root, '.surface-crash-event');
const realRenameSync = fs.renameSync;
const realRmSync = fs.rmSync;
let journal = null;

function samePath(left, right) {
  return path.resolve(String(left)) === path.resolve(String(right));
}

function operationLabel(operation) {
  return `artifact:${operation.name}`;
}

function record(event) {
  if (event !== selectedEvent) return;
  fs.writeFileSync(eventPath, event + '\n');
  process.kill(process.pid, 'SIGKILL');
}

function classifyRename(from, to) {
  if (samePath(to, journalPath)) {
    journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    record(journal.phase === 'complete' ? 'transaction:completion-recorded' : 'journal:created');
    return;
  }
  if (!journal) return;
  for (const operation of journal.operations) {
    if (operation.oldExists && samePath(from, operation.target) && samePath(to, operation.backup)) {
      record(`${operationLabel(operation)}:${operation.newExists ? 'old-set-aside' : 'removed'}`);
      return;
    }
    if (operation.newExists && samePath(from, operation.stage) && samePath(to, operation.target)) {
      record(`${operationLabel(operation)}:new-promoted`);
      return;
    }
  }
  if (journal.gate) {
    if (samePath(from, journal.gate.target) && samePath(to, journal.gate.backup)) {
      record('gate:old-set-aside');
      return;
    }
    if (samePath(from, journal.gate.stage) && samePath(to, journal.gate.target)) {
      record('gate:new-promoted');
      return;
    }
  }
  if (samePath(to, surfacePath)) record('surface:committed');
}

function classifyRemoval(target, existed) {
  if (!existed || !journal) return;
  for (const operation of journal.operations) {
    if (samePath(target, operation.stage)) {
      record(`cleanup:${operationLabel(operation)}:stage-removed`);
      return;
    }
    if (samePath(target, operation.backup)) {
      record(`cleanup:${operationLabel(operation)}:backup-removed`);
      return;
    }
  }
  if (journal.gate) {
    if (samePath(target, journal.gate.stage)) {
      record('cleanup:gate:stage-removed');
      return;
    }
    if (samePath(target, journal.gate.backup)) {
      record('cleanup:gate:backup-removed');
      return;
    }
  }
  if (samePath(target, journalPath)) record('cleanup:journal-removed');
}

fs.renameSync = (from, to) => {
  const result = realRenameSync(from, to);
  classifyRename(from, to);
  return result;
};

fs.rmSync = (target, options) => {
  let existed = false;
  try {
    fs.lstatSync(target);
    existed = true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const result = realRmSync(target, options);
  classifyRemoval(target, existed);
  return result;
};

const { applySurface } = require('../../gsd-core/bin/lib/surface.cjs');
applySurface(
  root,
  fixture.layoutFor(root),
  fixture.manifestForFixture(),
  undefined,
  undefined,
  fixture.applyOptions(root, mode),
);
