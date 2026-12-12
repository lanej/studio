import assert from 'node:assert/strict';
import { access, readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { base, origin } from '../site-url.mjs';

const root = fileURLToPath(new URL('../dist/', import.meta.url));
const pages = new Map();

async function collect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await collect(path);
    else if (entry.name === 'index.html') {
      pages.set(`/${relative(root, path).replace(/index\.html$/, '')}`, await readFile(path, 'utf8'));
    }
  }
}
await collect(root);

for (const route of [
  '/',
  '/guides/',
  '/guides/indie/',
  '/guides/producer/',
  '/guides/publisher/',
  '/guides/copydesk/',
  '/guides/stagehand/',
  '/guides/one-sheet/',
  '/local-apis/',
  '/reference/producer/',
  '/reference/publisher/',
  '/reference/copydesk/',
  '/reference/producer/services/producer-v1-reviewservice/submitreview/',
]) assert.ok(pages.has(route), `Missing page ${route}`);

const failures = [];
for (const [route, content] of pages) {
  if (!content.includes(`rel="canonical" href="${new URL(base + route, origin)}"`))
    failures.push(`${route}: incorrect canonical URL`);
  for (const [, encoded] of content.matchAll(/\s(?:href|src|srcset)="([^"]+)"/g)) {
    const link = encoded.replaceAll('&amp;', '&');
    if (/^(?:[\w+.-]+:|\/\/)/.test(link)) continue;
    const url = new URL(link, new URL(base + route, origin));
    if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
      failures.push(`${route}: link escapes the project base ${link}`);
      continue;
    }
    const target = decodeURIComponent(url.pathname.slice(base.length) || '/');
    const targetPage = pages.get(target) ?? pages.get(`${target}/`);
    if (targetPage !== undefined) {
      if (url.hash && !targetPage.includes(`id="${decodeURIComponent(url.hash.slice(1))}"`))
        failures.push(`${route}: missing anchor ${link}`);
    } else {
      try {
        await access(join(root, target));
      } catch {
        failures.push(`${route}: missing page or asset ${link}`);
      }
    }
  }
}
assert.equal(failures.length, 0, failures.slice(0, 20).join('\n'));
await access(join(root, 'pagefind', 'pagefind-entry.json'));
console.log(`Verified ${pages.size} pages, project-relative links, anchors, assets, canonical URLs, and search.`);
