// Offline fleet decisions use the reviewed catalog. Only this maintenance job
// contacts upstreams. It has no access to fleet credentials or telemetry.
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { nodeBulletins, zstdAdvisories } from '../services/control-api/src/services/runtime-catalog.ts';

const github = 'https://api.github.com/repos/';
const nvd = 'https://services.nvd.nist.gov/rest/json/cves/2.0?keywordSearch=';
const inventory = new URL('./runtime-review.json', import.meta.url);

async function json(url) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: 'error' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return await response.json();
    } catch (error) {
      if (attempt >= 2) throw new Error('Cannot verify ' + url + ': ' + error.message);
      await delay(15_000 * (attempt + 1));
    }
  }
}

function requireData(condition, source) {
  if (!condition) throw new Error('Invalid or incomplete data from ' + source);
}

export async function collect(get = json) {
  const [posts, releases, zstd] = await Promise.all([
    get(github + 'nodejs/nodejs.org/contents/apps/site/pages/en/blog/vulnerability'),
    get('https://nodejs.org/dist/index.json'),
    get(github + 'meta/zstd/releases/latest'),
  ]);
  const result = {};
  requireData(Array.isArray(posts) && posts.length && posts.length < 1000, 'Node.js bulletins');
  for (const { name, sha } of posts) {
    requireData(typeof name === 'string' && /^[a-z0-9_-]+\.mdx?$/i.test(name)
      && /^[a-f0-9]{40}$/.test(sha) && !result['bulletin/' + name], 'Node.js bulletins');
    result['bulletin/' + name] = 'git:sha1:' + sha;
  }
  requireData(Array.isArray(releases) && releases.length, 'Node.js releases');
  for (const { version, security } of releases) {
    if (security === true && /^v\d+\.\d+\.\d+$/.test(version)) {
      result['security/' + version] = true;
    }
  }
  requireData(/^v\d+\.\d+\.\d+$/.test(zstd?.tag_name) && !zstd.draft && !zstd.prerelease
    && Number.isFinite(Date.parse(zstd.updated_at)), 'Zstandard releases');
  result['zstd/' + zstd.tag_name] = zstd.updated_at;

  // Broad searches catch CVEs before CPE assignment. Some hits are consumers
  // or alternate implementations. Review candidates before adding any rule.
  for (const term of ['zstandard', 'zstd']) {
    const page = await get(nvd + term);
    requireData(Array.isArray(page?.vulnerabilities) && page.startIndex === 0
      && page.totalResults > 0 && page.totalResults === page.vulnerabilities.length, 'NVD ' + term);
    for (const { cve } of page.vulnerabilities) {
      requireData(/^CVE-\d{4}-\d{4,}$/.test(cve?.id) && Number.isFinite(Date.parse(cve.lastModified))
        && !result[term + '/' + cve.id], 'NVD ' + term);
      result[term + '/' + cve.id] = cve.lastModified;
    }
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b, 'en')));
}

export function review(previous, current) {
  const changes = [];
  for (const key of new Set([...Object.keys(previous), ...Object.keys(current)])) {
    if (!Object.hasOwn(previous, key)) changes.push('Added ' + key);
    else if (!Object.hasOwn(current, key)) changes.push('Removed ' + key);
    else if (previous[key] !== current[key]) changes.push('Changed ' + key);
  }
  const engine = JSON.parse(readFileSync(new URL('../packages/agent/package.json', import.meta.url), 'utf8')).engines.node;
  for (const range of engine.split('||')) {
    const major = range.trim().match(/^\^(\d+)\./)?.[1];
    requireData(major, 'agent Node.js support range');
    const prefix = 'security/v' + major + '.';
    const latest = Object.keys(current).filter(key => key.startsWith(prefix))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
    if (!latest || !nodeBulletins.some(({ fixed }) => latest === 'security/v' + fixed)) {
      changes.push('Review Node.js ' + major + ' catalog coverage for ' + (latest ?? 'missing release line'));
    }
  }
  for (const { fixed } of nodeBulletins) {
    if (!current['security/v' + fixed]) changes.push('Missing Node.js security release ' + fixed);
  }
  for (const { advisory } of zstdAdvisories) {
    if (!current['zstandard/' + advisory] && !current['zstd/' + advisory]) changes.push('Missing NVD entry ' + advisory);
  }
  return changes;
}

if (import.meta.main) {
  const current = await collect();
  if (process.argv.includes('--candidate')) {
    console.log(JSON.stringify(current, null, 2));
  } else {
    const changes = review(JSON.parse(readFileSync(inventory, 'utf8')), current);
    if (changes.length) {
      console.error('Runtime advisory review required. See scripts/README.md.');
      for (const change of changes) console.error(change);
      process.exitCode = 1;
    } else {
      console.log('Verified ' + Object.keys(current).length + ' upstream records against the reviewed inventory.');
    }
  }
}
