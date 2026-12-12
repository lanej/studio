import assert from 'node:assert/strict';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const [artifacts, production, manifestFile] = process.argv.slice(2);
const records = JSON.parse(process.env.STUDIO_PREVIEWS);
const manifest = [];
const destinationRoot = join(production, 'previews');
mkdirSync(destinationRoot, { recursive: true });
// download-artifact extracts a single match directly into its requested path.
const flatEntry = join(artifacts, 'index.html');
const flatArtifact = existsSync(flatEntry) ? readFileSync(flatEntry, 'utf8') : '';

function canonical(url) {
  return `rel="canonical" href="${url}"`;
}

function markHtml(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) markHtml(file);
    else {
      assert.ok(entry.isFile(), `Non-regular file in preview: ${file}`);
      if (!file.endsWith('.html')) continue;
      const html = readFileSync(file, 'utf8');
      assert.ok(html.includes('</head>'), `Missing document head in ${file}`);
      writeFileSync(file, html.replace('</head>', '<meta name="robots" content="noindex, nofollow"></head>'));
    }
  }
}

for (const record of records) {
  const { number, sha } = record;
  assert.ok(Number.isSafeInteger(number) && number > 0 && /^[a-f0-9]{40}$/.test(sha), 'Invalid preview identity');
  const source = flatArtifact.includes(canonical(record.url))
    ? artifacts
    : join(artifacts, `studio-preview-${number}-${sha}`);
  if (!existsSync(source)) {
    manifest.push({ ...record, digest: null });
    continue;
  }
  let entry;
  try {
    assert.ok(lstatSync(source).isDirectory(), `Invalid preview artifact: ${source}`);
    assert.equal(readFileSync(join(source, 'revision.txt'), 'utf8').trim(), sha);
    markHtml(source);
    entry = readFileSync(join(source, 'index.html'));
    assert.ok(entry.includes(canonical(record.url)), 'Wrong canonical URL');
  } catch (error) {
    console.error(`Skipping preview for PR #${number}: ${error.message}`);
    manifest.push({ ...record, digest: null });
    continue;
  }
  const destination = join(destinationRoot, `pr-${number}`);
  cpSync(source, destination, { recursive: true, force: false, errorOnExist: true });
  manifest.push({ ...record, digest: createHash('sha256').update(entry).digest('hex') });
}
writeFileSync(manifestFile, JSON.stringify(manifest));
writeFileSync(join(destinationRoot, 'revisions.json'), JSON.stringify(Object.fromEntries(
  manifest.filter(({ digest }) => digest).map(({ number, sha }) => [number, sha]),
)));
