'use strict';

const fs = require('node:fs');
const path = require('node:path');

const OLD_STATE = { baseProfile: 'full', disabledClusters: [], explicitAdds: [], explicitRemoves: [] };
const NEW_STATE = { ...OLD_STATE, disabledClusters: ['ui'] };
const OLD_SURFACE_BYTES = JSON.stringify(OLD_STATE, null, 2) + '\n';
const OLD_GATE_BYTES = JSON.stringify({ unrelated: { keep: true }, feature: { enabled: false } }, null, 2) + '\n';
const NEW_GATE_BYTES = JSON.stringify({ unrelated: { keep: true }, feature: { enabled: true } }, null, 2) + '\n';

const EVENTS = Object.freeze({
  changing: Object.freeze([
    'journal:created',
    'artifact:gsd-add.md:new-promoted',
    'artifact:gsd-remove.md:removed',
    'artifact:gsd-replace.md:old-set-aside',
    'artifact:gsd-replace.md:new-promoted',
    'gate:old-set-aside',
    'gate:new-promoted',
    'surface:committed',
    'cleanup:artifact:gsd-remove.md:backup-removed',
    'cleanup:artifact:gsd-replace.md:backup-removed',
    'cleanup:gate:backup-removed',
    'cleanup:journal-removed',
  ]),
  neutral: Object.freeze([
    'journal:created',
    'artifact:gsd-add.md:new-promoted',
    'artifact:gsd-remove.md:removed',
    'artifact:gsd-replace.md:old-set-aside',
    'artifact:gsd-replace.md:new-promoted',
    'gate:old-set-aside',
    'gate:new-promoted',
    'transaction:completion-recorded',
    'cleanup:artifact:gsd-remove.md:backup-removed',
    'cleanup:artifact:gsd-replace.md:backup-removed',
    'cleanup:gate:backup-removed',
    'cleanup:journal-removed',
  ]),
});

function gatePath(root) {
  return path.join(root, 'planning', 'config.json');
}

function layoutFor(root) {
  return {
    runtime: 'claude',
    configDir: root,
    scope: 'local',
    kinds: [{
      kind: 'commands',
      destSubpath: 'commands',
      prefix: 'gsd-',
      stage: () => path.join(root, 'staged'),
    }],
  };
}

function manifestForFixture() {
  return new Map([
    ['add', []],
    ['remove', []],
    ['replace', []],
  ]);
}

function applyOptions(root, mode) {
  return {
    surfaceState: mode === 'neutral' ? OLD_STATE : NEW_STATE,
    expectedSurface: { exists: true, bytes: OLD_SURFACE_BYTES },
    gateParticipant: {
      path: gatePath(root),
      oldExists: true,
      oldBytes: OLD_GATE_BYTES,
      newBytes: NEW_GATE_BYTES,
    },
  };
}

function setupFixture(root) {
  const commands = path.join(root, 'commands');
  const staged = path.join(root, 'staged');
  fs.mkdirSync(commands, { recursive: true });
  fs.mkdirSync(staged, { recursive: true });
  fs.mkdirSync(path.dirname(gatePath(root)), { recursive: true });
  fs.writeFileSync(path.join(root, '.gsd-surface.json'), OLD_SURFACE_BYTES);
  fs.writeFileSync(gatePath(root), OLD_GATE_BYTES);
  fs.writeFileSync(path.join(commands, 'gsd-remove.md'), 'old remove\n');
  fs.writeFileSync(path.join(commands, 'gsd-replace.md'), 'old replace\n');
  fs.writeFileSync(path.join(commands, 'user.md'), 'user neighbor\n');
  fs.mkdirSync(path.join(commands, 'user-dir'));
  fs.writeFileSync(path.join(commands, 'user-dir', 'kept.txt'), 'kept\n');
  fs.symlinkSync('user.md', path.join(commands, 'user-link'));
  fs.writeFileSync(path.join(staged, 'add.md'), 'new add\n');
  fs.writeFileSync(path.join(staged, 'replace.md'), 'new replace\n');
}

function setupExpectedNewFixture(root, mode) {
  setupFixture(root);
  const commands = path.join(root, 'commands');
  fs.unlinkSync(path.join(commands, 'gsd-remove.md'));
  fs.writeFileSync(path.join(commands, 'gsd-add.md'), 'new add\n');
  fs.writeFileSync(path.join(commands, 'gsd-replace.md'), 'new replace\n');
  fs.writeFileSync(gatePath(root), NEW_GATE_BYTES);
  fs.chmodSync(gatePath(root), 0o600);
  if (mode === 'changing') {
    fs.writeFileSync(path.join(root, '.gsd-surface.json'), JSON.stringify(NEW_STATE, null, 2) + '\n');
    fs.chmodSync(path.join(root, '.gsd-surface.json'), 0o600);
  }
}

function snapshotEntry(root, relative, rows) {
  const absolute = path.join(root, relative);
  const stat = fs.lstatSync(absolute);
  const row = { path: relative.split(path.sep).join('/'), mode: stat.mode & 0o777 };
  if (stat.isSymbolicLink()) {
    row.type = 'symlink';
    row.target = fs.readlinkSync(absolute);
  } else if (stat.isDirectory()) {
    row.type = 'directory';
  } else if (stat.isFile()) {
    row.type = 'file';
    row.bytes = fs.readFileSync(absolute).toString('base64');
  } else {
    row.type = 'other';
  }
  rows.push(row);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(absolute).sort()) {
      snapshotEntry(root, path.join(relative, name), rows);
    }
  }
}

function snapshotSettled(root) {
  const rows = [];
  for (const relative of ['.gsd-surface.json', 'commands', path.join('planning', 'config.json')]) {
    if (fs.existsSync(path.join(root, relative))) snapshotEntry(root, relative, rows);
  }
  return rows;
}

function custodyPaths(root) {
  const found = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      if (
        entry.name === '.gsd-surface.pending.json' ||
        entry.name.startsWith('.gsd-surface-stage-') ||
        entry.name.startsWith('.gsd-surface-backup-')
      ) {
        found.push(path.relative(root, absolute).split(path.sep).join('/'));
      }
      if (entry.isDirectory()) visit(absolute);
    }
  };
  visit(root);
  return found.sort();
}

module.exports = {
  EVENTS,
  OLD_STATE,
  NEW_STATE,
  gatePath,
  layoutFor,
  manifestForFixture,
  applyOptions,
  setupFixture,
  setupExpectedNewFixture,
  snapshotSettled,
  custodyPaths,
};
