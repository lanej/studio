import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';

const previews = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const repository = process.env.GITHUB_REPOSITORY;

async function get(url, sha) {
  url.searchParams.set('revision', sha);
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function verify({ sha, url, digest }) {
  for (let attempt = 0; attempt < 18; attempt += 1) {
    try {
      const [revision, entry] = await Promise.all([get(new URL('revision.txt', url), sha), get(new URL(url), sha)]);
      if (revision.toString().trim() === sha && createHash('sha256').update(entry).digest('hex') === digest) return;
    } catch (error) {
      console.log(error.message);
    }
    if (attempt < 17) await setTimeout(5000);
  }
  throw new Error(`${url} did not serve the verified build for ${sha}`);
}

const results = await Promise.allSettled(previews.map(async (record) => {
  const { number, sha, url, digest } = record;
  let failure;
  if (digest) {
    try {
      await verify(record);
    } catch (error) {
      failure = error;
    }
  }
  const path = `repos/${repository}`;
  const pr = JSON.parse(execFileSync('gh', ['api', `${path}/pulls/${number}`], { encoding: 'utf8' }));
  if (pr.state !== 'open' || pr.base.ref !== 'main' || pr.head.repo?.full_name !== repository || pr.head.sha !== sha) return;
  const context = `Studio website preview (#${number})`;
  const verified = digest && !failure;
  const state = verified ? 'success' : 'error';
  const target = verified ? url : `${process.env.GITHUB_SERVER_URL}/${repository}/actions/runs/${process.env.GITHUB_RUN_ID}`;
  const description = verified ? `View PR #${number} at ${sha.slice(0, 12)}` : 'Preview unavailable. See the documentation run.';
  const { statuses } = JSON.parse(execFileSync('gh', ['api', `${path}/commits/${sha}/status`], { encoding: 'utf8' }));
  if (!statuses.some((status) => status.context === context && status.state === state && status.target_url === target)) {
    execFileSync('gh', ['api', '-X', 'POST', `${path}/statuses/${sha}`, '-f', `state=${state}`,
      '-f', `context=${context}`, '-f', `target_url=${target}`, '-f', `description=${description}`]);
  }
  if (failure) throw failure;
  if (verified) console.log(`Verified PR #${number} at ${url}`);
}));
for (const result of results) {
  if (result.status === 'rejected') {
    console.error(result.reason.message);
    process.exitCode = 1;
  }
}
