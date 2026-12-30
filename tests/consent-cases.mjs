// Inputs for the shared needs-consent contract (tests/consent.test.mjs): what reaches each host
// request. Filter 10001, the viewer's own, has two recorded versions, in Jira or deleted with its
// history kept. A view checks the administrator permission, then searches for the filter; a
// restore writes it back; a recreate looks for the owner's filters before creating one. The event
// trigger and the scheduled jobs touch app storage only.
import './support/typescript-loader.mjs';
import { memoryKvs } from './support/kvs.mjs';
const { createService } = await import('../src/service.ts');
const { createStore } = await import('../src/integration.ts');

const viewer = 'consent-user';
const filter = {
  id: '10001',
  name: 'Bugs',
  description: '',
  jql: 'type = Bug',
  owner: { accountId: viewer },
  isWritable: true,
};
const event = (at, changes = {}, eventType = 'avi:jira:updated:filter') => ({
  eventType,
  atlassianId: viewer,
  timestamp: at,
  filter: { ...filter, owner: viewer, ...changes },
});

/** Storage after the app recorded two versions of the filter, and its delete when `deleted`. */
async function recorded({ deleted = false, trash = {} } = {}) {
  const storage = memoryKvs();
  const service = createService({ jira: {}, store: createStore(storage) });
  await service.record(event(1000, { jql: 'old' }));
  await service.record(event(2000));
  if (deleted) await service.record(event(3000, {}, 'avi:jira:deleted:filter'));
  const kept = storage.data.get('deleted:10001')?.trash;
  if (kept) storage.data.set(kept, { ...storage.data.get(kept), ...trash });
  return [...storage.data].map(([key, value]) => ({ key, value }));
}

const ok = (body) => ({ status: 200, body });
const admin = ok({ permissions: { ADMINISTER: { havePermission: true } } });
const found = (...values) => ok({ isLast: true, values });

const active = await recorded();
const gone = await recorded({ deleted: true });
// A recreate that stopped after claiming, long ago: it is taken over.
const claimed = await recorded({
  deleted: true,
  trash: { recreating: { token: 'stalled', at: 2000, since: 0, above: '0' } },
});
// A recreate that made filter 30003 but hasn't moved the history there yet.
const moving = await recorded({ deleted: true, trash: { recreatedAs: '30003' } });

export const context = { accountId: viewer };
export const resolvers = {
  overview: {
    storage: active,
    answers: [admin, found({ id: '10001', name: 'Bugs', owner: { accountId: viewer } })],
  },
  history: [
    { payload: { filterId: '10001' }, storage: active, answers: [admin, found(filter)] },
    // Deleted, with its history kept for its owner.
    { payload: { filterId: '10001' }, storage: gone, answers: [admin, found()] },
    // Deleted and recreated as 30003: the move finishes, and the new filter is read the same way.
    {
      payload: { filterId: '10001' },
      storage: moving,
      answers: [admin, found(), admin, found({ ...filter, id: '30003' })],
    },
  ],
  version: {
    payload: { filterId: '10001', at: 2000 },
    storage: active,
    answers: [admin, found(filter)],
  },
  restore: {
    payload: {
      filterId: '10001',
      at: 1000,
      expected: { name: 'Bugs', description: '', jql: 'type = Bug' },
    },
    storage: active,
    answers: [found(filter)],
  },
  recreate: [
    { payload: { filterId: '10001', at: 2000 }, storage: gone, answers: [found()] },
    // Jira refuses the create, so the stalled recreate's filter is looked for once more.
    {
      payload: { filterId: '10001', at: 2000 },
      storage: claimed,
      answers: [
        found(),
        found(),
        { status: 400, body: { errorMessages: ['A filter with this name already exists.'] } },
      ],
    },
    // Already recreated and moved: the owner is sent to the new filter.
    {
      payload: { filterId: '10001', at: 2000 },
      storage: [{ key: 'deleted:10001', value: { at: 3000, recreatedAs: '30003' } }],
    },
  ],
  deleteHistory: [
    {
      payload: { filterId: '10001', deleted: false },
      storage: active,
      answers: [admin, found(filter)],
    },
    { payload: { filterId: '10001', deleted: true }, storage: gone },
  ],
};
export const functions = {
  rovoChanges: {
    args: [{ filterId: '10001' }, { principal: { accountId: viewer } }],
    storage: active,
    answers: [admin, found(filter)],
  },
};
export const exempt = {
  filterEvent: 'records filter events from what the event says, into app storage only',
  cleanup: 'removes expired deleted filters from app storage only',
  privacyReport: 'reports stored account IDs to Atlassian with privacy.reportPersonalData',
};
