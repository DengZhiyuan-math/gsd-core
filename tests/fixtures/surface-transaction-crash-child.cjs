'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { applySurface } = require('../../gsd-core/bin/lib/surface.cjs');

const [root, boundary] = process.argv.slice(2);
if (!root || !boundary) throw new Error('usage: surface-transaction-crash-child.cjs <root> <boundary>');

const staged = path.join(root, 'staged');
const surfacePath = path.join(root, '.gsd-surface.json');
const targetPath = path.join(root, 'commands', 'gsd-alpha.md');
const layout = {
  runtime: 'claude',
  configDir: root,
  scope: 'local',
  kinds: [
    { kind: 'commands', destSubpath: 'commands', prefix: 'gsd-', stage: () => staged },
  ],
};
const oldState = { baseProfile: 'full', disabledClusters: [], explicitAdds: [], explicitRemoves: [] };
const newState = { ...oldState, disabledClusters: ['ui'] };
const oldBytes = JSON.stringify(oldState, null, 2) + '\n';
const realRenameSync = fs.renameSync;
let journalRenameCount = 0;

fs.renameSync = (from, to) => {
  const result = realRenameSync(from, to);
  const resolvedTo = path.resolve(String(to));
  if (resolvedTo === path.resolve(path.join(root, '.gsd-surface.pending.json'))) journalRenameCount += 1;
  if (
    (boundary === 'after-promotion' && resolvedTo === path.resolve(targetPath)) ||
    (boundary === 'after-surface-rename' && resolvedTo === path.resolve(surfacePath)) ||
    (boundary === 'state-neutral-before-complete' && resolvedTo === path.resolve(targetPath)) ||
    (boundary === 'state-neutral-after-complete' && journalRenameCount === 2)
  ) {
    process.kill(process.pid, 'SIGKILL');
  }
  return result;
};

applySurface(root, layout, new Map([['alpha', []]]), undefined, undefined, {
  surfaceState: boundary.startsWith('state-neutral-') ? oldState : newState,
  expectedSurface: { exists: true, bytes: oldBytes },
});
