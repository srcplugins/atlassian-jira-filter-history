// Shared srcplugins file, synchronized across repositories.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Runs this repository's verified Forge CLI (config/prepare-forge-cli.mjs) with account
// credentials from the environment. Guards: any environment other than development needs
// FORGE_ALLOW_PRODUCTION=1, a registered app is never registered again, and the UI is rebuilt
// before build, deploy, lint and tunnel.

/**
 * Every environment the arguments name, read the way Forge's option parser (commander) reads
 * them: `-e X`, `-eX`, `-e=X`, `--environment X`, `--environment=X` and `-e` after other short
 * flags (`-fe X`). The environments command's option takes several values. With none, Forge uses
 * development.
 */
function environments(args, variadic) {
  const named = [];
  for (let i = 0; i < args.length; i++) {
    const option = args[i].match(/^(?:--environment|-[a-zA-Z]*?e)(?:=?(.+))?$/s);
    if (!option) continue;
    let taken = option[1] !== undefined;
    if (taken) named.push(option[1]);
    while ((variadic || !taken) && i + 1 < args.length && !/^-./s.test(args[i + 1])) {
      named.push(args[++i]);
      taken = true;
    }
  }
  return named;
}

/**
 * Waits until the app's storage indexes in `environment` are built. While one is, Forge's deploy
 * asks "Reindexing is currently in progress. Are you sure you want to deploy?" even with
 * --non-interactive, and fails without a terminal; a new index can take over
 * 20 minutes. FORGE_INDEX_WAIT_SECONDS bounds the wait (default 1800). A failed listing (no index
 * yet, or an older CLI) leaves the decision to deploy.
 */
/**
 * A number of seconds (0 or more) from the environment, else the default: a typo must not become
 * NaN, which Atomics.wait treats as waiting forever.
 * @param {string} name @param {number} fallback
 */
function seconds(name, fallback) {
  const raw = process.env[name]?.trim();
  const value = Number(raw);
  return raw && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function waitForIndexes(environment) {
  if (!/^\s+entities:/m.test(readFileSync(`${root}/manifest.yml`, 'utf8'))) return;
  const limit = seconds('FORGE_INDEX_WAIT_SECONDS', 1800) * 1000;
  const interval = seconds('FORGE_INDEX_POLL_SECONDS', 30) * 1000;
  const started = Date.now();
  for (;;) {
    const listed = spawnSync(
      `${root}/node_modules/.bin/forge`,
      ['storage', 'entities', 'indexes', 'list', '-e', environment, '--json'],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, FORGE_EMAIL: email, FORGE_API_TOKEN: token },
      },
    );
    let indexes;
    try {
      indexes = JSON.parse(listed.stdout);
    } catch {
      return;
    }
    if (listed.status !== 0 || !Array.isArray(indexes)) return;
    // A failed index won't become ACTIVE by waiting; Forge's deploy then reports it.
    const building = indexes.filter(
      (index) => index.indexStatus !== 'ACTIVE' && !/FAIL|ERROR/i.test(index.indexStatus),
    );
    if (!building.length) return;
    const names = building.map((i) => `${i.entityName} ${i.indexName} (${i.indexStatus})`);
    if (Date.now() - started + interval > limit) {
      console.error(
        `Storage indexes are still building in ${environment} after ${Math.round((Date.now() - started) / 60_000)} min: ${names.join(', ')}. Deploy once they are ACTIVE (forge storage entities indexes list -e ${environment}).`,
      );
      process.exit(1);
    }
    console.log(`Waiting for storage indexes in ${environment}: ${names.join(', ')}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, interval);
  }
}

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
let commandIndex = 0;
while (['--verbose', '--no-color'].includes(args[commandIndex])) commandIndex++;
const command = args[commandIndex];

const owned = environments(args, command === 'environments').find((name) => name !== 'development');
if (owned && process.env.FORGE_ALLOW_PRODUCTION !== '1')
  throw Error(
    `Only the development environment runs by default; ${owned} needs a maintainer to set FORGE_ALLOW_PRODUCTION=1.`,
  );
if (
  command === 'register' &&
  !readFileSync(`${root}/manifest.yml`, 'utf8').includes(
    'ari:cloud:ecosystem::app/00000000-0000-0000-0000-000000000000',
  )
)
  throw Error('This app is already registered. Never register an existing app again.');

// ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN name the account, and no other variable is read.
// Locally the test framework's configuration may store the same values (an email, a keyring item).
let { ATLASSIAN_EMAIL: email, ATLASSIAN_API_TOKEN: token } = process.env;
if (!email || !token) {
  try {
    const { atlassianCredentials } =
      await import('@srcplugins/atlassian-forge-test-framework/core');
    ({ email, token } = atlassianCredentials());
  } catch {
    // No framework configuration: only the environment applies.
  }
}
const missing = [!email && 'ATLASSIAN_EMAIL', !token && 'ATLASSIAN_API_TOKEN'].filter(Boolean);
if (missing.length) {
  console.error(`Set ${missing.join(' and ')}.`);
  process.exit(1);
}
if (['build', 'deploy', 'lint', 'tunnel'].includes(command)) {
  const build = spawnSync('npm', ['run', 'build:ui', '--if-present'], {
    cwd: root,
    stdio: 'inherit',
  });
  if (build.status !== 0) process.exit(build.status ?? 1);
}
if (command === 'deploy') waitForIndexes(environments(args, false).at(-1) ?? 'development');
const result = spawnSync(`${root}/node_modules/.bin/forge`, args.length ? args : ['--help'], {
  cwd: root,
  stdio: 'inherit',
  // The Forge CLI reads these names; they are set here and never read.
  env: { ...process.env, FORGE_EMAIL: email, FORGE_API_TOKEN: token },
});
if (result.error) console.error(result.error.message);
process.exit(result.status ?? 1);
