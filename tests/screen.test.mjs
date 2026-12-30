import test from 'node:test';
import assert from 'node:assert/strict';
import { event, filterNow, hold, render, settle } from './screen-harness.mjs';

/** Bugs with two versions: JQL "old" at 1000, then "type = Bug" at 2000. */
const twoVersions = async ({ service, jira }) => {
  jira.visible = { 10001: filterNow() };
  await service.record(event(1000, { jql: 'old' }));
  await service.record(event(2000));
};
/** The same filter, then deleted by its owner. */
const deletedFilter = async ({ service, jira }) => {
  await twoVersions({ service, jira });
  await service.record({
    ...event(3000),
    eventType: 'avi:jira:deleted:filter',
    atlassianId: 'owner',
  });
  jira.visible = {};
};
const disabled = (nodes) => nodes.map((node) => Boolean(node.props.isDisabled));

test('a restore confirmed twice before the screen redraws is sent once; the screen waits for it', async () => {
  const page = await render({ seed: twoVersions });
  await page.click('Bugs');
  await page.click('View', 1);
  await page.click('Restore version');
  const held = hold();
  page.screen.holds.restore = held;
  const confirm = await page.button('Restore version');
  confirm.props.onClick();
  confirm.props.onClick();
  await settle();
  assert.equal(page.calls('restore').length, 1);
  // While it runs, nothing else on the screen can start: its answer stays where it was asked.
  assert.deepEqual(disabled(page.buttons('View')), [true, true]);
  assert.deepEqual(disabled(page.buttons('← All filters')), [true]);
  assert.deepEqual(disabled(page.buttons('Cancel')), [true]);
  held.release();
  await settle(60);
  assert.equal(page.jira.updates.length, 1);
  assert.ok(page.shows('The filter now matches the selected version.'));
  assert.deepEqual(disabled(page.buttons('View')), [false, false]);
});

test('a recreate confirmed twice is sent once, Back waits for it, and focus moves to the new filter', async () => {
  const page = await render({ seed: deletedFilter });
  await page.click('Bugs');
  await page.click('Recreate filter');
  const held = hold();
  page.screen.holds.recreate = held;
  const confirm = await page.button('Recreate filter');
  confirm.props.onClick();
  confirm.props.onClick();
  await settle();
  assert.equal(page.calls('recreate').length, 1);
  assert.deepEqual(disabled(page.buttons('← All filters')), [true]);
  held.release();
  await settle(60);
  assert.equal(page.jira.created.length, 1);
  const open = await page.button('Open in Jira’s search'.replace('’', "'"));
  assert.equal(open.props.autoFocus, true);
  assert.ok(page.shows('is a new private filter in Jira'));
});

test('Delete history sends what was confirmed; a filter deleted meanwhile is refused and kept', async () => {
  const page = await render({ viewer: 'admin', admin: true, seed: twoVersions });
  await page.click('Bugs');
  await page.click('Delete history');
  // Jira deletes the filter after the administrator read "The filter in Jira isn't changed".
  await page.service.record({
    ...event(3000),
    eventType: 'avi:jira:deleted:filter',
    atlassianId: 'owner',
  });
  page.jira.visible = {};
  await page.click('Delete history');
  await settle(40);
  assert.deepEqual(
    page.calls('deleteHistory').map(({ payload }) => payload),
    [{ filterId: '10001', deleted: false }],
  );
  assert.ok(page.shows('was deleted in Jira since you opened it'));
  assert.equal((await page.service.history('10001', 'owner')).versions.length, 2);
});

test("deleting a filter's history moves focus to Back, and a deleted filter's goes back to the list saying so", async () => {
  const visible = await render({ viewer: 'admin', admin: true, seed: twoVersions });
  await visible.click('Bugs');
  await visible.click('Delete history');
  await visible.click('Delete history');
  await settle(40);
  assert.ok(visible.shows('History deleted.'));
  assert.equal((await visible.button('← All filters')).props.autoFocus, true);

  const deleted = await render({ viewer: 'admin', admin: true, seed: deletedFilter });
  await deleted.click('Bugs');
  await deleted.click('Delete history');
  await deleted.click('Delete history');
  await settle(40);
  assert.deepEqual(deleted.calls('deleteHistory').at(-1).payload, {
    filterId: '10001',
    deleted: true,
  });
  assert.ok(deleted.shows('History for “Bugs” deleted.'));
  const [search] = deleted.nodes((node) => node.type === 'Textfield');
  assert.equal(search.props.autoFocus, true);
});

test("Cancel in the deleted filters list gives focus back to that row's Delete history", async () => {
  const page = await render({ viewer: 'admin', admin: true, seed: deletedFilter });
  const row = await page.button('Delete history');
  assert.notEqual(row.props.autoFocus, true);
  await page.click('Delete history');
  await page.click('Cancel');
  assert.equal((await page.button('Delete history')).props.autoFocus, true);
});

/**
 * The search field as Jira's page shows it, as measured there: a field given a `value` is put back
 * to the last one the page received after each key, until the render that key caused arrives. Here
 * that render always arrives one key late, as on a slow machine. A field without a `value` keeps
 * what was typed; a new field (another key) starts with its `defaultValue`. `shown` is null while
 * the overview, and its field, are away. A real browser proves the same in the hosted journey FH-09.
 */
function hostField(page) {
  const rendered = () => {
    const [field] = page.nodes((node) => node.type === 'Textfield');
    return field ? { key: field.key, props: { ...field.props } } : { key: null, props: null };
  };
  const initial = ({ props }) => props && (props.value ?? props.defaultValue ?? '');
  const onItsWay = [];
  let received = rendered();
  let shown = initial(received);
  page.screen.onDraw = () => onItsWay.push(rendered());
  const show = () => {
    if (received.props && 'value' in received.props) shown = received.props.value;
  };
  const arrive = (count) => {
    for (const next of onItsWay.splice(0, count)) {
      if (next.key !== received.key) shown = initial(next);
      received = next;
      show();
    }
  };
  /** One key, sent to the field the page shows, which may be one the app has just replaced. */
  const press = async (key) => {
    const before = onItsWay.length;
    shown = key === 'Backspace' ? shown.slice(0, -1) : shown + key;
    received.props.onChange({ target: { value: shown } });
    show();
    await new Promise((resolve) => setImmediate(resolve));
    arrive(before);
  };
  const catchUp = async () => {
    await settle(40);
    arrive(onItsWay.length);
  };
  return {
    shown: () => shown,
    press,
    catchUp,
    /** Presses each key before the page has drawn the one before, then lets the page catch up. */
    async type(keys) {
      for (const key of keys) await press(key);
      await catchUp();
    },
  };
}
/** The names listed in the table whose label starts with `label`. */
const listed = (page, label) => {
  const [table] = page.nodes(
    (node) => node.type === 'DynamicTable' && node.props.label.startsWith(label),
  );
  return page
    .nodes((node) => node.type === 'Button', table)
    .map((node) => node.children[0].props.text)
    .filter((text) => text !== 'Delete history');
};

test('a name typed faster than the page renders is kept whole and lists its filters', async () => {
  const names = { 10001: 'Open bugs', 10002: 'Open tasks', 10003: 'Release notes' };
  const page = await render({
    seed: async ({ service, jira }) => {
      let at = 1000;
      for (const [id, name] of Object.entries(names)) {
        jira.visible[id] = filterNow({ id, name });
        await service.record(event(at++, { id, name }));
      }
    },
  });
  const field = hostField(page);
  assert.equal(field.shown(), '');
  await field.type('open');
  assert.equal(field.shown(), 'open');
  assert.deepEqual(listed(page, 'Filters with'), ['Open tasks', 'Open bugs']);
  await field.type(' bugs');
  assert.equal(field.shown(), 'open bugs');
  assert.deepEqual(listed(page, 'Filters with'), ['Open bugs']);
  // Back from a filter's history is a fresh list: the field is empty and every filter is listed.
  await page.click('Open bugs');
  await field.catchUp();
  assert.equal(field.shown(), null);
  await page.click('← All filters');
  await field.catchUp();
  assert.equal(field.shown(), '');
  assert.equal(listed(page, 'Filters with').length, 3);
  await field.type('release');
  assert.equal(field.shown(), 'release');
  assert.deepEqual(listed(page, 'Filters with'), ['Release notes']);
  await field.type(Array(7).fill('Backspace'));
  assert.equal(field.shown(), '');
  assert.equal(listed(page, 'Filters with').length, 3);
});

test("deleting a history from the list keeps the search's text, and a key in the replaced field isn't taken for it", async () => {
  const page = await render({
    viewer: 'admin',
    admin: true,
    seed: async ({ service }) => {
      for (const [id, name] of [
        ['10001', 'Old plans'],
        ['10002', 'Old bugs'],
        ['10003', 'Old tasks'],
      ]) {
        await service.record(event(1000, { id, name }));
        await service.record({
          ...event(3000 + Number(id), { id, name }),
          eventType: 'avi:jira:deleted:filter',
          atlassianId: 'owner',
        });
      }
    },
  });
  const field = hostField(page);
  await field.type('old');
  assert.deepEqual(listed(page, 'Deleted filters'), ['Old tasks', 'Old bugs', 'Old plans']);
  await page.click('Delete history');
  // The first "Delete history" is now the confirmation's.
  await page.click('Delete history');
  assert.equal(page.calls('deleteHistory').length, 1);
  // The page still shows the field the app has replaced to move the focus there.
  await field.press('x');
  await field.catchUp();
  assert.equal(field.shown(), 'old');
  const [search] = page.nodes((node) => node.type === 'Textfield');
  assert.equal(search.props.autoFocus, true);
  assert.deepEqual(listed(page, 'Deleted filters'), ['Old bugs', 'Old plans']);
  await field.type(' bugs');
  assert.equal(field.shown(), 'old bugs');
  assert.deepEqual(listed(page, 'Deleted filters'), ['Old bugs']);

  // From the filter's own screen, the list comes back with a new field, which searches too.
  await page.click('Old bugs');
  await page.click('Delete history');
  await page.click('Delete history');
  await field.catchUp();
  assert.ok(page.shows('History for “Old bugs” deleted.'));
  assert.equal(field.shown(), '');
  assert.equal(page.nodes((node) => node.type === 'Textfield')[0].props.autoFocus, true);
  assert.deepEqual(listed(page, 'Deleted filters'), ['Old plans']);
  await field.type('tasks');
  assert.equal(field.shown(), 'tasks');
  assert.deepEqual(listed(page, 'Deleted filters'), []);
});

test("a second restore before the first is listed waits for both, and only the viewer's own", async () => {
  const page = await render({ seed: twoVersions });
  await page.click('Bugs');
  await page.click('View', 1);
  await page.click('Restore version');
  await page.click('Restore version');
  // Before Jira reports it, the viewer restores the version they replaced.
  await page.click('View', 0);
  await page.click('Restore version');
  await page.click('Restore version');
  assert.equal(page.jira.updates.length, 2);
  const restored = (at, jql, atlassianId = 'owner') =>
    page.service.record(event(at, { jql }, { atlassianId, selfGenerated: true }));
  // Someone else's restore, then the viewer's first: one of the viewer's two is listed.
  await restored(2500, 'other', 'someone else');
  await restored(3000, 'old');
  await settle(30);
  assert.ok(page.shows('Adding the new version to the history'));
  await restored(4000, 'type = Bug');
  await settle(60);
  assert.ok(!page.shows('Adding the new version to the history'));
  assert.ok(page.shows('The filter now matches the selected version.'));
});

test('a history that answers as the recreated filter is reloaded under its new ID', async () => {
  const page = await render({
    extension: { type: 'jira:issueNavigatorAction', filterId: '10001' },
    seed: async (setup) => {
      await deletedFilter(setup);
      // A recreate stopped before the history moved: the next open finishes it.
      setup.storage.failNext('transact', 'version:30003:');
      await setup.service.recreate({ filterId: '10001', at: 2000 }, 'owner').catch(() => undefined);
    },
  });
  await settle(40);
  assert.deepEqual(
    page.calls('history').map(({ payload }) => payload.filterId),
    ['10001', '30003'],
  );
  // Restoring from here acts on the recreated filter, whose history now loads.
  await page.click('View', 1);
  await page.click('Restore version');
  await page.click('Restore version');
  assert.deepEqual(page.calls('restore')[0].payload.filterId, '30003');
  assert.ok(page.shows('The filter now matches the selected version.'));
});
