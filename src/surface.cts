/**
 * Runtime surface module — ADR-0011 Phase 2 (Option B).
 *
 * Manages the runtime enable/disable surface state (the `.gsd-surface.json` marker in
 * each runtime's config dir root (e.g., ~/.claude)) independently of the install-time profile marker
 * (`.gsd-profile`). Runtime config locations are resolved by callers.
 *
 * Effective skill set = base profile ∪ explicitAdds − disabledClusters − explicitRemoves,
 * then transitively closed via the manifest.
 *
 * Exports:
 *   readSurface(runtimeConfigDir)
 *   writeSurface(runtimeConfigDir, surfaceState)
 *   resolveSurface(runtimeConfigDir, manifest, clusterMap?, registry?)
 *   applySurface(runtimeConfigDir, layout, manifest, clusterMap?, registry?, opts?, deps?)
 *   listSurface(runtimeConfigDir, manifest, clusterMap?, registry?)
 *   pruneSkillDirs(skillsDir, retainedNames, prefix, manifest)
 *
 * The optional `registry` param (ADR-857 phase 4c) accepts the capability-registry
 * object.  When present, capability clusters are merged into the effective cluster
 * map and the registry is threaded into resolveProfile so capability-contributed
 * skills participate in the base set and disable-ability.  Absent or undefined
 * leaves behaviour identical to the pre-registry path (no-op for current registry
 * where UI=full and the full profile returns '*' regardless).
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/surface.cjs collapsed
 * to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only types are added.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { posixNormalize, retryRenameSync } from './shell-command-projection.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import installProfiles = require('./install-profiles.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import testHomeGuard = require('./real-home-guard.cjs');

/**
 * #3712 test seam, mirroring the `Deps` shape in src/real-home-guard.cts. Declared
 * here rather than imported because that module uses `export =` on a value.
 */
type TestHomeGuardDeps = {
  os?: { homedir(): string; userInfo(): { homedir: string } };
  env?: Record<string, string | undefined>;
};
const {
  readActiveProfile,
  resolveProfile,
  loadSkillsManifest,
  // #2322 HIGH-3: shared marker name — single source of truth with the writer
  // (install-profiles.cts stageSkillsForRuntimeAsSkills) so the prune reader
  // below can never drift from what the stage-time writer actually wrote.
  CAPABILITY_SKILL_MARKER,
} = installProfiles;
import { CLUSTERS } from './clusters.cjs';
import type { ClusterMap } from './clusters.cjs';
// #2870: `isGlobalScope` centralizes the `scope === 'global'` boolean
// projection `applySurface` needs at `_computePathPrefix`'s `isGlobal:
// boolean` boundary (see its doc comment in install-scope.cts for why the
// projection is centralized rather than eliminated).
import { isGlobalScope } from './install-scope.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import runtimeArtifactLayout = require('./runtime-artifact-layout.cjs');
const { findInstallSourceRoot } = runtimeArtifactLayout;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import runtimeArtifactConversion = require('./runtime-artifact-conversion.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import runtimeArtifactInstallPlan = require('./runtime-artifact-install-plan.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import retiredArtifactCleanup = require('./retired-artifact-cleanup.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import capabilityLock = require('./capability-lock.cjs');
const { assertDestWithinConfigHome } = runtimeArtifactInstallPlan;

const SURFACE_FILE_NAME = '.gsd-surface.json';
const SURFACE_JOURNAL_FILE_NAME = '.gsd-surface.pending.json';
const SURFACE_LOCK_FILE_NAME = '.gsd-surface.lock';
const HELD_SURFACE_LOCKS = new Set<string>();

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface AgentCtx {
  runtime: string;
  pathPrefix: string;
  attribution: string | null | undefined;
  /** #2875 Part 2 (row I1): install root, mirrors
   *  runtime-artifact-install-plan.cts's identically-named field — see its
   *  doc comment. */
  targetDir?: string | null;
}

interface ArtifactKind {
  kind: string;
  destSubpath: string;
  prefix: string;
  // #2911: optional install-root override (e.g. Codex skills -> $HOME/.agents),
  // set by resolveRuntimeArtifactLayout's dispatchKindEntry. Must be honored as
  // a FALLBACK by every destination-computation call site — see applySurface.
  home?: string;
  stage: (resolvedProfile: { name: string; skills: Set<string> | '*'; agents: Set<string> }, agentCtx?: AgentCtx) => string;
}

interface Layout {
  runtime: string;
  configDir: string;
  scope?: 'local' | 'global';
  kinds: ArtifactKind[];
}

interface ApplySurfaceOptions {
  resolveAttribution?: (runtime: string) => string | null | undefined;
  homedir?: () => string;
  platform?: string;
  /** Candidate committed state. When present, artifacts are promoted first and
   * this exact state is durably published last. Omitted means state-neutral
   * re-materialization of the already committed selection. */
  surfaceState?: SurfaceState | null;
  gateParticipant?: {
    path: string;
    oldExists: boolean;
    oldBytes: string;
    newBytes: string;
  };
  gatePath?: string;
  withGateLock?: <T>(fn: () => T) => T;
  prepareGateParticipant?: () => NonNullable<ApplySurfaceOptions['gateParticipant']>;
  expectedSurface?: { exists: boolean; bytes: string };
}

interface ExactFileState {
  exists: boolean;
  bytes: string;
  sha256: string;
}

interface SurfaceEntryOperation {
  root: string;
  name: string;
  target: string;
  stage: string;
  backup: string;
  oldExists: boolean;
  oldDigest: string | null;
  newExists: boolean;
  newDigest: string | null;
}

interface SurfaceGateOperation {
  target: string;
  stage: string;
  backup: string;
  oldExists: boolean;
  oldDigest: string | null;
  newDigest: string;
}

interface SurfaceJournal {
  version: 1;
  transactionId: string;
  phase: 'promoting' | 'complete';
  oldSurface: ExactFileState;
  newSurface: ExactFileState;
  operations: SurfaceEntryOperation[];
  createdRoots: string[];
  gate?: SurfaceGateOperation;
}

interface StagedKind {
  kind: ArtifactKind;
  stagedDir: string;
  destDir: string;
}

interface SurfaceApplyResult {
  name: string;
  skills: Set<string>;
  agents: Set<string>;
  warning?: string;
}

function sha256(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function surfaceBytes(surfaceState: SurfaceState): string {
  return JSON.stringify(surfaceState, null, 2) + '\n';
}

function exactFileState(filePath: string): ExactFileState {
  try {
    const bytes = fs.readFileSync(filePath, 'utf8');
    return { exists: true, bytes, sha256: sha256(bytes) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, bytes: '', sha256: sha256('') };
    }
    throw err;
  }
}

function fsyncDirectoryBestEffort(dirPath: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'EBADF', 'EPERM'].includes(code ?? '')) throw err;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed / best effort */ }
    }
  }
}

/** Ledger-strength single-file replacement: exclusive temp, file fsync,
 * rename, then parent-directory fsync. Never falls back to a direct write. */
function durableWriteFileSync(filePath: string, bytes: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`,
  );
  let fd: number | undefined;
  try {
    fd = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(fd, bytes, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    retryRenameSync(tempPath, filePath);
    fsyncDirectoryBestEffort(dir);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* best effort */ }
    }
    try { fs.rmSync(tempPath, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}

function durableRemoveFileSync(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  fsyncDirectoryBestEffort(path.dirname(filePath));
}

function durableRemoveEntrySync(entryPath: string): void {
  fs.rmSync(entryPath, { recursive: true, force: true });
  fsyncDirectoryBestEffort(path.dirname(entryPath));
}

function durableRemoveEmptyDirectorySync(dirPath: string): void {
  try {
    fs.rmdirSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  fsyncDirectoryBestEffort(path.dirname(dirPath));
}

function durableRenameSync(fromPath: string, toPath: string): void {
  retryRenameSync(fromPath, toPath);
  fsyncDirectoryBestEffort(path.dirname(fromPath));
  if (path.dirname(toPath) !== path.dirname(fromPath)) {
    fsyncDirectoryBestEffort(path.dirname(toPath));
  }
}

function fsyncTreeBestEffort(entryPath: string): void {
  const stat = fs.lstatSync(entryPath);
  if (stat.isSymbolicLink()) {
    fsyncDirectoryBestEffort(path.dirname(entryPath));
    return;
  }
  if (stat.isFile()) {
    let fd: number | undefined;
    try {
      fd = fs.openSync(entryPath, 'r');
      fs.fsyncSync(fd);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    return;
  }
  if (!stat.isDirectory()) return;
  for (const entry of fs.readdirSync(entryPath)) fsyncTreeBestEffort(path.join(entryPath, entry));
  fsyncDirectoryBestEffort(entryPath);
}

function digestEntry(entryPath: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(entryPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (stat.isSymbolicLink()) return `link:${fs.readlinkSync(entryPath)}`;
  if (stat.isFile()) return `file:${stat.mode & 0o777}:${sha256(fs.readFileSync(entryPath))}`;
  if (!stat.isDirectory()) return `other:${stat.mode & 0o777}:${stat.size}`;
  const rows: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = path.join(dir, entry.name);
      const childRel = path.posix.join(rel.replace(/\\/g, '/'), entry.name);
      const childStat = fs.lstatSync(child);
      if (childStat.isSymbolicLink()) rows.push(`${childRel}|link|${fs.readlinkSync(child)}`);
      else if (childStat.isDirectory()) { rows.push(`${childRel}|dir|${childStat.mode & 0o777}`); walk(child, childRel); }
      else if (childStat.isFile()) rows.push(`${childRel}|file|${childStat.mode & 0o777}|${sha256(fs.readFileSync(child))}`);
      else rows.push(`${childRel}|other|${childStat.mode & 0o777}|${childStat.size}`);
    }
  };
  walk(entryPath, '');
  return `dir:${stat.mode & 0o777}:${sha256(rows.join('\n'))}`;
}

// ---------------------------------------------------------------------------
// State IO
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} SurfaceState
 * @property {string} baseProfile
 * @property {string[]} disabledClusters
 * @property {string[]} explicitAdds
 * @property {string[]} explicitRemoves
 */

interface SurfaceState {
  baseProfile: string;
  disabledClusters: string[];
  explicitAdds: string[];
  explicitRemoves: string[];
}

/**
 * Read the surface state from a runtime config directory.
 *
 * @param runtimeConfigDir
 * @returns null if file missing or corrupt
 */
function readSurface(runtimeConfigDir: string): SurfaceState | null {
  const filePath = path.join(runtimeConfigDir, SURFACE_FILE_NAME);
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    // Structural validation — must have these fields with expected types
    if (typeof parsed !== 'object' || parsed === null) return null;
    const p = parsed as Record<string, unknown>;
    if (typeof p['baseProfile'] !== 'string') return null;
    if (!Array.isArray(p['disabledClusters'])) return null;
    if (!Array.isArray(p['explicitAdds'])) return null;
    if (!Array.isArray(p['explicitRemoves'])) return null;
    return {
      baseProfile: p['baseProfile'],
      disabledClusters: p['disabledClusters'] as string[],
      explicitAdds: p['explicitAdds'] as string[],
      explicitRemoves: p['explicitRemoves'] as string[],
    };
  } catch {
    return null;
  }
}

/**
 * Write the surface state atomically via the platform seam (mkdir + tmp+rename).
 */
function writeSurface(runtimeConfigDir: string, surfaceState: SurfaceState): void {
  durableWriteFileSync(path.join(runtimeConfigDir, SURFACE_FILE_NAME), surfaceBytes(surfaceState));
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Expand cluster names to skill stems using the provided clusterMap.
 */
function clustersToSkills(clusterNames: string[], clusterMap: ClusterMap | Record<string, string[]>): Set<string> {
  const result = new Set<string>();
  for (const name of clusterNames) {
    const members = (clusterMap as Record<string, ReadonlyArray<string> | undefined>)[name];
    // FIX 5: guard against non-iterable members — malformed registry must never throw
    if (!Array.isArray(members)) continue;
    for (const s of (members as string[])) result.add(s);
  }
  return result;
}

/**
 * Normalize manifest inputs to the skill-dependency Map shape expected by
 * resolveProfile/computeClosure.
 *
 * Supports:
 *  - canonical Map<string, string[]>
 *  - legacy plain object map: { [stem]: string[] }
 *  - parsed gsd-file-manifest.json object ({ files: { ... } }) by rebuilding
 *    the dependency manifest from the install source tree
 */
function normalizeSkillManifest(runtimeConfigDir: string, manifest: Map<string, string[]> | object | null | undefined): Map<string, string[]> {
  if (manifest instanceof Map) {
    return manifest;
  }
  if (!manifest || typeof manifest !== 'object') {
    return new Map();
  }

  // Legacy/ad-hoc object map: stem -> requires[]
  const arrayEntries = Object.entries(manifest as Record<string, unknown>).filter(([, value]) => Array.isArray(value)) as [string, string[]][];
  if (arrayEntries.length > 0) {
    return new Map(arrayEntries.map(([stem, deps]) => [stem, deps]));
  }

  // Parsed gsd-file-manifest.json shape: rebuild the dependency map from source.
  const manifestObj = manifest as Record<string, unknown>;
  if (manifestObj['files'] && typeof manifestObj['files'] === 'object') {
    const srcCommandsDir = findInstallSourceRoot(runtimeConfigDir);
    return loadSkillsManifest(srcCommandsDir);
  }

  return new Map();
}

/**
 * Resolve the effective surface to a typed profile-like object.
 * Shape: { name, skills: Set<string>|'*', agents: Set<string> }
 *
 * Resolution order:
 * 1. Start with base profile resolved via resolveProfile()
 * 2. Remove skills in disabled clusters
 * 3. Add explicitAdds (and their transitive closure)
 * 4. Remove explicitRemoves (only the stem itself, no cascade)
 *
 * ADR-857 phase 4c: optional registry param.  When present:
 *   - capability clusters are merged into the effective cluster map so
 *     capability-owned skill groups are disable-able.
 *   - registry is threaded into resolveProfile so capability skills
 *     participate in the base skill set and their requires: chains expand.
 */
function resolveSurface(runtimeConfigDir: string, manifest: Map<string, string[]> | object, clusterMap?: ClusterMap | Record<string, string[]>, registry?: { capabilityClusters?: Record<string, string[]>; profileMembership?: Record<string, { tier: string; profiles: string[] }> }, surfaceOverride?: SurfaceState | null): { name: string; skills: Set<string>; agents: Set<string> } {
  // Merge capability clusters into the cluster map when registry is provided.
  // The ADR-857 phase 4a HARD gate guarantees that when a capId matches a CLUSTERS
  // key, the values are EQUAL — so the spread is idempotent for matching names.
  // Defense-in-depth: if a capId collides with a hand-authored CLUSTERS key AND
  // the values DIFFER (future drift bypassing the gate), prefer the hand-authored
  // value so disable behavior is never silently changed by a stale registry entry.
  // Also guard: skip entries whose value is not a string[] (malformed registry).
  let cm: ClusterMap | Record<string, string[]> = clusterMap || CLUSTERS;
  if (registry && registry.capabilityClusters && typeof registry.capabilityClusters === 'object') {
    const baseCm = cm;
    const capClusters = registry.capabilityClusters;
    const merged: Record<string, string[]> = { ...(baseCm as Record<string, string[]>) };
    for (const capId of Object.keys(capClusters)) {
      const val = capClusters[capId];
      // FIX 5: skip malformed (non-array) entries — never throw on bad registry
      if (!Array.isArray(val)) continue;
      // FIX 4: if the capId matches an existing cluster key, only override when
      // the values are identical (guaranteed by 4a gate).  If they differ, the
      // hand-authored value wins — prefer known-correct disable behavior over
      // a potentially stale registry entry.
      if (Object.prototype.hasOwnProperty.call(baseCm, capId)) {
        const existing = (baseCm as Record<string, readonly string[] | string[]>)[capId];
        if (!Array.isArray(existing)) { merged[capId] = val; continue; }
        // Values differ → hand-authored wins (skip the override)
        if (existing.length !== val.length || existing.some((v, i) => v !== val[i])) continue;
      }
      // Prototype-pollution guard (parity with _capabilitySkillsForMode in install-profiles.cts)
      if (capId === '__proto__' || capId === 'constructor' || capId === 'prototype') continue;
      merged[capId] = val;
    }
    cm = merged;
  }
  const skillManifest = normalizeSkillManifest(runtimeConfigDir, manifest);
  const surface = surfaceOverride === undefined ? readSurface(runtimeConfigDir) : surfaceOverride;

  // Determine base profile name: from surface state or from .gsd-profile marker
  const baseProfileName = (surface && surface.baseProfile)
    ? surface.baseProfile
    : (readActiveProfile(runtimeConfigDir) || 'full');

  // Resolve base profile — thread registry so capability skills are included.
  const baseResolved = resolveProfile({
    modes: baseProfileName.split(',').map((s: string) => s.trim()),
    manifest: skillManifest,
    registry,
  });

  // If full, we need to enumerate all skills from the manifest
  let skills: Set<string>;
  if (baseResolved.skills === '*') {
    // Materialize all skill stems from manifest
    skills = new Set<string>();
    for (const [key] of skillManifest) {
      if (!key.startsWith('_calls_agents_')) skills.add(key);
    }
    // Issue #2045 (DEFECT 1): third-party capability skills live at
    // ~/.gsd/capabilities/<id>/skills/<stem>/SKILL.md — NOT in the runtime skills
    // dir → never in skillManifest → never in the Set → surfaced:false. The
    // overlay-aware registry's `capabilityClusters` already covers accepted
    // overlay caps (composed by loadRegistry({includeInstalled})), so union its
    // values into the surfaced Set. This is IDEMPOTENT for first-party skills
    // (their stems are already on disk → already in the Set) and ADDITIVE for
    // third-party skills (the fix). The 'full' profile means everything, and
    // every cap's profileMembership profiles-array includes 'full' (it is the
    // suffix top), so no per-tier gate is needed here — this invariant is owned
    // by gen-capability-registry.cjs deriveProfileMembership (PROFILE_RANK suffix)
    // + deriveCapabilityClusters (same non-empty-skills scoping); revisit both if
    // either derivation changes. Prototype-pollution guard mirrors the cluster-
    // merge block above (lines 217-240). NOTE: third-party cap agents are NOT
    // unioned here (skillManifest has no `_calls_agents_` companion for them) —
    // v1 scopes to skills-only caps per issue #2045; agents are a follow-up.
    if (registry && registry.capabilityClusters && typeof registry.capabilityClusters === 'object') {
      const BANNED = ['__proto__', 'constructor', 'prototype'];
      for (const capId of Object.keys(registry.capabilityClusters)) {
        if (BANNED.includes(capId)) continue;
        const stems = (registry.capabilityClusters as Record<string, unknown>)[capId];
        if (!Array.isArray(stems)) continue;
        for (const s of stems) {
          if (typeof s === 'string' && s.length > 0) skills.add(s);
        }
      }
    }
  } else {
    skills = new Set(baseResolved.skills);
  }

  if (surface) {
    // Step 2: remove disabled cluster members
    const disabledSkills = clustersToSkills(surface.disabledClusters, cm);
    for (const s of disabledSkills) skills.delete(s);

    // Step 3: add explicitAdds with transitive closure
    if (surface.explicitAdds.length > 0) {
      const addSet = new Set(surface.explicitAdds);
      // Compute closure of adds
      const queue = [...addSet];
      const visited = new Set(addSet);
      while (queue.length > 0) {
        const stem = queue.pop()!;
        const deps = skillManifest.get(stem) || [];
        for (const dep of deps) {
          if (!visited.has(dep)) {
            visited.add(dep);
            queue.push(dep);
          }
        }
      }
      for (const s of visited) skills.add(s);
    }

    // Step 4: remove explicitRemoves (stem only, no cascade)
    for (const s of surface.explicitRemoves) {
      skills.delete(s);
    }
  }

  // Derive agents from skills
  const agents = new Set<string>();
  for (const skillStem of skills) {
    const agentRefs = skillManifest.get(`_calls_agents_${skillStem}`) || [];
    for (const agentStem of agentRefs) agents.add(agentStem);
  }

  const name = surface ? `surface:${surface.baseProfile}` : `profile:${baseProfileName}`;
  return { name, skills, agents };
}

function isExistingOwnedSkill(
  destDir: string,
  name: string,
  prefix: string,
  canonicalStems: ReadonlySet<string>,
): boolean {
  if (prefix === '') return canonicalStems.has(name);
  if (!name.startsWith(prefix)) return false;
  if (canonicalStems.has(name.slice(prefix.length))) return true;
  const entryPath = path.join(destDir, name);
  try {
    const entryStat = fs.lstatSync(entryPath);
    if (!entryStat.isDirectory() || entryStat.isSymbolicLink()) return false;
    const markerPath = path.join(entryPath, CAPABILITY_SKILL_MARKER);
    return fs.lstatSync(markerPath).isFile();
  } catch {
    return false;
  }
}

function desiredEntriesForKind(stagedKind: StagedKind, runtime: string): Map<string, string> {
  const desired = new Map<string, string>();
  const { kind, stagedDir } = stagedKind;
  if (!fs.existsSync(stagedDir)) return desired;

  if (kind.kind === 'skills') {
    for (const entry of fs.readdirSync(stagedDir, { withFileTypes: true })) {
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        desired.set(entry.name, path.join(stagedDir, entry.name));
      }
    }
    return desired;
  }

  const agentExt = runtimeArtifactConversion.agentFileExtensionFor(runtime);
  const namespacedByDir = runtimeArtifactLayout.isNamespacedByDir(kind.kind, kind.destSubpath, kind.prefix);
  for (const entry of fs.readdirSync(stagedDir, { withFileTypes: true })) {
    if ((!entry.isFile() && !entry.isSymbolicLink()) || !entry.name.endsWith('.md')) continue;
    const destName = agentExt && kind.kind === 'agents'
      ? entry.name.replace(/\.md$/, agentExt)
      : (kind.kind === 'agents' || namespacedByDir)
        ? entry.name
        : `${kind.prefix}${entry.name.slice(0, -3)}.md`;
    desired.set(destName, path.join(stagedDir, entry.name));
  }
  return desired;
}

function existingOwnedEntryNames(
  stagedKind: StagedKind,
  desired: ReadonlyMap<string, string>,
  manifest: Map<string, string[]>,
): Set<string> {
  const { kind, destDir } = stagedKind;
  const owned = new Set<string>(desired.keys());
  if (!fs.existsSync(destDir)) return owned;
  const canonicalStems = new Set([...manifest.keys()].filter((name) => !name.startsWith('_calls_agents_')));

  for (const entry of fs.readdirSync(destDir, { withFileTypes: true })) {
    const name = entry.name;
    if (kind.kind === 'skills') {
      if (isExistingOwnedSkill(destDir, name, kind.prefix, canonicalStems)) {
        owned.add(name);
      } else if (
        entry.isDirectory() &&
        !entry.isSymbolicLink() &&
        kind.prefix !== '' &&
        name.startsWith(kind.prefix) &&
        !desired.has(name)
      ) {
        // Preserve the pre-transaction ownership contract: a prefix match alone
        // never authorizes deletion, and ambiguous user-created directories are
        // surfaced to the operator instead of disappearing silently.
        process.stderr.write(
          `[gsd] Warning: ${name} matches GSD prefix '${kind.prefix}' but is not in the manifest — preserving (user-owned or unknown)\n`,
        );
      }
      continue;
    }
    if (!name.endsWith('.md') && !(kind.kind === 'agents' && name.endsWith('.agent.md'))) continue;
    const namespacedByDir = runtimeArtifactLayout.isNamespacedByDir(kind.kind, kind.destSubpath, kind.prefix);
    if (kind.kind === 'agents') {
      if (manifest.size > 0 && name.startsWith('gsd-')) owned.add(name);
    } else if (kind.kind === 'commands') {
      if (namespacedByDir || (kind.prefix && name.startsWith(kind.prefix))) owned.add(name);
    }
  }
  return owned;
}

function copyEntryForPromotion(source: string, stage: string): void {
  fs.rmSync(stage, { recursive: true, force: true });
  fs.cpSync(source, stage, { recursive: true, dereference: false, preserveTimestamps: true });
  fsyncTreeBestEffort(stage);
  fsyncDirectoryBestEffort(path.dirname(stage));
}

function buildSurfaceJournal(
  runtimeConfigDir: string,
  layout: Layout,
  stagedKinds: StagedKind[],
  manifest: Map<string, string[]>,
  candidateSurface: SurfaceState | null | undefined,
  gateParticipant?: ApplySurfaceOptions['gateParticipant'],
): SurfaceJournal {
  const transactionId = `${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
  const surfacePath = path.join(runtimeConfigDir, SURFACE_FILE_NAME);
  const oldSurface = exactFileState(surfacePath);
  const candidateBytes = candidateSurface && surfaceBytes(candidateSurface);
  const newSurface: ExactFileState = candidateSurface === undefined
    ? oldSurface
    : candidateSurface === null
      ? { exists: false, bytes: '', sha256: sha256('') }
      : { exists: true, bytes: candidateBytes as string, sha256: sha256(candidateBytes as string) };
  const operations: SurfaceEntryOperation[] = [];
  const createdRoots = new Set<string>();
  let operationIndex = 0;

  try {
    for (const stagedKind of stagedKinds) {
      const desired = desiredEntriesForKind(stagedKind, layout.runtime);
      const ownedNames = existingOwnedEntryNames(stagedKind, desired, manifest);
      if (!fs.existsSync(stagedKind.destDir)) createdRoots.add(stagedKind.destDir);
      for (const name of [...ownedNames].sort()) {
        if (name !== path.basename(name)) throw new Error(`surface entry name is not confined: ${name}`);
        const target = path.join(stagedKind.destDir, name);
        const siblingDir = path.dirname(stagedKind.destDir);
        const stage = path.join(siblingDir, `.gsd-surface-stage-${transactionId}-${operationIndex}`);
        const backup = path.join(siblingDir, `.gsd-surface-backup-${transactionId}-${operationIndex}`);
        operationIndex++;
        const source = desired.get(name);
        if (source) copyEntryForPromotion(source, stage);
        operations.push({
          root: stagedKind.destDir,
          name,
          target,
          stage,
          backup,
          oldExists: digestEntry(target) !== null,
          oldDigest: digestEntry(target),
          newExists: source !== undefined,
          newDigest: source ? digestEntry(stage) : null,
        });
      }
    }

    let gate: SurfaceGateOperation | undefined;
    if (gateParticipant) {
      const gateDir = path.dirname(gateParticipant.path);
      fs.mkdirSync(gateDir, { recursive: true });
      const stage = path.join(gateDir, `.gsd-surface-stage-${transactionId}-gate`);
      const backup = path.join(gateDir, `.gsd-surface-backup-${transactionId}-gate`);
      durableWriteFileSync(stage, gateParticipant.newBytes);
      gate = {
        target: gateParticipant.path,
        stage,
        backup,
        oldExists: gateParticipant.oldExists,
        oldDigest: gateParticipant.oldExists ? sha256(gateParticipant.oldBytes) : null,
        newDigest: sha256(gateParticipant.newBytes),
      };
    }

    return {
      version: 1,
      transactionId,
      phase: 'promoting',
      oldSurface,
      newSurface,
      operations,
      createdRoots: [...createdRoots],
      ...(gate ? { gate } : {}),
    };
  } catch (err) {
    for (const operation of operations) {
      try { fs.rmSync(operation.stage, { recursive: true, force: true }); } catch { /* best effort */ }
      try { fs.rmSync(operation.backup, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    throw err;
  }
}

function writeSurfaceJournal(runtimeConfigDir: string, journal: SurfaceJournal): void {
  durableWriteFileSync(
    path.join(runtimeConfigDir, SURFACE_JOURNAL_FILE_NAME),
    JSON.stringify(journal, null, 2) + '\n',
  );
}

function assertOperationConfined(operation: SurfaceEntryOperation, transactionId: string, allowedRoots: ReadonlySet<string>): void {
  const root = path.resolve(operation.root);
  if (!allowedRoots.has(root)) throw new Error(`surface recovery refused unknown destination root: ${root}`);
  if (operation.name !== path.basename(operation.name)) throw new Error('surface recovery refused unconfined entry name');
  if (path.resolve(operation.target) !== path.resolve(root, operation.name)) throw new Error('surface recovery refused mismatched target path');
  const sibling = path.dirname(root);
  if (path.dirname(path.resolve(operation.stage)) !== sibling || !path.basename(operation.stage).startsWith(`.gsd-surface-stage-${transactionId}-`)) {
    throw new Error('surface recovery refused unconfined stage path');
  }
  if (path.dirname(path.resolve(operation.backup)) !== sibling || !path.basename(operation.backup).startsWith(`.gsd-surface-backup-${transactionId}-`)) {
    throw new Error('surface recovery refused unconfined backup path');
  }
}

function promoteOperation(operation: SurfaceEntryOperation): void {
  if (digestEntry(operation.target) !== operation.oldDigest) {
    throw new Error(`surface transaction conflict at ${operation.target}`);
  }
  fs.mkdirSync(operation.root, { recursive: true });
  if (operation.oldExists) durableRenameSync(operation.target, operation.backup);
  if (operation.newExists) durableRenameSync(operation.stage, operation.target);
}

function promoteGate(gate: SurfaceGateOperation): void {
  const current = fs.existsSync(gate.target) ? sha256(fs.readFileSync(gate.target)) : null;
  if (current !== gate.oldDigest) throw new Error(`surface transaction conflict at ${gate.target}`);
  if (gate.oldExists) durableRenameSync(gate.target, gate.backup);
  durableRenameSync(gate.stage, gate.target);
}

function removeCustody(journal: SurfaceJournal, runtimeConfigDir: string): void {
  for (const operation of journal.operations) {
    fs.rmSync(operation.stage, { recursive: true, force: true });
    fs.rmSync(operation.backup, { recursive: true, force: true });
  }
  if (journal.gate) {
    fs.rmSync(journal.gate.stage, { recursive: true, force: true });
    fs.rmSync(journal.gate.backup, { recursive: true, force: true });
  }
  fs.rmSync(path.join(runtimeConfigDir, SURFACE_JOURNAL_FILE_NAME), { force: true });
  fsyncDirectoryBestEffort(runtimeConfigDir);
}

function restoreOldParticipants(journal: SurfaceJournal): void {
  const failures: string[] = [];
  const all = [...journal.operations].reverse();
  for (const operation of all) {
    try {
      const targetDigest = digestEntry(operation.target);
      const backupDigest = digestEntry(operation.backup);
      if (operation.oldExists) {
        if (targetDigest === operation.oldDigest) {
          // Already restored.
        } else if (backupDigest === operation.oldDigest) {
          durableRemoveEntrySync(operation.target);
          fs.mkdirSync(operation.root, { recursive: true });
          durableRenameSync(operation.backup, operation.target);
        } else {
          throw new Error('old backup is missing or changed');
        }
      } else if (targetDigest === operation.newDigest || targetDigest === null) {
        durableRemoveEntrySync(operation.target);
      } else {
        throw new Error('target changed externally');
      }
    } catch (err) {
      failures.push(`${operation.target}: ${(err as Error).message}`);
    }
  }

  if (journal.gate) {
    const gate = journal.gate;
    try {
      const targetHash = fs.existsSync(gate.target) ? sha256(fs.readFileSync(gate.target)) : null;
      const backupHash = fs.existsSync(gate.backup) ? sha256(fs.readFileSync(gate.backup)) : null;
      if (gate.oldExists) {
        if (targetHash !== gate.oldDigest) {
          if (backupHash !== gate.oldDigest) throw new Error('old config backup is missing or changed');
          durableRemoveFileSync(gate.target);
          durableRenameSync(gate.backup, gate.target);
        }
      } else if (targetHash === gate.newDigest || targetHash === null) {
        durableRemoveFileSync(gate.target);
      } else {
        throw new Error('config changed externally');
      }
    } catch (err) {
      failures.push(`${gate.target}: ${(err as Error).message}`);
    }
  }

  if (failures.length > 0) throw new Error(`surface rollback incomplete: ${failures.join('; ')}`);
  for (const root of journal.createdRoots) {
    try {
      if (fs.existsSync(root) && fs.readdirSync(root).length === 0) durableRemoveEmptyDirectorySync(root);
    } catch { /* a concurrent/unknown entry keeps the root */ }
  }
}

function finishNewParticipants(journal: SurfaceJournal): void {
  const failures: string[] = [];
  for (const operation of journal.operations) {
    try {
      const targetDigest = digestEntry(operation.target);
      if (operation.newExists) {
        if (targetDigest === operation.newDigest) continue;
        if (targetDigest !== null) throw new Error('target changed externally');
        if (digestEntry(operation.stage) !== operation.newDigest) throw new Error('new stage is missing or changed');
        fs.mkdirSync(operation.root, { recursive: true });
        durableRenameSync(operation.stage, operation.target);
      } else if (targetDigest !== null) {
        if (targetDigest === operation.oldDigest) durableRemoveEntrySync(operation.target);
        else throw new Error('target changed externally');
      }
    } catch (err) {
      failures.push(`${operation.target}: ${(err as Error).message}`);
    }
  }
  if (journal.gate) {
    const gate = journal.gate;
    try {
      const targetHash = fs.existsSync(gate.target) ? sha256(fs.readFileSync(gate.target)) : null;
      if (targetHash !== gate.newDigest) {
        if (targetHash !== null) throw new Error('config changed externally');
        if (!fs.existsSync(gate.stage) || sha256(fs.readFileSync(gate.stage)) !== gate.newDigest) throw new Error('new config stage is missing or changed');
        durableRenameSync(gate.stage, gate.target);
      }
    } catch (err) {
      failures.push(`${gate.target}: ${(err as Error).message}`);
    }
  }
  if (failures.length > 0) throw new Error(`surface roll-forward incomplete: ${failures.join('; ')}`);
}

function validateJournal(
  journal: SurfaceJournal,
  layout: Layout,
  expectedGatePath?: string,
): void {
  if (journal.version !== 1 || typeof journal.transactionId !== 'string') throw new Error('surface recovery journal is malformed');
  const allowedRoots = new Set(layout.kinds.map((kind) => path.resolve(assertDestWithinConfigHome(kind.home ?? layout.configDir, kind.destSubpath))));
  for (const operation of journal.operations) assertOperationConfined(operation, journal.transactionId, allowedRoots);
  for (const root of journal.createdRoots) {
    if (!allowedRoots.has(path.resolve(root))) throw new Error(`surface recovery refused unknown created root: ${root}`);
  }
  if (journal.gate) {
    if (!expectedGatePath || path.resolve(journal.gate.target) !== path.resolve(expectedGatePath)) {
      throw new Error('surface recovery requires the original authorized planning config path');
    }
    const gateDir = path.dirname(path.resolve(expectedGatePath));
    if (path.dirname(path.resolve(journal.gate.stage)) !== gateDir || path.dirname(path.resolve(journal.gate.backup)) !== gateDir) {
      throw new Error('surface recovery refused unconfined gate custody path');
    }
  }
}

function readSurfaceJournal(runtimeConfigDir: string): SurfaceJournal | null {
  const journalPath = path.join(runtimeConfigDir, SURFACE_JOURNAL_FILE_NAME);
  try {
    const parsed = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as SurfaceJournal;
    return parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`surface recovery journal is unreadable: ${(err as Error).message}`);
  }
}

function reconcileSurfaceTransaction(runtimeConfigDir: string, layout: Layout, expectedGatePath?: string): 'none' | 'rolled-back' | 'committed' {
  const journal = readSurfaceJournal(runtimeConfigDir);
  if (!journal) return 'none';
  validateJournal(journal, layout, expectedGatePath);
  const currentSurface = exactFileState(path.join(runtimeConfigDir, SURFACE_FILE_NAME));
  const matchesOld = currentSurface.exists === journal.oldSurface.exists && currentSurface.sha256 === journal.oldSurface.sha256;
  const matchesNew = currentSurface.exists === journal.newSurface.exists && currentSurface.sha256 === journal.newSurface.sha256;

  if (journal.phase === 'complete' || (!matchesOld && matchesNew)) {
    finishNewParticipants(journal);
    removeCustody(journal, runtimeConfigDir);
    return 'committed';
  }
  if (matchesOld) {
    restoreOldParticipants(journal);
    removeCustody(journal, runtimeConfigDir);
    return 'rolled-back';
  }
  throw new Error('surface recovery conflict: committed state matches neither recorded old nor new bytes');
}

function withSurfaceMutationLock<T>(runtimeConfigDir: string, layout: Layout, expectedGatePath: string | undefined, fn: () => T): T {
  const lockPath = path.join(runtimeConfigDir, SURFACE_LOCK_FILE_NAME);
  if (HELD_SURFACE_LOCKS.has(lockPath)) return fn();
  const handle = capabilityLock.acquireLock(lockPath, { waitForFresh: true, maxAttempts: 400, throwOnError: true });
  if (!handle) throw new Error(`Runtime Surface mutation is already in progress: ${lockPath}`);
  HELD_SURFACE_LOCKS.add(lockPath);
  try {
    reconcileSurfaceTransaction(runtimeConfigDir, layout, expectedGatePath);
    return fn();
  } finally {
    HELD_SURFACE_LOCKS.delete(lockPath);
    capabilityLock.releaseLock(handle);
  }
}

function executeSurfaceJournal(runtimeConfigDir: string, journal: SurfaceJournal): { committed: boolean; warning?: string } {
  const journalPath = path.join(runtimeConfigDir, SURFACE_JOURNAL_FILE_NAME);
  writeSurfaceJournal(runtimeConfigDir, journal);
  try {
    for (const operation of journal.operations) promoteOperation(operation);
    if (journal.gate) promoteGate(journal.gate);

    if (journal.oldSurface.exists === journal.newSurface.exists && journal.oldSurface.sha256 === journal.newSurface.sha256) {
      journal.phase = 'complete';
      writeSurfaceJournal(runtimeConfigDir, journal);
    } else {
      if (journal.newSurface.exists) {
        durableWriteFileSync(path.join(runtimeConfigDir, SURFACE_FILE_NAME), journal.newSurface.bytes);
      } else {
        durableRemoveFileSync(path.join(runtimeConfigDir, SURFACE_FILE_NAME));
      }
    }
  } catch (err) {
    const current = exactFileState(path.join(runtimeConfigDir, SURFACE_FILE_NAME));
    const committed = current.exists === journal.newSurface.exists && current.sha256 === journal.newSurface.sha256 &&
      !(journal.oldSurface.exists === journal.newSurface.exists && journal.oldSurface.sha256 === journal.newSurface.sha256);
    if (committed) {
      return { committed: true, warning: `surface committed; cleanup/recovery required: ${(err as Error).message}` };
    }
    try {
      restoreOldParticipants(journal);
      removeCustody(journal, runtimeConfigDir);
    } catch (rollbackErr) {
      throw new Error(`${(err as Error).message}; recovery retained because rollback failed: ${(rollbackErr as Error).message}`);
    }
    throw err;
  }

  try {
    removeCustody(journal, runtimeConfigDir);
    return { committed: true };
  } catch (err) {
    // State (or the internal state-neutral completion phase) is already
    // committed. Keep custody for the next reconciliation and report success.
    if (!fs.existsSync(journalPath)) writeSurfaceJournal(runtimeConfigDir, journal);
    return { committed: true, warning: `surface committed; cleanup/recovery required: ${(err as Error).message}` };
  }
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

/**
 * Re-stage the active surface using the resolved layout.
 * Iterates layout.kinds and syncs each artifact kind to its destination.
 */
function applySurface(runtimeConfigDir: string, layout: Layout, manifest: Map<string, string[]> | object, clusterMap?: ClusterMap | Record<string, string[]>, registry?: { capabilityClusters?: Record<string, string[]>; profileMembership?: Record<string, { tier: string; profiles: string[] }> }, opts?: ApplySurfaceOptions, deps: TestHomeGuardDeps = {}): SurfaceApplyResult {
  if (path.resolve(runtimeConfigDir) !== path.resolve(layout.configDir)) {
    throw new TypeError('applySurface runtimeConfigDir must match layout.configDir');
  }
  // #3712: the dest selection below prefers `kind.home` over layout.configDir and
  // then hands it to the destructive _syncGsdDir, so surface apply is a third
  // escape route into the developer's real home alongside install/uninstall.
  testHomeGuard.assertTestHomeSandboxed('applySurface', layout.runtime, layout.kinds, {
    os: deps.os, env: deps.env,
  });
  return withSurfaceMutationLock(runtimeConfigDir, layout, opts?.gateParticipant?.path ?? opts?.gatePath, () => {
    if (opts?.expectedSurface) {
      const current = exactFileState(path.join(runtimeConfigDir, SURFACE_FILE_NAME));
      if (current.exists !== opts.expectedSurface.exists || current.bytes !== opts.expectedSurface.bytes) {
        throw new Error('surface transaction conflict: committed state changed before the mutation lock was acquired');
      }
    }
    const skillManifest = normalizeSkillManifest(layout.configDir, manifest);
    const resolved = resolveSurface(layout.configDir, skillManifest, clusterMap, registry, opts?.surfaceState);
    // #1575: agents kind mirrors createRuntimeArtifactInstallPlan. Build the
    // converter context once, then pre-stage EVERY kind before any destination
    // entry is renamed.
    const homedirFn: () => string = opts?.homedir ?? (() => os.homedir());
    const resolvedTarget = posixNormalize(path.resolve(layout.configDir));
    const homeDir = posixNormalize(homedirFn());
    const isGlobal = isGlobalScope(layout.scope ?? 'global');
    const pathPrefix = runtimeArtifactConversion._computePathPrefix({
      isGlobal,
      isOpencode: layout.runtime === 'opencode',
      isWindowsHost: (opts?.platform ?? process.platform) === 'win32',
      resolvedTarget,
      homeDir,
    });
    const attribution = opts?.resolveAttribution ? opts.resolveAttribution(layout.runtime) : undefined;
    const agentCtx: AgentCtx = { runtime: layout.runtime, pathPrefix, attribution, targetDir: layout.configDir };
    const surfaceState = opts && Object.prototype.hasOwnProperty.call(opts, 'surfaceState')
      ? opts.surfaceState
      : readSurface(layout.configDir);
    const baseProfileName = surfaceState?.baseProfile ?? readActiveProfile(layout.configDir) ?? 'full';
    const hasSurfaceMods = !!surfaceState && (
      surfaceState.disabledClusters.length > 0 ||
      surfaceState.explicitAdds.length > 0 ||
      surfaceState.explicitRemoves.length > 0
    );
    const isUnmodifiedFull = baseProfileName === 'full' && !hasSurfaceMods;
    const stagedKinds: StagedKind[] = [];
    const tempDirsToClean = new Set<string>();

    try {
      for (const kind of layout.kinds) {
        let staged = kind.kind === 'agents'
          ? kind.stage(isUnmodifiedFull ? { ...resolved, skills: '*' as const } : resolved, agentCtx)
          : kind.stage(resolved);
        tempDirsToClean.add(staged);
        if (kind.kind === 'skills' || kind.kind === 'kimi-agents') {
          const rewritten = runtimeArtifactConversion.rewriteStagedSkillBodies(staged, {
            runtime: layout.runtime,
            configDir: layout.configDir,
            scope: layout.scope ?? 'global',
          }) as string | undefined;
          if (rewritten && rewritten !== staged) { staged = rewritten; tempDirsToClean.add(rewritten); }
        } else if (kind.kind === 'commands') {
          const rewritten = runtimeArtifactConversion.rewriteStagedCommandBodies(staged, {
            runtime: layout.runtime,
            configDir: layout.configDir,
            scope: layout.scope ?? 'global',
          }) as string | undefined;
          if (rewritten && rewritten !== staged) { staged = rewritten; tempDirsToClean.add(rewritten); }
        }
        stagedKinds.push({
          kind,
          stagedDir: staged,
          destDir: assertDestWithinConfigHome(kind.home ?? layout.configDir, kind.destSubpath),
        });
      }

      const commit = (): { committed: boolean; warning?: string } => {
        const gateParticipant = opts?.prepareGateParticipant
          ? opts.prepareGateParticipant()
          : opts?.gateParticipant;
        const journal = buildSurfaceJournal(
          runtimeConfigDir,
          layout,
          stagedKinds,
          skillManifest,
          opts?.surfaceState,
          gateParticipant,
        );
        return executeSurfaceJournal(runtimeConfigDir, journal);
      };
      const outcome = opts?.withGateLock ? opts.withGateLock(commit) : commit();
      if (outcome.warning) process.stderr.write(`[gsd] Warning: ${outcome.warning}\n`);

      // A retired kind has no current layout entry to plan. Keep the existing
      // manifest-proven cleanup after the state-last commit; failures here are
      // advisory because the requested new surface is already committed.
      try {
        retiredArtifactCleanup.pruneRetiredRuntimeArtifacts(layout.runtime, layout.configDir);
      } catch (err) {
        process.stderr.write(`[gsd] Warning: surface committed but retired-artifact cleanup failed: ${(err as Error).message}\n`);
      }
      return outcome.warning ? { ...resolved, warning: outcome.warning } : resolved;
    } finally {
      for (const dir of tempDirsToClean) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
      }
    }
  });
}

/**
 * Prune GSD-managed skill directories from a skills directory.
 *
 * Removes every directory in `skillsDir` that is GSD-owned but NOT listed
 * in `retainedNames`. User-owned dirs (not matching the GSD ownership criteria)
 * are always preserved.
 *
 * Ownership criteria:
 *   - Non-empty prefix (e.g. 'gsd-'): dir name starts with that prefix AND
 *     EITHER appears in the manifest (first-party membership) OR carries the
 *     persisted `CAPABILITY_SKILL_MARKER` file (#2322 HIGH-3: a third-party
 *     capability skill, self-certifying and independent of current registry
 *     state — so an uninstalled/unsurfaced capability's stale skill is still
 *     prunable even though it no longer appears in any registry view). Dirs
 *     that match the prefix but satisfy NEITHER are treated as user-owned and
 *     preserved — this prevents data loss for user-created gsd-* directories.
 *     A warning is written to stderr when such a dir is encountered.
 *   - Empty prefix (Hermes): dir name appears as a canonical skill stem in the
 *     manifest. User dirs not in the manifest are preserved. (Hermes does not
 *     yet stage third-party capability skills, so the marker check does not
 *     apply on this path.)
 *   - Empty prefix without manifest, or manifest not a Map: conservative; no
 *     dirs are removed.
 *
 * This is the single point of truth for skill-dir pruning. Both _syncGsdDir
 * (surface apply) and callers that need stand-alone pruning use this function.
 *
 * @param skillsDir        directory that contains the gsd-STEM sub-dirs
 * @param retainedNames    set of directory names to keep (e.g. 'gsd-help')
 * @param prefix           GSD dir prefix, e.g. 'gsd-' (or '' for Hermes)
 * @param manifest         optional; required for Hermes empty-prefix case
 *                         and for manifest-membership gate in prefixed case.
 *                         Must be a Map; any other type is treated as missing.
 */
function pruneSkillDirs(skillsDir: string, retainedNames: Set<string>, prefix: string, manifest?: Map<string, string[]>): void {
  if (!fs.existsSync(skillsDir)) return;

  // Finding 2: guard against callers passing a truthy non-Map as manifest.
  // A non-Map manifest would throw on .keys(); treat it as absent and be conservative.
  const safeManifest = (manifest instanceof Map) ? manifest : null;

  // Build the canonical stem set from the manifest (used for both prefixed and Hermes paths).
  // Deletion requires manifest membership — without a valid manifest, be conservative.
  const canonicalStems = safeManifest
    ? new Set([...safeManifest.keys()].filter(k => !k.startsWith('_calls_agents_')))
    : null;

  for (const entry of fs.readdirSync(skillsDir)) {
    const entryPath = path.join(skillsDir, entry);
    if (!fs.statSync(entryPath).isDirectory()) continue;

    let isGsdOwned: boolean;
    if (prefix !== '') {
      if (!entry.startsWith(prefix)) {
        // Does not match prefix at all — user-owned, preserve.
        continue;
      }
      // #2322: an entry in THIS apply's retained set is unambiguously wanted —
      // check that BEFORE the first-party-manifest-membership gate below. The
      // manifest only ever knows gsd-core's own bundled stems; a materialized
      // third-party capability skill (retained via the resolved profile's
      // registry union, #2045/#2322) has no manifest entry at all, so without
      // this early check it fell into the "unknown, preserve with warning"
      // branch on EVERY apply — misreporting a live, GSD-managed capability
      // skill as "user-owned or unknown" noise. This does not change any
      // deletion outcome (a retained entry was always preserved — see the
      // `retainedNames.has(entry)` check further below); it only short-
      // circuits the ambiguous-ownership warning for entries we already know,
      // this apply, are wanted.
      if (retainedNames.has(entry)) continue;
      // Finding 1 fix: prefix match is necessary but NOT sufficient.
      // The dir must also be in the manifest to be considered GSD-owned.
      // A user-created gsd-* dir that isn't in the manifest is preserved with a warning.
      const stem = entry.slice(prefix.length);
      if (canonicalStems && canonicalStems.has(stem)) {
        isGsdOwned = true;
      } else if (fs.existsSync(path.join(entryPath, CAPABILITY_SKILL_MARKER))) {
        // #2322 HIGH-3: not a first-party stem, but self-certified as a
        // GSD-managed THIRD-PARTY capability skill via the persisted marker
        // (written by install-profiles.cts stageSkillsForRuntimeAsSkills at
        // stage time). Without this, an orphaned capability skill — its
        // owning capability uninstalled/unsurfaced and no longer appearing in
        // ANY registry view — had no manifest entry at all and fell into the
        // "unknown, preserve with warning" branch below FOREVER: uninstalling
        // a malicious capability never actually removed its already-staged
        // instructions from the agent's context. The marker makes ownership
        // self-certifying at prune time, independent of current registry
        // state (or even of whether a manifest was supplied at all).
        isGsdOwned = true;
      } else if (!canonicalStems) {
        // No manifest available and no capability marker: cannot confirm
        // ownership — preserve conservatively (silent).
        continue;
      } else {
        process.stderr.write(
          `[gsd] Warning: ${entry} matches GSD prefix '${prefix}' but is not in the manifest — preserving (user-owned or unknown)\n`
        );
        continue;
      }
    } else if (canonicalStems) {
      // Hermes: GSD-owned iff the directory name appears in the canonical manifest.
      isGsdOwned = canonicalStems.has(entry);
    } else {
      // No manifest available: be conservative, don't remove anything.
      continue;
    }

    if (!isGsdOwned) continue;         // Hermes path only: preserve user-owned dirs not in manifest
    if (retainedNames.has(entry)) continue; // GSD-owned and in retain set
    try {
      fs.rmSync(entryPath, { recursive: true, force: true });
    } catch (err) {
      process.stderr.write(`surface: failed to prune ${entryPath}: ${(err as Error).message}\n`);
    }
  }
}

/**
 * Sync destination directory from staged source.
 *
 * For 'commands' kind: iterate *.md files in destDir, remove if not in staged set.
 * For 'agents' kind: same, but only remove files starting with 'gsd-' prefix.
 * For 'skills' kind: iterate directories in destDir matching kind.prefix; add missing
 *   by copying recursively; remove dirs not in staged set. Preserves dirs not matching
 *   the prefix (user-owned skills). Pruning is delegated to pruneSkillDirs().
 *
 * For Hermes (empty prefix): uses manifest membership to discriminate GSD-owned vs
 * user-owned dirs. GSD-owned = stem in manifest; removal targets = in manifest AND
 * not in staged set. User-owned (not in manifest) are always preserved.
 */
function _syncGsdDir(stagedDir: string, destDir: string, kind: ArtifactKind | string, manifest?: Map<string, string[]>, runtime?: string): void {
  if (!fs.existsSync(stagedDir)) return;
  fs.mkdirSync(destDir, { recursive: true });

  // Normalize: allow legacy string context for backward-compat with internal callers
  const kindName = (typeof kind === 'string') ? kind : kind.kind;
  const kindPrefix = (typeof kind === 'object' && kind !== null) ? kind.prefix : 'gsd-';

  // #1575 / #2103: agent files are renamed .md -> <agentFileExtension> at copy
  // time when the runtime's descriptor declares hostBehaviors.agentFileExtension
  // (e.g. copilot's '.agent.md'), mirroring install-engine.cts's staged-copy
  // loop (`_copyStaged`) — ONE descriptor read shared by both surfaces instead
  // of a duplicated hardcoded `runtime === 'copilot'` literal. Other runtimes
  // (no agentFileExtension declared) keep the staged filename verbatim.
  const _agentExt = runtime ? runtimeArtifactConversion.agentFileExtensionFor(runtime) : undefined;
  const isRenamedAgents = !!_agentExt && kindName === 'agents';

  if (kindName === 'skills') {
    // Skills kind: work with directories, not files.
    // Each staged entry is a directory named ${prefix}${stem}.
    const stagedDirs = new Set<string>(
      fs.readdirSync(stagedDir).filter(entry => {
        return fs.statSync(path.join(stagedDir, entry)).isDirectory();
      })
    );

    // Copy missing dirs from staged to dest (always overwrite to ensure content is current)
    for (const dirName of stagedDirs) {
      const destSubDir = path.join(destDir, dirName);
      fs.cpSync(path.join(stagedDir, dirName), destSubDir, { recursive: true });
    }

    // Prune GSD-owned dirs that are no longer in the staged set.
    // pruneSkillDirs() is the single point of truth for this logic.
    pruneSkillDirs(destDir, stagedDirs, kindPrefix, manifest);
  } else {
    // commands / agents kind: mirror installRuntimeArtifacts (_copyStaged /
    // _removeGsdEntries in bin/install.js) so surface produces the SAME files as a
    // fresh install (#816). Flat command dirs (opencode/cursor/augment/kilo) take
    // the gsd- prefix on copy; namespaced command dirs (commands/gsd) and agents
    // keep their staged names. Copying staged names verbatim previously diverged
    // from install and orphaned the installed gsd-*.md files, and the unscoped
    // prune deleted user-owned command files.
    //
    // Single source of truth: runtimeArtifactLayout.isNamespacedByDir (#2871
    // Phase 2 review finding — this rule previously drifted independently
    // across install-engine.cts / surface.cts / runtime-artifact-layout.cts).
    const kindDestSubpath = (typeof kind === 'object' && kind !== null && kind.destSubpath) ? kind.destSubpath : '';
    const namespacedByDir = runtimeArtifactLayout.isNamespacedByDir(kindName, kindDestSubpath, kindPrefix);

    const stagedFiles = fs.readdirSync(stagedDir).filter(f => f.endsWith('.md'));
    const stagedDestNames = new Set<string>();
    for (const file of stagedFiles) {
      const destName = isRenamedAgents
        ? file.replace(/\.md$/, _agentExt)
        : (kindName === 'agents' || namespacedByDir)
          ? file
          : `${kindPrefix}${file.slice(0, -3)}.md`;
      fs.copyFileSync(path.join(stagedDir, file), path.join(destDir, destName));
      stagedDestNames.add(destName);
    }

    // Prune stale GSD-owned files not in the staged set, preserving user-owned files
    // (mirrors install's prefix-scoped _removeGsdEntries):
    //   - agents: only gsd-* are GSD-owned (copilot: gsd-*.agent.md)
    //   - flat command dirs: only `${kindPrefix}`-prefixed are GSD-owned
    //   - namespaced command dirs: the whole dir is GSD-owned
    const shouldPruneAgents = !(kindName === 'agents' && (!manifest || manifest.size === 0));
    if (shouldPruneAgents) {
      for (const file of fs.readdirSync(destDir).filter(f => f.endsWith('.md'))) {
        if (kindName === 'agents' && !file.startsWith('gsd-')) continue;
        if (kindName === 'commands' && !namespacedByDir && kindPrefix && !file.startsWith(kindPrefix)) continue;
        if (!stagedDestNames.has(file)) {
          try { fs.unlinkSync(path.join(destDir, file)); } catch { /* ignore */ }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

/**
 * List the currently enabled and disabled skills with token cost.
 *
 * Token cost = sum of description lengths ÷ 4 (mirrors audit script).
 * Descriptions are read from the install source (findInstallSourceRoot).
 */
function listSurface(runtimeConfigDir: string, manifest: Map<string, string[]> | object, clusterMap?: ClusterMap | Record<string, string[]>, registry?: { capabilityClusters?: Record<string, string[]>; profileMembership?: Record<string, { tier: string; profiles: string[] }> }): { enabled: string[]; disabled: string[]; tokenCost: number } {
  const skillManifest = normalizeSkillManifest(runtimeConfigDir, manifest);
  const resolved = resolveSurface(runtimeConfigDir, skillManifest, clusterMap, registry);

  // All known stems from manifest (exclude _calls_agents_ meta keys)
  const allStems: string[] = [];
  for (const [key] of skillManifest) {
    if (!key.startsWith('_calls_agents_')) allStems.push(key);
  }

  const enabledSet = resolved.skills instanceof Set ? resolved.skills : new Set(allStems);

  const enabled = allStems.filter(s => enabledSet.has(s)).sort();
  const disabled = allStems.filter(s => !enabledSet.has(s)).sort();

  // Compute token cost by reading descriptions from the install source
  const srcCommandsDir = findInstallSourceRoot(runtimeConfigDir);
  let tokenCost = 0;
  for (const stem of enabled) {
    const filePath = path.join(srcCommandsDir, `${stem}.md`);
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const descMatch = content.match(/^description:\s*(.+)$/m);
      if (descMatch) {
        tokenCost += Math.ceil(descMatch[1].trim().length / 4);
      }
    } catch { /* ignore */ }
  }

  return { enabled, disabled, tokenCost };
}

/** Return a settled materialized view. Readers never wait behind a live writer:
 * they report retry, while a crash-left journal is reconciled under the same
 * mutation lock before any state is described as settled. */
function listSettledSurface(
  runtimeConfigDir: string,
  layout: Layout,
  manifest: Map<string, string[]> | object,
  clusterMap?: ClusterMap | Record<string, string[]>,
  registry?: { capabilityClusters?: Record<string, string[]>; profileMembership?: Record<string, { tier: string; profiles: string[] }> },
  expectedGatePath?: string,
): { enabled: string[]; disabled: string[]; tokenCost: number } {
  if (path.resolve(runtimeConfigDir) !== path.resolve(layout.configDir)) {
    throw new TypeError('listSettledSurface runtimeConfigDir must match layout.configDir');
  }
  const lockPath = path.join(runtimeConfigDir, SURFACE_LOCK_FILE_NAME);
  if (HELD_SURFACE_LOCKS.has(lockPath)) {
    throw new Error('Runtime Surface mutation is in progress; retry');
  }
  // Two attempts are the minimum that lets acquireLock atomically steal a
  // verified-stale lock and then create our successor lock in this same call.
  // Live holders remain fail-fast because waitForFresh stays false.
  const handle = capabilityLock.acquireLock(lockPath, { maxAttempts: 2, throwOnError: true });
  if (!handle) throw new Error('Runtime Surface mutation is in progress; retry');
  try {
    reconcileSurfaceTransaction(runtimeConfigDir, layout, expectedGatePath);
    return listSurface(runtimeConfigDir, manifest, clusterMap, registry);
  } finally {
    capabilityLock.releaseLock(handle);
  }
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export = {
  readSurface,
  writeSurface,
  resolveSurface,
  applySurface,
  listSurface,
  listSettledSurface,
  withSurfaceMutationLock,
  reconcileSurfaceTransaction,
  // Exported for testing and for callers that need stand-alone pruning
  pruneSkillDirs,
  _syncGsdDir,
};
