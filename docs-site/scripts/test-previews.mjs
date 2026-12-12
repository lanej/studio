import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const assembler = fileURLToPath(new URL('./assemble-previews.mjs', import.meta.url));
const site = 'https://lanej.io/studio/';
const first = { number: 23, sha: 'a'.repeat(40), url: `${site}previews/pr-23/` };
const second = { number: 42, sha: 'b'.repeat(40), url: `${site}previews/pr-42/` };

function fixture(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'studio-preview-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const artifacts = join(workspace, 'artifacts');
  const production = join(workspace, 'dist');
  const manifest = join(workspace, 'manifest.json');
  mkdirSync(artifacts);
  mkdirSync(production);
  writeFileSync(join(production, 'index.html'), 'Production');
  return { artifacts, production, manifest };
}

function writePreview(directory, { url, sha }) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'index.html'), `<head><link rel="canonical" href="${url}"></head>Preview`);
  writeFileSync(join(directory, 'revision.txt'), sha + '\n');
}

function assemble({ artifacts, production, manifest }) {
  execFileSync(process.execPath, [assembler, artifacts, production, manifest], {
    env: { ...process.env, STUDIO_PREVIEWS: JSON.stringify([first, second]) },
    stdio: 'pipe',
  });
  assert.equal(readFileSync(join(production, 'index.html'), 'utf8'), 'Production');
  const records = JSON.parse(readFileSync(manifest, 'utf8'));
  assert.deepEqual(JSON.parse(readFileSync(join(production, 'previews/revisions.json'), 'utf8')), { 42: second.sha });
  return records;
}

test('associates a single flat artifact with its planned PR', (t) => {
  const paths = fixture(t);
  writePreview(paths.artifacts, second);
  const [missing, published] = assemble(paths);
  assert.equal(missing.digest, null);
  assert.equal(published.number, 42);
  assert.match(published.digest, /^[a-f0-9]{64}$/);
  assert.match(readFileSync(join(paths.production, 'previews/pr-42/index.html'), 'utf8'), /noindex, nofollow/);
  assert.ok(!existsSync(join(paths.production, 'previews/pr-23')));
});

test('isolates a wrong revision without suppressing a sibling preview', (t) => {
  const paths = fixture(t);
  writePreview(join(paths.artifacts, `studio-preview-23-${first.sha}`), { ...first, sha: second.sha });
  writePreview(join(paths.artifacts, `studio-preview-42-${second.sha}`), second);
  const [rejected, published] = assemble(paths);
  assert.equal(rejected.digest, null);
  assert.match(published.digest, /^[a-f0-9]{64}$/);
  assert.equal(readFileSync(join(paths.production, 'previews/pr-42/revision.txt'), 'utf8').trim(), second.sha);
});
