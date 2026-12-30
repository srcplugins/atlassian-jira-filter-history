// Shared srcplugins file, synchronized across repositories.
// What a test needs to load the deployed entry point, src/index.ts, with the real
// @forge/resolver and @forge/api, so the manifest's handlers, the resolver dispatch, the license
// Forge reports and the asUser/asApp transport are tested as deployed:
// 1. Default-import interop. Forge bundles the function, and the bundler gives
//    `import Resolver from '@forge/resolver'` the package's `exports.default`; plain Node gives
//    the whole CommonJS exports object. The hook below applies the bundler's rule to the Forge
//    packages the entry point imports, and nothing else.
// 2. A fake Forge runtime: the two globals the SDK itself reads, `__forge_runtime__` (for
//    getAppContext) and `__forge_fetch__` (for product requests).
// Call runtime() before importing src/index.ts: getAppContext() outside a runtime throws, as in
// Forge.
import { createRequire, registerHooks } from 'node:module';

const load = createRequire(import.meta.url);
// Every named export the package has (route, getAppContext, privacy, …), plus the default.
const bundled = (name) =>
  `data:text/javascript,${encodeURIComponent(`
    import { createRequire } from 'node:module';
    const m = createRequire(${JSON.stringify(import.meta.url)})(${JSON.stringify(name)});
    export default m && m.__esModule ? m.default : m;
    ${Object.keys(load(name))
      .filter((key) => /^[A-Za-z_$][\w$]*$/.test(key) && key !== 'default')
      .map((key) => `export const ${key} = m[${JSON.stringify(key)}];`)
      .join('\n')}
  `)}`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^@forge\/(resolver|api)$/.test(specifier) && context.parentURL?.endsWith('/src/index.ts'))
      return { url: bundled(specifier), shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

/**
 * Installs a fake Forge runtime: the app context Forge would report, and answers for product
 * requests in order ({ status, body, proxyError }). Returns the requests made, with the actor
 * Forge would use for each (`provider` is 'user' for asUser and 'app' for asApp; storage is
 * provider 'app', remote 'kvs') and the path exactly as sent. A request with no answer left fails
 * the call. In place of the list, one function may answer every request:
 * `(request, init) => answer`, where `init` is what the SDK passed to fetch.
 */
export function runtime(app, ...responses) {
  const requests = [];
  globalThis.__forge_runtime__ = {
    appContext: {
      appId: '00000000-0000-4000-8000-000000000001',
      environmentId: '00000000-0000-4000-8000-000000000002',
      installationId: '00000000-0000-4000-8000-000000000003',
      ...app,
    },
    lambdaContext: { getRemainingTimeInMillis: () => 20_000 },
    proxy: {},
    tracing: {},
    metrics: { counter: () => ({ incr() {} }), timing: () => ({ measure: () => ({ stop() {} }) }) },
  };
  const answer = typeof responses[0] === 'function' ? responses[0] : undefined;
  globalThis.__forge_fetch__ = async (target, path, init) => {
    const request = { provider: target.provider, remote: target.remote, path, method: init.method };
    requests.push(request);
    const next = answer ? answer(request, init) : responses.shift();
    if (!next) throw Error(`Unexpected product request: ${path}`);
    const text = next.body === undefined ? '' : JSON.stringify(next.body);
    return {
      ok: (next.status ?? 200) < 300,
      status: next.status ?? 200,
      statusText: '',
      headers: { get: (name) => (name === 'forge-proxy-error' ? (next.proxyError ?? null) : null) },
      json: async () => structuredClone(next.body),
      text: async () => text,
    };
  };
  return requests;
}
