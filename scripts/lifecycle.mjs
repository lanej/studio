#!/usr/bin/env bun
import './runtime.mjs';
import { selectedHost, runtimeIdentity } from './host-identity.mjs';
import { activation } from './activation.mjs';
import { pruneReleases, releaseKeep } from '../activation/releases.ts';
import { stateDirectory } from '../config/state.ts';
import { selectSourceFiles } from './source-files.ts';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const prefix = resolve(process.env.STUDIO_PREFIX ?? join(homedir(), '.local'));
const store = join(prefix, 'share/studio');
const launcher = join(prefix, 'bin/studio');
const minimum = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).engines.bun;
const action = process.argv[2];
function run(argv, cwd = root, capture = false) {
  const result = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8', stdio: capture ? 'pipe' : ['inherit', 'inherit', 'inherit'] });
  if (result.error || result.status !== 0) throw new Error(`${argv[0]} failed: ${result.error?.message ?? result.stderr ?? result.status}`);
  return result.stdout?.trim() ?? '';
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
function status() {
  let record = null;
  try {
    const release = dirname(dirname(readlinkSync(launcher)));
    const value = JSON.parse(readFileSync(join(release, 'installation.json'), 'utf8'));
    if (value.platform === process.platform && value.arch === process.arch && value.sha256 === digest(release, value.files)) record = value;
  } catch { /* A replaced or missing installation has unknown identity. */ }
  let host = null;
  try { if (record) host = selectedHost(record.minimum ?? minimum); } catch { /* Selected runtime stays unknown. */ }
  return { selected_host: host, installed_binary: existsSync(launcher) ? launcher : null, installed_revision: record?.revision ?? null,
    installed_fingerprint: record?.fingerprint ?? null, installed_identity: record && host ? runtimeIdentity(record.sha256, host.sha256, record.minimum ?? minimum) : null, installed_release: record === null ? null : dirname(dirname(readlinkSync(launcher))), running_revision: null,
    activation: 'Use guarded native checkpoints and verify the loaded host and bundle; legacy sessions require a trustworthy restoration path.' };
}
try {
  if (action === 'status') { console.log(JSON.stringify(status())); process.exit(0); }
  if (['inventory', 'checkpoint', 'restart', 'restore', 'verify'].includes(action)) {
    process.exit(await activation(action, status()));
  }
  if (!['build', 'restart'].includes(action)) throw new Error('Usage: bun scripts/lifecycle.mjs build|restart|status');
  const override = process.env.STUDIO_RELEASES_KEEP;
  const overrideKeep = override === undefined ? undefined : releaseKeep(override);
  const selected = selectedHost(minimum);
  // Source identity includes local edits and portable resources, never installed dependencies.
  const names = selectSourceFiles(root);
  const fingerprint = digest(root, names);
  if (existsSync(launcher) && !lstatSync(launcher).isSymbolicLink()) throw new Error(`Preserving local executable: ${launcher}`);
  mkdirSync(store, { recursive: true });
  const lock = join(store, 'install.lock');
  mkdirSync(lock); // Fail visibly rather than race another installation.
  let stage;
  try {
    const releases = join(store, 'releases');
    mkdirSync(releases, { recursive: true });
    const destination = join(releases, `${fingerprint}-${process.platform}-${process.arch}`);
    stage = join(releases, `.stage-${process.pid}`);
    mkdirSync(stage);
    for (const name of names) {
      mkdirSync(dirname(join(stage, name)), { recursive: true });
      cpSync(join(root, name), join(stage, name));
    }
    writeFileSync(join(stage, "source-files.json"), JSON.stringify([...new Set([...names, "source-files.json"])].sort()) + "\n");
    const bun = selected.path;
    run([bun, 'install', '--frozen-lockfile', '--ignore-scripts'], stage);
    run([bun, 'scripts/prepare-delegation.mjs'], stage);
    run([bun, 'scripts/check-build.mjs'], stage);
    let keep = overrideKeep;
    if (keep === undefined) {
      try {
        const configuration = JSON.parse(run(
          [bun, '--no-env-file', `--config=${join(stage, 'resources/bunfig.toml')}`, join(stage, 'cli.ts'), 'config'],
          process.cwd(), true,
        )).configuration;
        keep = configuration.installation?.releases?.keep ?? releaseKeep(undefined);
      } catch (error) {
        console.error(`Studio release cleanup deferred: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    let revision = null;
    try {
      if (run(['git', 'status', '--porcelain', '--untracked-files=all', '--', '.'], root, true) === '')
        revision = run(['git', 'rev-parse', 'HEAD'], root, true);
    } catch { /* A source export can be installed before its first commit. */ }
    const manifest = installedFiles(stage);
    const installed = { minimum, revision, fingerprint, platform: process.platform, arch: process.arch, files: manifest, sha256: digest(stage, manifest), installed_at: new Date().toISOString() };
    writeFileSync(join(stage, 'installation.json'), JSON.stringify(installed) + '\n');
    if (existsSync(destination)) {
      const previous = JSON.parse(readFileSync(join(destination, 'installation.json'), 'utf8'));
      if (previous.sha256 !== digest(destination, previous.files)) throw new Error('Existing release was modified; preserving it.');
      rmSync(stage, { recursive: true });
    } else renameSync(stage, destination);
    stage = undefined;
    run([bun, '--no-env-file', `--config=${join(destination, 'resources/bunfig.toml')}`, join(destination, 'scripts/configure.ts'), destination]);
    mkdirSync(dirname(launcher), { recursive: true });
    const link = `${launcher}.stage-${process.pid}`;
    try {
      symlinkSync(join(destination, 'scripts/studio'), link);
      renameSync(link, launcher);
    } finally { rmSync(link, { force: true }); }
    console.error(`Installed studio at ${launcher}. Reload or relaunch Pi when ready.`);
    if (keep !== undefined) try {
      const retention = pruneReleases(releases, destination, keep, join(stateDirectory(), 'activation'));
      if (retention.removed.length > 0)
        console.error(`Removed ${retention.removed.length} old Studio release(s); retained ${retention.retained}.`);
      if (retention.retained > keep)
        console.error(`Retained ${retention.retained} Studio releases (limit ${keep}); older releases are still in use.`);
    } catch (error) {
      console.error(`Studio release cleanup deferred: ${error instanceof Error ? error.message : String(error)}`);
    }
  } finally {
    if (stage !== undefined) rmSync(stage, { recursive: true, force: true });
    rmSync(lock, { recursive: true });
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
