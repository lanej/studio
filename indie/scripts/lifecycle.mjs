#!/usr/bin/env bun
import './runtime.mjs';
import { selectedHost, runtimeIdentity } from './host-identity.mjs';
import { activation } from './activation.mjs';
import { legacyInstallations, lockStudioPackageReplacement, requireIdleInstallation } from '../activation/installation.ts';
import { stateDirectory } from '../config/state.ts';
import { selectSourceFiles } from './source-files.ts';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const prefix = resolve(process.env.STUDIO_PREFIX ?? join(homedir(), '.local'));
const lib = join(prefix, 'lib');
const installation = join(lib, 'studio');
const legacyStore = join(prefix, 'share/studio/releases');
const launcher = join(prefix, 'bin/studio');
const indieLauncher = join(prefix, 'bin/indie');
const minimum = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).engines.bun;
const action = process.argv[2];
function run(argv, cwd = root, capture = false) {
  const result = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8', stdio: capture ? 'pipe' : ['inherit', 'inherit', 'inherit'] });
  if (result.error || result.status !== 0) throw new Error(`${argv[0]} failed: ${result.error?.message ?? result.stderr ?? result.status}`);
  return result.stdout?.trim() ?? '';
}
const installSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
function registerPackage(bun) {
  // The installer settles registration even if its foreground process group is interrupted.
  return new Promise((resolve, reject) => {
    const child = spawn(bun, ['--no-env-file', `--config=${join(installation, 'resources/bunfig.toml')}`,
      join(installation, 'scripts/configure.ts'), installation], { cwd: root, detached: true, stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Studio Pi configuration failed: ${signal ?? code}`));
    });
  });
}
function aliasLegacyPackage(directory) {
  const stage = mkdtempSync(join(dirname(directory), '.studio-migration-'));
  const original = join(stage, 'previous');
  const alias = join(stage, 'package');
  try {
    symlinkSync(realpathSync(installation), alias);
    renameSync(directory, original);
    try {
      renameSync(alias, directory);
    } catch (error) {
      renameSync(original, directory);
      throw error;
    }
    rmSync(original, { recursive: true });
  } finally {
    if (!existsSync(original)) rmSync(stage, { recursive: true });
  }
}
function installedFiles(directory, relative = '') {
  return readdirSync(directory, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name)).flatMap(entry => {
    if (entry.name === 'installation.json' && relative === '') return [];
    const name = join(relative, entry.name);
    return entry.isDirectory() ? installedFiles(join(directory, entry.name), name) : [name];
  });
}
function digest(directory, names) {
  const hash = createHash('sha256');
  for (const name of names) {
    const file = join(directory, name);
    const info = lstatSync(file);
    hash.update(name).update('\0').update(String(info.mode & 0o777)).update(info.isSymbolicLink() ? 'link' : 'file').update('\0').update(info.isSymbolicLink() ? readlinkSync(file) : readFileSync(file)).update('\0');
  }
  return hash.digest('hex');
}
function installedRecord(directory, { complete = false } = {}) {
  try {
    const value = JSON.parse(readFileSync(join(directory, 'installation.json'), 'utf8'));
    if (!Array.isArray(value.files) || value.files.some((name) =>
      typeof name !== 'string' || isAbsolute(name) || name.split(/[\\/]/u).some((part) => !part || part === '.' || part === '..')
    )) return null;
    if (complete && JSON.stringify(value.files) !== JSON.stringify(installedFiles(directory))) return null;
    return value.sha256 === digest(directory, value.files) ? value : null;
  } catch { /* A missing or modified package has unknown identity. */ }
  return null;
}
function legacyPackage() {
  const target = realpathSync(launcher);
  const directory = dirname(dirname(target));
  return target === join(directory, 'scripts/studio') &&
      dirname(directory) === realpathSync(legacyStore) &&
      legacyInstallations(legacyStore).includes(directory) ? directory : null;
}
function installedLauncher() {
  const info = lstatSync(launcher, { throwIfNoEntry: false });
  if (!info) return null;
  if (info.isSymbolicLink()) return legacyPackage();
  if (!info.isFile() || !existsSync(join(installation, 'scripts/studio'))) return null;
  return readFileSync(launcher).equals(readFileSync(join(installation, 'scripts/studio'))) ? installation : null;
}
function status() {
  let directory = null;
  try { directory = installedLauncher(); } catch { /* A replaced launcher has unknown identity. */ }
  const candidate = directory === null ? null : installedRecord(directory);
  const record = candidate?.platform === process.platform && candidate.arch === process.arch ? candidate : null;
  let host = null;
  try { if (record) host = selectedHost(record.minimum ?? minimum); } catch { /* Selected runtime stays unknown. */ }
  return { selected_host: host, installed_binary: existsSync(launcher) ? launcher : null, installed_revision: record?.revision ?? null,
    installed_fingerprint: record?.fingerprint ?? null, installed_identity: record && host ? runtimeIdentity(record.sha256, host.sha256, record.minimum ?? minimum) : null, installed_release: record === null ? null : directory, running_revision: null,
    activation: 'Use guarded native checkpoints and verify the loaded host and bundle; legacy sessions require a trustworthy restoration path.' };
}
try {
  if (action === 'status') { console.log(JSON.stringify(status())); process.exit(0); }
  if (['inventory', 'checkpoint', 'restart', 'restore', 'verify'].includes(action)) {
    process.exit(await activation(action, status()));
  }
  if (action !== 'build') throw new Error('Usage: bun scripts/lifecycle.mjs build|restart|status');
  const selected = selectedHost(minimum);
  const names = selectSourceFiles(root);
  const fingerprint = digest(root, names);
  mkdirSync(lib, { recursive: true });
  const lock = join(lib, '.studio-install.lock');
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`Studio installation lock is held at ${lock}. If the installer was forcibly stopped, inspect its staging and previous package before retrying.`, { cause: error });
  }
  const stage = join(lock, 'package');
  const backup = join(lock, 'previous');
  let launcherStage;
  let launcherSwitched = false;
  let indieLinked = false;
  let committed = false;
  let interrupted = false;
  let releasePackage;
  const deferInterrupt = () => { interrupted = true; };
  try {
    const indie = lstatSync(indieLauncher, { throwIfNoEntry: false });
    if (indie && (!indie.isSymbolicLink() || readlinkSync(indieLauncher) !== 'studio'))
      throw new Error(`Preserving local executable: ${indieLauncher}`);
    let current = null;
    try { current = installedLauncher(); } catch { /* Preserve an unrecognized launcher below. */ }
    if (lstatSync(launcher, { throwIfNoEntry: false }) && current === null)
      throw new Error(`Preserving local executable: ${launcher}`);
    const previous = lstatSync(installation, { throwIfNoEntry: false });
    const previousRecord = previous?.isDirectory() === true ? installedRecord(installation, { complete: true }) : null;
    if (previous && (previousRecord === null || (current !== null && current !== installation)))
      throw new Error(`Preserving unrecognized or modified Studio package: ${installation}`);
    const legacy = current === null || current === installation ? [] : legacyInstallations(legacyStore);
    const activationDirectory = join(stateDirectory(), 'activation');
    const replace = previousRecord?.fingerprint !== fingerprint || previousRecord.platform !== process.platform || previousRecord.arch !== process.arch;
    if (replace || legacy.length > 0) releasePackage = lockStudioPackageReplacement(lib);
    const affected = [...legacy, ...(replace && previous ? [realpathSync(installation)] : [])];
    const runningBun = realpathSync(process.execPath);
    if (affected.some((path) => selected.path.startsWith(`${path}/`) || runningBun.startsWith(`${path}/`)))
      throw new Error('Run the installer with a shared Bun on PATH outside the Studio package being replaced.');
    requireIdleInstallation(affected, activationDirectory);
    const bun = selected.path;
    if (replace) {
      mkdirSync(stage);
      for (const name of names) {
        mkdirSync(dirname(join(stage, name)), { recursive: true });
        cpSync(join(root, name), join(stage, name));
      }
      writeFileSync(join(stage, 'source-files.json'), JSON.stringify([...new Set([...names, 'source-files.json'])].sort()) + '\n');
      run([bun, 'install', '--frozen-lockfile', '--ignore-scripts'], stage);
      run([bun, 'scripts/prepare-delegation.mjs'], stage);
      run([bun, 'scripts/check-build.mjs'], stage);
      let revision = null;
      try {
        if (run(['git', 'status', '--porcelain', '--untracked-files=all', '--', '.'], root, true) === '')
          revision = run(['git', 'rev-parse', 'HEAD'], root, true);
      } catch { /* A source export can be installed before its first commit. */ }
      const files = installedFiles(stage);
      const installed = { minimum, revision, fingerprint, platform: process.platform, arch: process.arch, files, sha256: digest(stage, files) };
      writeFileSync(join(stage, 'installation.json'), JSON.stringify(installed) + '\n');
    }
    if (replace || current === null) {
      mkdirSync(dirname(launcher), { recursive: true });
      launcherStage = mkdtempSync(join(dirname(launcher), '.studio-install-'));
      cpSync(join(replace ? stage : installation, 'scripts/studio'), join(launcherStage, 'next'));
      if (current === installation) linkSync(launcher, join(launcherStage, 'previous'));
      else if (current !== null) symlinkSync(readlinkSync(launcher), join(launcherStage, 'previous'));
    }
    let packageSwitched = false;
    for (const signal of installSignals) process.on(signal, deferInterrupt);
    try {
      if (replace) {
        requireIdleInstallation(affected, activationDirectory);
        if (previous) renameSync(installation, backup);
        try {
          renameSync(stage, installation);
        } catch (error) {
          if (previous) renameSync(backup, installation);
          throw error;
        }
        packageSwitched = true;
      }
      if (launcherStage !== undefined) {
        renameSync(join(launcherStage, 'next'), launcher);
        launcherSwitched = true;
      }
      if (!indie) {
        symlinkSync('studio', indieLauncher);
        indieLinked = true;
      }
      await registerPackage(bun);
      committed = true;
    } finally {
      if (!committed) {
        if (indieLinked) rmSync(indieLauncher);
        if (packageSwitched) {
          rmSync(installation, { recursive: true });
          if (previous) renameSync(backup, installation);
        }
        if (launcherSwitched) {
          if (current === null) rmSync(launcher);
          else renameSync(join(launcherStage, 'previous'), launcher);
          launcherSwitched = false;
        }
      }
    }
    for (const directory of legacy) {
      try {
        requireIdleInstallation([directory], activationDirectory);
        if (!installedRecord(directory, { complete: true }))
          throw new Error('its installed files differ from the recorded package');
        aliasLegacyPackage(directory);
      } catch (error) {
        console.error(`Preserved legacy Studio package ${directory}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    console.error(`Installed Indie at ${indieLauncher}. Relaunch Pi when ready.`);
  } finally {
    try {
      if (launcherStage !== undefined && (committed || !launcherSwitched))
        rmSync(launcherStage, { recursive: true });
      if (committed || !existsSync(backup)) rmSync(lock, { recursive: true });
      for (const signal of installSignals) process.off(signal, deferInterrupt);
    } finally {
      releasePackage?.();
    }
  }
  if (interrupted) console.error('Studio finished committing the installation after receiving an interrupt.');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
