// Shared srcplugins file, synchronized across repositories.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative as relativePath, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseDocument } from 'yaml';

// Self-contained so standalone plugin repositories can run it in their own CI (synchronized
// to config/check-plugin.mjs).

// Usage and Rovo control may live on the plugin's website page instead.
export const requiredSections = ['Permissions', 'Data', 'Support', 'License'];

/**
 * Manifest defaults every Forge app must keep unless an explicit review says otherwise.
 * @param {string} source manifest.yml text
 * @param {string} nodeMajor the Node major pinned in .nvmrc
 */
export function manifestFindings(source, nodeMajor) {
  const doc = parseDocument(source, { uniqueKeys: true });
  if (doc.errors.length) return ['Manifest must be valid YAML with unique keys.'];
  const manifest = doc.toJS();
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
    return ['Manifest must be an object.'];
  const failures = [];
  for (const key of ['remotes', 'connectModules'])
    if (key in manifest) failures.push(`Unexpected ${key}; explicit architecture review required.`);
  if (manifest.app?.connect) failures.push('Unexpected Connect configuration.');
  // Customer-managed egress alone is allowed (Forge standards): the manifest names no domain, and a
  // site administrator approves each one in Atlassian's consent dialog. Any static domain list
  // still needs explicit review.
  const external = manifest.permissions?.external;
  const customerManaged =
    JSON.stringify(external) === JSON.stringify({ configurable: { enabled: true } });
  if (external && !customerManaged)
    failures.push('External egress is outside the default profile.');
  if (manifest.providers?.auth) failures.push('External authentication needs explicit review.');
  if (manifest.app?.runtime?.name !== `nodejs${nodeMajor}.x`)
    failures.push(`Runtime must be nodejs${nodeMajor}.x to match .nvmrc.`);
  // A paid app lets Forge skip background work for unlicensed sites, except the personal data
  // report and retention cleanup, which run with or without a license (Forge standards).
  const housekeeping = (type, key) =>
    type === 'scheduledTrigger' && /-(privacy|cleanup)$/.test(String(key));
  // User-based billing can't be undone after a production deploy, and it and editions need checks
  // the shared license helper doesn't make (Forge standards).
  if (manifest.app?.access?.userAccess)
    failures.push('app.access.userAccess (user-based billing) needs an owner decision first.');
  if (manifest.app?.licensing?.modes)
    failures.push('app.licensing.modes (user-access) needs an owner decision first.');
  if (manifest.app?.licensing?.editionsEnabled)
    failures.push('app.licensing.editionsEnabled (editions) needs an owner decision first.');
  if (manifest.app?.licensing?.enabled === true)
    for (const type of ['trigger', 'scheduledTrigger'])
      for (const module of manifest.modules?.[type] ?? [])
        if (module?.filter?.appIsLicensed !== true && !housekeeping(type, module?.key))
          failures.push(
            `${type} ${module?.key} must set filter.appIsLicensed: true in a paid app.`,
          );
  return failures;
}

/**
 * Exact versions, the verified local Forge CLI archive, or a GitHub release tag or full commit
 * hash. During development a GitHub dependency may follow a branch (CI tests its latest commit);
 * a release must pin one of the immutable forms.
 */
export function dependencyPinFindings(pkg, { release = false } = {}) {
  const github = release
    ? /^github:[\w.-]+\/[\w.-]+#(?:v\d+\.\d+\.\d+|[0-9a-f]{40})$/
    : /^github:[\w.-]+\/[\w.-]+#[\w./-]+$/;
  const failures = [];
  for (const group of ['dependencies', 'devDependencies'])
    for (const [name, version] of Object.entries(pkg[group] ?? {}))
      if (
        !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) &&
        !/^file:\.local\/toolchain\/[\w.-]+\.tgz$/.test(version) &&
        !github.test(version)
      )
        failures.push(
          `package.json: ${name} must use an exact version${release ? ', release tag or full commit hash for a release' : ''}.`,
        );
  return failures;
}

/** The package description is public (npm, GitHub); the title already names the host product. */
export function descriptionFindings(pkg) {
  const doubled = /\bfor (Jira|Confluence)\b.*\bfor \1\b/.exec(pkg.description ?? '');
  return doubled ? [`package.json: description names "for ${doubled[1]}" twice`] : [];
}

// Supports the block-list scope convention only; other forms fail closed. A manifest with no
// permissions block holds no scopes (Forge lint refuses an empty `scopes:`).
export function manifestScopes(text) {
  if (!/^permissions:/m.test(text)) return [];
  const permissions = text.match(/^permissions:\s*\n((?:[ \t]+[^\n]*\n|\n)*)/m)?.[1];
  const scopes = permissions?.match(/^ {2}scopes:\s*\n((?: {4}[^\n]*\n|\n)*)/m)?.[1];
  if (!scopes) throw Error('Use the documented permissions.scopes block-list convention.');
  return scopes
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const match = line.match(/^- ([a-zA-Z0-9:.-]+)(?:\s+#.*)?$/);
      if (!match) throw Error('Unsupported manifest scope syntax; extend the checker explicitly.');
      return match[1];
    })
    .sort();
}

const prose = (text) => text.replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, '');
const anchor = (heading) =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\-\s]/gu, '')
    .replace(/\s/g, '-');

/** README structure, local links and an exact scope table. It cannot check factual accuracy. */
export function readmeFindings(appDir, { sections = requiredSections } = {}) {
  const path = join(appDir, 'README.md');
  if (!existsSync(path)) return ['README.md: missing'];
  const errors = [];
  const text = prose(readFileSync(path, 'utf8'));
  if (!text.trim().startsWith('# ')) errors.push('README.md: missing title');
  if (/\b(?:TODO|TBD|FIXME)\b|__[A-Z_]+__/.test(text))
    errors.push('README.md: unresolved placeholder; state the actual limitation instead');
  // Registration replaces the starter's all-zero app ID; after it, "unregistered" is false.
  const manifest = join(appDir, 'manifest.yml');
  const appId = existsSync(manifest)
    ? /^\s+id:\s*ari:cloud:ecosystem::app\/([\w-]+)/m.exec(readFileSync(manifest, 'utf8'))?.[1]
    : undefined;
  if (appId && /[^0-]/.test(appId) && /\bunregistered\b/i.test(text))
    errors.push('README.md: says "unregistered", but manifest.yml has a registered app ID');
  for (const heading of sections) {
    const marker = `## ${heading}\n`;
    const start = text.indexOf(marker);
    const body = start < 0 ? '' : text.slice(start + marker.length).split(/^## /m)[0];
    if (body.trim().length < 20) errors.push(`README.md: missing or empty ${heading}`);
  }
  for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const target = match[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    const [relative, hash] = target.split('#');
    const dest = relative ? resolve(dirname(path), relative) : path;
    if (!existsSync(dest)) errors.push(`README.md: broken local link ${target}`);
    else if (hash && dest.endsWith('.md')) {
      const anchors = [...readFileSync(dest, 'utf8').matchAll(/^#{1,6} (.+)$/gm)].map((m) =>
        anchor(m[1]),
      );
      if (!anchors.includes(hash)) errors.push(`README.md: missing local heading ${target}`);
    }
  }
  try {
    const expected = manifestScopes(readFileSync(join(appDir, 'manifest.yml'), 'utf8'));
    const documented = [...text.matchAll(/^\|\s+`([a-zA-Z0-9:.-]+)`\s+\|\s+(.+?)\s+\|$/gm)].filter(
      (m) => m[1].includes(':'),
    );
    if (JSON.stringify(documented.map((m) => m[1]).sort()) !== JSON.stringify(expected))
      errors.push('README.md: scope table must match manifest scopes exactly');
    for (const row of documented)
      if (row[2].trim().length < 20) errors.push(`README.md: explain why ${row[1]} is required`);
    // A plugin that can write must say what it changes in the host, not only which scopes it holds.
    const changes = /^## Changes to [A-Z]\w*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text);
    if (
      expected.some((scope) => /^(?:write|manage|delete):/.test(scope)) &&
      !(changes?.[1].trim().length >= 20)
    )
      errors.push(
        'README.md: missing or empty "## Changes to <host>": a plugin with write or manage scopes lists what it changes, when and what removal undoes',
      );
  } catch (error) {
    errors.push(`manifest.yml: ${error.message}`);
  }
  return errors;
}

// Public prose uses Jira Cloud's current terms: work item, work type and space. Code spans name
// identifiers, link targets are URLs, and bold or double-quoted text quotes a host label exactly
// (even one that still uses an old word), so none of those count. "An issue on GitHub" is
// GitHub's term, used where a README says how to report a problem.
const oldHostTerm = /\b(issues?|projects?|tickets?)\b/i;
// Comments are split out rather than replaced: the result is only searched for words, never
// rendered, and a replace that strips markup reads to code scanning as an HTML sanitizer.
const visibleWords = (text) =>
  text
    .replace(/\bissues? on \[?(?:\*\*)?GitHub\b/g, '')
    .split(/<!--[\s\S]*?-->/)
    .join('')
    .replace(/`[^`\n]*`/g, '')
    .replace(/\]\([^)]*\)/g, ']')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\*\*[^*\n]*\*\*|"[^"\n]*"|“[^”\n]*”/g, '');
const visibleKeys = new Set([
  'title',
  'name',
  'description',
  'prompt',
  'label',
  'conversationStarters',
]);
/** User-visible manifest strings as [path, text] pairs. */
const manifestText = (node, path = 'modules', visible = false) =>
  typeof node === 'string'
    ? visible
      ? [[path, node]]
      : []
    : Array.isArray(node)
      ? node.flatMap((item, i) => manifestText(item, `${path}.${item?.key ?? i}`, visible))
      : node && typeof node === 'object'
        ? Object.entries(node).flatMap(([key, value]) =>
            manifestText(value, `${path}.${key}`, visibleKeys.has(key)),
          )
        : [];
export function hostTermFindings(appDir) {
  const modules = parseDocument(readFileSync(join(appDir, 'manifest.yml'), 'utf8')).toJS()?.modules;
  // A Confluence app has no work items: the same words are wrong there for another reason.
  const confluence = Object.keys(modules ?? {}).some((key) => key.startsWith('confluence:'));
  const kind = confluence ? 'not a Confluence term' : 'an old Jira term';
  const findings = [];
  const readme = join(appDir, 'README.md');
  if (existsSync(readme))
    prose(readFileSync(readme, 'utf8'))
      .split('\n')
      .forEach((line, i) => {
        const term = oldHostTerm.exec(visibleWords(line))?.[1];
        if (term) findings.push(`README.md:${i + 1}: "${term}" is ${kind}`);
      });
  for (const [path, text] of manifestText(modules ?? {})) {
    const term = oldHostTerm.exec(visibleWords(text))?.[1];
    if (term) findings.push(`manifest.yml ${path}: "${term}" is ${kind}`);
  }
  const advice = confluence ? 'use space, page or content' : 'use work item, work type or space';
  return findings.map(
    (finding) => `${finding}; ${advice} (quote a host label in bold or double quotes)`,
  );
}

// Before 1.0.0 the only installs are on owned sites, so compatibility code protects nobody:
// rename and remove outright, and reinstall owned sites. Shared files serve released plugins too,
// so they are checked where they are maintained.
const compatWording =
  /\b(legacy|deprecated|backwards?|compat(?:ible|ibility)?|migrat\w*|(?:older|installed|previous) (?:versions?|builds?|installs?)|predates|permanent (?:key|id))\b/i;
export function compatFindings(appDir) {
  const version = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')).version ?? '0';
  if (Number(version.split('.')[0]) >= 1 || !existsSync(join(appDir, 'src'))) return [];
  const findings = [];
  const visit = (directory) => {
    for (const entry of readdirSync(join(appDir, directory), { withFileTypes: true })) {
      const file = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        if (file !== 'src/shared') visit(file);
      } else if (/\.[cm]?[jt]sx?$/.test(entry.name))
        readFileSync(join(appDir, file), 'utf8')
          .split('\n')
          .forEach((line, i) => {
            const word = compatWording.exec(line)?.[1];
            if (word)
              findings.push(
                `${file}:${i + 1}: "${word}" suggests compatibility code, which a plugin before 1.0.0 doesn't need; remove it or reword the comment`,
              );
          });
    }
  };
  visit('src');
  return findings;
}

// Custom UI must follow the host theme: colours come from ADS tokens (raw values only as token
// fallbacks), a light color-scheme is never forced, and every bundle entry enables theming.
const token = /var\(\s*--ds-[\w-]+\s*(?:,(?:[^()]|\([^()]*\))*)?\)/g;
const rawColour = /#[0-9a-f]{3,8}\b|\b(?:rgb|hsl)a?\(/i;
export function cssFindings(css) {
  const findings = [];
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  if (rawColour.test(withoutComments.replace(token, 'token')))
    findings.push('raw colour outside an ADS token fallback');
  const schemes = [...withoutComments.matchAll(/color-scheme\s*:\s*([^;}]+)/g)].map((m) => m[1]);
  if (schemes.some((s) => /\blight\b/.test(s)) && !schemes.some((s) => /\bdark\b/.test(s)))
    findings.push('light color-scheme without a dark scheme');
  return findings;
}

export function themeFindings(appDir) {
  const manifest = parseDocument(readFileSync(join(appDir, 'manifest.yml'), 'utf8')).toJS();
  // UI Kit resources name a source file; Custom UI resources name a built directory.
  if (!(manifest?.resources ?? []).some((resource) => !/\.[jt]sx?$/.test(resource.path))) return [];
  const findings = [];
  for (const dir of ['ui', 'src'].map((name) => join(appDir, name)).filter(existsSync))
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.css')))
      for (const finding of cssFindings(readFileSync(join(dir, file), 'utf8')))
        findings.push(`${file}: ${finding}`);
  const build = join(appDir, 'build-ui.mjs');
  const entries = existsSync(build)
    ? [
        ...readFileSync(build, 'utf8').matchAll(
          /\$\{directory\}((?:ui|src)\/[\w.-]+\.(?:js|tsx?))`/g,
        ),
      ]
    : [];
  if (!entries.length) findings.push('build-ui.mjs: no discoverable Custom UI entry');
  for (const [, entry] of entries)
    if (!/view\.theme\.enable\(/.test(readFileSync(join(appDir, entry), 'utf8')))
      findings.push(`${entry}: call view.theme.enable() so the UI follows the host theme`);
  return findings;
}

// Hosts that may appear as literals in a built Custom UI bundle without being an egress path.
// The manifest guard already rejects declared egress, so Forge's CSP blocks any real request to
// these; the list exists so a dependency upgrade or new code that adds a host fails review.
export const inertBundleHosts = new Set([
  // XML namespaces, documentation and error-decoder links: never fetched.
  'www.w3.org',
  'reactjs.org',
  'fb.me',
  'github.com',
  'developer.atlassian.com',
  'go.atlassian.com',
  'compiledcssinjs.com',
  'iframe-resizer.com',
  'docs.statsig.com',
  // Atlaskit's feature-gate client (Statsig), pulled in by @atlaskit components. Undeclared, so
  // CSP blocks it; hosted acceptance checks the network and CSP for it.
  'xp.atlassian.com',
  'api.atlassian.com',
  'api.dev.atlassian.com',
  'api.stg.atlassian.com',
  'api.atlassian-us-gov-mod.com',
  'api.stg.atlassian-us-gov-mod.com',
  'atlassian-statsig-proxy-archetype.atl',
  'statsigapi.net',
  'api.statsigcdn.com',
  'featureassets.org',
  'prodregistryv2.org',
  'cloudflare-dns.com',
  // BPMN 2.0 XML namespaces (MODEL, DI, DC) written into diagrams; never fetched.
  'www.omg.org',
  // bpmn-js's watermark link, opened only when a user clicks it; its licence forbids changing it.
  'bpmn.io',
  // pdfkit's XMP metadata namespaces (xmp, dc, pdfaid) written into each PDF.
  'ns.adobe.com',
  'purl.org',
  'www.aiim.org',
  // Office Open XML namespaces written into each .xlsx.
  'schemas.openxmlformats.org',
  'schemas.microsoft.com',
  // pdfkit's SASLprep error text links RFC 4013.
  'tools.ietf.org',
]);

/** Absolute URL hosts found in a built bundle that are not known to be inert. */
export function bundleHostFindingsIn(text, allowed = inertBundleHosts) {
  const hosts = new Set(
    [...text.matchAll(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/gi)].map((m) => m[1].toLowerCase()),
  );
  return [...hosts].filter((host) => !allowed.has(host)).sort();
}

// Scans built Custom UI resource directories (UI Kit bundles are built by Forge at deploy).
// A missing directory means the UI has not been built; `npm run check` builds it first.
export function bundleHostFindings(appDir) {
  const manifest = parseDocument(readFileSync(join(appDir, 'manifest.yml'), 'utf8')).toJS();
  const findings = [];
  const walk = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? walk(join(dir, entry.name))
        : /\.(?:m?js|html|css)$/.test(entry.name)
          ? [join(dir, entry.name)]
          : [],
    );
  for (const resource of manifest?.resources ?? []) {
    if (/\.[jt]sx?$/.test(resource.path)) continue;
    const dir = join(appDir, resource.path);
    if (!existsSync(dir)) continue;
    for (const file of walk(dir))
      for (const host of bundleHostFindingsIn(readFileSync(file, 'utf8')))
        findings.push(
          `${relativePath(appDir, file)}: unreviewed external host ${host} in the built bundle`,
        );
  }
  return findings;
}

// Every manifest function must point at an exported handler, and every export of a handler
// module must be declared: undeclared exports are unreachable code or a forgotten module.
export function handlerFindings(appDir) {
  const functions =
    parseDocument(readFileSync(join(appDir, 'manifest.yml'), 'utf8')).toJS()?.modules?.function ??
    [];
  const declared = new Set(functions.map((fn) => String(fn.handler)));
  const findings = [];
  for (const file of new Set([...declared].map((handler) => handler.split('.')[0]))) {
    const source = ['ts', 'mjs', 'js']
      .map((extension) => join(appDir, 'src', `${file}.${extension}`))
      .find(existsSync);
    if (!source) {
      findings.push(`manifest.yml: no src/${file} module for its handlers`);
      continue;
    }
    const text = readFileSync(source, 'utf8');
    const exported = new Set(
      [...text.matchAll(/^export\s+(?:async\s+)?(?:const|let|function)\s+([\w$]+)/gm)].map(
        (m) => m[1],
      ),
    );
    for (const [, names] of text.matchAll(/^export\s*\{([^}]*)\}/gm))
      for (const name of names.split(',').map((part) =>
        part
          .trim()
          .split(/\s+as\s+/)
          .pop(),
      ))
        if (name) exported.add(name);
    for (const handler of declared)
      if (handler.startsWith(`${file}.`) && !exported.has(handler.slice(file.length + 1)))
        findings.push(`manifest.yml: handler ${handler} is not exported by src/${file}`);
    for (const name of exported)
      if (!declared.has(`${file}.${name}`))
        findings.push(`src/${file}: export ${name} is not a manifest function handler`);
  }
  return findings;
}

// A paid app checks its license with the shared helper, and its tests drive its entry points
// through every license state, so an entry point that skips the check or refuses a licensed site
// fails. A copied check drifts, and one no test drives can refuse everyone unnoticed.
export function licenseFindings(appDir) {
  const manifest = parseDocument(readFileSync(join(appDir, 'manifest.yml'), 'utf8')).toJS();
  if (manifest?.app?.licensing?.enabled !== true) return [];
  const findings = [];
  if (!existsSync(join(appDir, 'src/shared/license.mjs')))
    findings.push(
      'src/shared/license.mjs is missing: a paid app checks its license with the shared helper (plugins adopt <slug> src/shared/license.mjs)',
    );
  const tests = existsSync(join(appDir, 'tests'))
    ? readdirSync(join(appDir, 'tests')).filter((name) => name.endsWith('.test.mjs'))
    : [];
  if (
    !tests.some((name) =>
      readFileSync(join(appDir, 'tests', name), 'utf8').includes('./support/license-states.mjs'),
    )
  )
    findings.push(
      'tests: no test drives the entry points through tests/support/license-states.mjs, which a paid app needs',
    );
  return [...findings, ...browserLicenseFindings(manifest)];
}

// A paid app with no backend checks its license in the browser, on the license Forge puts in its
// context, and a viewer can bypass that. It is allowed only where a bypass unlocks nothing the
// viewer couldn't already do with the product's own API as themselves: read scopes only, and no
// app storage, egress, remote or external auth (owner, 2026-12-12).
export function browserLicenseFindings(manifest) {
  const modules = manifest?.modules ?? {};
  if (Array.isArray(modules.function) && modules.function.length > 0) return [];
  const permissions = manifest?.permissions ?? {};
  const scopes = Array.isArray(permissions.scopes) ? permissions.scopes : [];
  const findings = [];
  const wider = scopes.filter((scope) => typeof scope !== 'string' || !scope.startsWith('read:'));
  if (wider.length > 0)
    findings.push(
      `manifest: a paid app without a backend checks its license in the browser, so it holds read scopes only, not ${wider.join(', ')}; add a function that checks the license (Forge standards)`,
    );
  const reach = [
    permissions.external && 'permissions.external',
    manifest?.remotes && 'remotes',
    manifest?.providers && 'providers',
  ].filter(Boolean);
  if (reach.length > 0)
    findings.push(
      `manifest: a paid app without a backend checks its license in the browser, so it reaches nothing beyond the product, not ${reach.join(', ')}; add a function that checks the license (Forge standards)`,
    );
  return findings;
}

export const nodeMajor = (directory) =>
  readFileSync(join(directory, '.nvmrc'), 'utf8').trim().split('.')[0];

// Plugin repositories are public. Tracked files carry no agent instructions, no Atlassian site
// host (example hosts are fine) and no Atlassian account ID; sites and accounts come from private
// configuration. File names are reported, never the values. Nor do they point readers at private
// documents: a Markdown file the repository doesn't have, or the private factory.
const agentFile =
  /(?:^|\/)(?:CLAUDE\.md|AGENTS\.md|\.claude\/|\.codex\/|\.cursor\/|\.cursorrules$|\.github\/copilot-instructions\.md$)/;
const siteHost = /\b([a-z0-9-]+)\.atlassian\.net\b/g;
const accountId = /\b[0-9]{6}:[0-9a-f-]{36}\b|\b5[0-9a-f]{23}\b/;
// Character classes keep this file, which is synchronized into plugins, from matching itself.
const privateReference = /\bdev-platfor[m]\b|\bdocs\/factor[y]\b|\bthe factor[y]'s\b/i;
// Private improvement IDs (F- and three digits) mean nothing to a public reader.
const privateTracker = /\bF-[0-9]{3}\b/;
const markdownName = /(?<![\w.-])([\w-]+\.md)(?![\w-]|\.\w)/g;
/**
 * @param {string} file
 * @param {string} text
 * @param {Set<string>} [names] basenames of the repository's tracked files; when given, a Markdown
 *   file name the repository doesn't have is reported
 */
export function publicRepositoryFindingsIn(file, text, names) {
  const findings = [];
  if (agentFile.test(file)) findings.push(`${file}: agent instructions must not be committed`);
  for (const [, name] of text.matchAll(siteHost))
    if (!/example|owned/.test(name)) {
      findings.push(`${file}: names an Atlassian site; use configuration instead`);
      break;
    }
  if (accountId.test(text))
    findings.push(`${file}: contains an Atlassian account ID; use configuration instead`);
  if (privateReference.test(text) || privateTracker.test(text))
    findings.push(`${file}: refers to the private factory; state what readers need instead`);
  // Lockfiles and generated notices name third-party files.
  if (names && !/(?:^|\/)(?:package-lock\.json|THIRD_PARTY_NOTICES\.md)$/.test(file))
    for (const [, name] of text.replace(/https?:\/\/\S+/g, '').matchAll(markdownName))
      if (!names.has(name)) {
        findings.push(`${file}: refers to ${name}, which this repository doesn't have`);
        break;
      }
  return findings;
}
export function publicRepositoryFindings(appDir) {
  const tracked = spawnSync('git', ['ls-files', '-z'], { cwd: appDir, encoding: 'utf8' });
  if (tracked.status !== 0) return [];
  const files = tracked.stdout.split('\0').filter((file) => file && existsSync(join(appDir, file)));
  const names = new Set(files.map((file) => file.split('/').pop()));
  return files.flatMap((file) =>
    publicRepositoryFindingsIn(file, readFileSync(join(appDir, file), 'utf8'), names),
  );
}

const semver = (text) => text.split('.').map(Number);
const newer = (a, b) => {
  const [x, y] = [semver(a), semver(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};
/**
 * A user-visible change since the last release needs its CHANGELOG entry: when src/, manifest.yml
 * or README.md differ from the newest vX.Y.Z tag, CHANGELOG.md must have a newer
 * "## X.Y.Z (unreleased)" section (or, in the release commit, the package's newer version).
 * `changed` is the list of those files that differ, or null when there's no tag to compare with
 * (a shallow CI checkout); the check is then skipped.
 */
export function changelogFindingsIn({ tag, changed, changelog, version }) {
  if (!tag || !changed?.length) return [];
  const last = tag.slice(1);
  const unreleased = [...changelog.matchAll(/^## (\d+\.\d+\.\d+) \(unreleased\)$/gm)];
  if (unreleased.some(([, next]) => newer(next, last))) return [];
  if (
    newer(version, last) &&
    new RegExp(`^## ${version.replaceAll('.', '\\.')}$`, 'm').test(changelog)
  )
    return [];
  return [
    `CHANGELOG.md: ${changed.slice(0, 3).join(', ')}${changed.length > 3 ? ' and more' : ''} changed since ${tag}; add a "## <next version> (unreleased)" section saying what users will notice`,
  ];
}
export function changelogFindings(appDir) {
  const git = (...args) => spawnSync('git', args, { cwd: appDir, encoding: 'utf8' });
  const tag = git('describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*.[0-9]*.[0-9]*');
  if (tag.status !== 0 || !existsSync(join(appDir, 'CHANGELOG.md'))) return [];
  const diff = git(
    'diff',
    '--name-only',
    tag.stdout.trim(),
    '--',
    'src',
    'manifest.yml',
    'README.md',
  );
  if (diff.status !== 0) return [];
  return changelogFindingsIn({
    tag: tag.stdout.trim(),
    changed: diff.stdout.split('\n').filter(Boolean),
    changelog: readFileSync(join(appDir, 'CHANGELOG.md'), 'utf8'),
    version: JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')).version,
  });
}

export function pluginFindings(appDir, { release = false } = {}) {
  return [
    ...manifestFindings(readFileSync(join(appDir, 'manifest.yml'), 'utf8'), nodeMajor(appDir)).map(
      (finding) => `manifest.yml: ${finding}`,
    ),
    ...dependencyPinFindings(JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')), {
      release,
    }),
    ...descriptionFindings(JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8'))),
    ...readmeFindings(appDir),
    ...hostTermFindings(appDir),
    ...compatFindings(appDir),
    ...themeFindings(appDir),
    ...handlerFindings(appDir),
    ...licenseFindings(appDir),
    ...bundleHostFindings(appDir),
    ...publicRepositoryFindings(appDir),
    ...changelogFindings(appDir),
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // --release (the Publish workflow) also refuses a GitHub dependency that follows a branch.
  const args = process.argv.slice(2);
  const release = args.includes('--release');
  const findings = pluginFindings(resolve(args.find((arg) => arg !== '--release') ?? '.'), {
    release,
  });
  for (const finding of findings) console.error(finding);
  if (findings.length) process.exitCode = 1;
  else
    console.log(
      `Manifest defaults, handlers and license check, ${release ? 'release' : 'dependency'} pins, README structure, host terms, pre-release compatibility, theme rules, bundle hosts, public-repository rules and the CHANGELOG passed.`,
    );
}
