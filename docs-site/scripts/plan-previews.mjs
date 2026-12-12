import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../../.github/workflows/documentation.yml', import.meta.url), 'utf8'));
const paths = workflow.on.push.paths;
if (paths.some((pattern) => /[*?!\[\]+]/.test(pattern.replace(/\/\*\*$/, '')))) {
  throw new Error('Documentation paths must be literal files or directory/** patterns.');
}
const { GITHUB_REPOSITORY: repository, GITHUB_EVENT_NAME: event, PAGES_URL: pages } = process.env;
const site = new URL(pages);
site.protocol = 'https:';
site.pathname = site.pathname.replace(/\/*$/, '/');

function api(endpoint, paginate = false) {
  const flags = paginate ? ['--paginate', '--slurp'] : [];
  const data = JSON.parse(execFileSync('gh', ['api', ...flags, `repos/${repository}/${endpoint}`], {
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  }));
  return paginate ? data.flat() : data;
}

function touchesDocs(number) {
  return api(`pulls/${number}/files?per_page=100`, true).some(({ filename, previous_filename }) =>
    [filename, previous_filename].filter(Boolean).some((file) => paths.some((pattern) =>
      pattern.endsWith('/**') ? file.startsWith(pattern.slice(0, -2)) : file === pattern)));
}

function urlFor(number) {
  return new URL(`previews/pr-${number}/`, site);
}

function hasPreviewLink({ number, sha, url }) {
  return api(`commits/${sha}/status`).statuses.some((status) =>
    status.context === `Studio website preview (#${number})` && status.state === 'success' && status.target_url === url);
}

const previews = api('pulls?state=open&base=main&per_page=100', true)
  .filter((pr) => pr.head.repo?.full_name === repository && touchesDocs(pr.number))
  .map(({ number, head }) => ({ number, sha: head.sha, url: urlFor(number).href }));

let publish = true;
if (event === 'workflow_run') {
  const response = await fetch(new URL('previews/revisions.json', site), {
    cache: 'no-store',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok && response.status !== 404) throw new Error(`Could not read deployed preview revisions: HTTP ${response.status}`);
  const published = response.ok ? await response.json() : {};
  publish = previews.length !== Object.keys(published).length ||
    previews.some((preview) => published[preview.number] !== preview.sha || !hasPreviewLink(preview));
}

console.log(`publish=${publish}`);
console.log(`previews=${JSON.stringify(previews)}`);
console.log(`site=${site.href}`);
