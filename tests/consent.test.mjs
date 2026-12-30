// Shared srcplugins file, synchronized across repositories.
// Forge shows its "Allow access" prompt only when the needs-consent error leaves the function
// uncaught, so every catch around a host request must rethrow it (`needsConsent`,
// src/shared/resolver.mjs). This contract loads the deployed entry point, src/index.ts, with the
// real SDK over a Forge runtime double, and drives every resolver the plugin defines and every
// other function it exports: the first asUser request answers with Forge's needs-consent error,
// then the second, and so on until the function makes no further request. Each time the error
// must leave the function. Storage is an in-memory store; requests as the app answer 200.
//
// The inputs live in the plugin's own tests/consent-cases.mjs:
//   context    the resolver context Forge sends (optional, every resolver)
//   resolvers  { [functionKey]: input or [input, …] }, every key the plugin defines, where an
//              input is { payload?, context?, answers?, storage? }
//   functions  { [export]: input or [input, …] }, exported functions that request as the user,
//              where an input is { args, answers?, storage? }
//   exempt     { [functionKey or export]: 'why the contract does not apply' }: it makes no
//              asUser request, or it may not let the error leave (an Automation action has no
//              access prompt to show)
//   excluded   { [functionKey or export]: 'the known defect' }: a temporary exclusion;
//              the function keeps its inputs and runs as a todo, so the defect stays visible
// `answers` are the replies, in order, to the asUser requests before the failing one ({ status,
// body }); without them each gets 200 with an empty object, which stops most paths early, so
// give a function the answers that walk it to its later requests. `storage` seeds the store:
// [{ key, value, entityName? }]; a query returns every entry of its entity.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runtime } from './support/forge-entry.mjs';

const cases = await import('./consent-cases.mjs');
const resolvers = cases.resolvers ?? {};
const functions = cases.functions ?? {};
const exempt = cases.exempt ?? {};
const excluded = cases.excluded ?? {};

// An app with no backend (UI Kit reading through @forge/bridge only) has no src/index.ts and no
// function module: nothing it runs can see the needs-consent error, so there is nothing to drive.
const entryUrl = new URL('../src/index.ts', import.meta.url);
const backend = existsSync(entryUrl);
const manifest = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
test('an app has src/index.ts exactly when its manifest declares a function', () => {
  assert.equal(/^ {2}function:/m.test(manifest), backend);
});

// Which resolver keys each exported handler serves, read from the real @forge/resolver.
const served = new WeakMap();
const licensed = { environmentType: 'PRODUCTION', license: { active: true } };
let entry = {};
if (backend) {
  const Resolver = createRequire(import.meta.url)('@forge/resolver').default;
  const getDefinitions = Resolver.prototype.getDefinitions;
  Resolver.prototype.getDefinitions = function () {
    const handler = getDefinitions.call(this);
    served.set(handler, this);
    return handler;
  };
  runtime(licensed);
  entry = await import(entryUrl.href);
}

const targets = [];
for (const [name, value] of Object.entries(entry)) {
  if (typeof value !== 'function') continue;
  const resolver = served.get(value);
  if (!resolver) {
    targets.push({
      name,
      kind: 'export',
      input: functions[name],
      invoke: (input) => value(...input.args),
    });
    continue;
  }
  for (const key of Object.keys(resolver.functions))
    targets.push({
      name: key,
      kind: 'resolver',
      input: resolvers[key],
      invoke: (input) =>
        value(
          {
            call: { functionKey: key, payload: input.payload ?? {} },
            context: input.context ?? cases.context ?? {},
          },
          { principal: { accountId: 'consent-user' } },
        ),
    });
}

test('tests/consent-cases.mjs gives every resolver and exported function inputs or an exemption', () => {
  const named = targets.map((target) => target.name);
  for (const target of targets) {
    const inputs = Object.hasOwn(target.kind === 'resolver' ? resolvers : functions, target.name);
    assert.notEqual(
      inputs,
      Object.hasOwn(exempt, target.name),
      `${target.kind} ${target.name}: give it inputs (${target.kind === 'resolver' ? 'resolvers' : 'functions'}) or a reason in exempt, not both`,
    );
    if (Object.hasOwn(excluded, target.name))
      assert.ok(inputs, `${target.name}: an excluded function keeps its inputs`);
  }
  for (const list of [resolvers, functions, exempt, excluded])
    for (const name of Object.keys(list))
      assert.ok(
        named.includes(name),
        `${name} is neither a resolver nor an export of src/index.ts`,
      );
});

// Forge KVS as an in-memory store: enough for a function to get past its storage reads and
// writes. Transactions apply without their conditions.
function storage(store, path, init) {
  const body = init.body ? JSON.parse(init.body) : {};
  const id = (item) => `${item.entityName ?? ''}\0${item.key}`;
  const op = path.replace(/^\/api\/v1\/(?:entity\/|secret\/)?/, '');
  if (op === 'get')
    return store.has(id(body))
      ? { body: { key: body.key, value: store.get(id(body)) } }
      : { status: 404, body: { code: 'KEY_NOT_FOUND', message: 'Not found' } };
  if (op === 'set') store.set(id(body), body.value);
  if (op === 'delete') store.delete(id(body));
  // Every stored entry of the entity (or every plain key), whatever the query's conditions.
  if (op === 'query')
    return {
      body: {
        data: [...store]
          .filter(([key]) => key.startsWith(`${body.entityName ?? ''}\0`))
          .map(([key, value]) => ({ key: key.split('\0')[1], value })),
      },
    };
  const items = Array.isArray(body) ? body : [];
  if (op === 'batch/set') for (const item of items) store.set(id(item), item.value);
  if (op === 'batch/delete') for (const item of items) store.delete(id(item));
  if (op === 'transaction') {
    for (const item of body.set ?? []) store.set(id(item), item.value);
    for (const item of body.delete ?? []) store.delete(id(item));
  }
  if (op === 'batch/get')
    return {
      body: {
        successfulKeys: items
          .filter((item) => store.has(id(item)))
          .map((item) => ({
            key: item.key,
            entityName: item.entityName,
            value: store.get(id(item)),
          })),
        failedKeys: [],
      },
    };
  if (op.startsWith('batch/'))
    return {
      body: {
        successfulKeys: items.map((item) => ({ key: item.key, entityName: item.entityName })),
        failedKeys: [],
      },
    };
  return { status: 200 };
}

const consent = { status: 401, proxyError: 'NEEDS_AUTHENTICATION_ERR' };

for (const target of targets) {
  if (Object.hasOwn(exempt, target.name)) continue;
  const todo = excluded[target.name];
  test(
    `${target.kind} ${target.name} lets the needs-consent error from each asUser request leave uncaught`,
    { todo },
    async (t) => {
      for (const input of [target.input ?? {}].flat()) await drive(t, target, input);
    },
  );
}

async function drive(t, target, input) {
  const answers = input.answers ?? [];
  for (let failing = 0; ; failing++) {
    let asked = 0;
    const store = new Map(
      (input.storage ?? []).map((item) => [`${item.entityName ?? ''}\0${item.key}`, item.value]),
    );
    const requests = runtime(licensed, (request, init) => {
      if (request.provider === 'user') {
        const index = asked++;
        return index === failing ? consent : (answers[index] ?? { status: 200, body: {} });
      }
      if (request.remote === 'kvs') return storage(store, request.path, init);
      return { status: 200, body: {} };
    });
    let outcome;
    try {
      outcome = { value: await target.invoke({ args: [], ...input }) };
    } catch (error) {
      outcome = { error };
    }
    if (asked <= failing) {
      assert.ok(
        failing > 0,
        `${target.name} made no asUser request: give it inputs that reach one, or exempt it`,
      );
      t.diagnostic(`${failing} asUser request(s) reached`);
      break;
    }
    const request = requests.filter((r) => r.provider === 'user')[failing];
    assert.equal(
      outcome.error?.name,
      'NEEDS_AUTHENTICATION_ERR',
      `${target.name} caught the needs-consent error from asUser request ${failing + 1} (${request.method ?? 'GET'} ${request.path.split('?')[0]})`,
    );
  }
}
