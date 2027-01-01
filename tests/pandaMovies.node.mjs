// Run directly with Node 24. No Tauri runtime, node_modules, network or stored catalogue.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPandaMovies } from '../src/modules/catalog/lib/pandaMovies.ts';

const denied = { status: 'unavailable' };
const film = (overrides = {}) => ({
  id: 'internal',
  title: 'Órbita Azul',
  sourceId: 'enabled',
  sourceItemId: 'private',
  categoryId: 'fiction',
  type: 'vod',
  streamUrl: 'private-stream',
  httpHeaders: { private: 'hidden' },
  posterUrl: 'private-art',
  ...overrides,
});

function fixture(items = [film()], ack = async () => true) {
  const view = {
    items,
    sources: new Set(['enabled']),
    categories: new Map([
      ['fiction', 'Fiction'],
      ['hidden', 'Hidden'],
    ]),
    hidden: new Set(['hidden']),
  };
  const flow = { view, time: 0, prompt: null, opened: [], replies: [] };
  const session = createPandaMovies(
    view,
    async (id, response) => {
      assert.equal(id, 'f'.repeat(32));
      flow.replies.push(response);
      return ack(response);
    },
    (prompt) => (flow.prompt = prompt),
    (item) => flow.opened.push(item),
    () => flow.time,
  );
  async function send(request) {
    const index = flow.replies.length;
    await session.receive({ requestId: 'f'.repeat(32), request });
    return flow.replies[index];
  }
  return Object.assign(flow, session, {
    send,
    search: (query = 'orbita') => send({ op: 'search', query }),
    select: (id) => send({ op: 'select', id }),
  });
}

test('the only exported data is a bounded list of display titles and fresh tickets', async () => {
  const f = fixture([
    film({ type: 'live' }),
    film({ type: 'series' }),
    film({ sourceId: 'off' }),
    film({ categoryId: 'hidden' }),
    film({ categoryId: 'unresolved' }),
    film({ sourceItemId: '' }),
    film({ title: 'https://orbita.test/film' }),
    film({ title: 'C:\\orbita' }),
    film({ title: 'orbita\nx' }),
    film({ title: 'orbita\u202e' }),
    film({ title: 'orbita' + 'x'.repeat(91) }),
    ...Array.from({ length: 7 }, (_, i) => film({ title: 'Órbita ' + i })),
  ]);
  const first = await f.search('ORBITA');
  assert.equal(first.status, 'results');
  assert.equal(first.items.length, 5);
  assert.equal(new Set(first.items.map((item) => item.id)).size, 5);
  first.items.forEach(({ id }, i) => {
    assert.match(id, /^[a-f0-9]{32}$/);
    assert.deepEqual(first.items[i], { id, title: 'Órbita ' + i });
  });
  assert.equal(f.prompt, null);
  const second = await f.search('Órbita');
  assert.notEqual(first.items[0].id, second.items[0].id);
  assert.deepEqual(await f.select(first.items[0].id), denied);
  assert.deepEqual(await f.search('Outro'), { status: 'results', items: [] });
  assert.deepEqual(await f.select(second.items[0].id), denied);
});

test('unknown, extra, malformed or oversized messages fail closed', async () => {
  const f = fixture();
  for (const request of [
    null,
    {},
    { op: 'search', query: 'orbita', origin: 'untrusted' },
    { op: 'select', id: '0'.repeat(32), file: 'other' },
    { op: 'open', url: 'other' },
    { op: 'download', id: 'internal' },
    { op: 'play', id: 'internal' },
    ...[null, '', 'a', ' a', 'aa ', 'aa\n', 'abc/abc', '😀', '---', 'a'.repeat(81)].map(
      (query) => ({ op: 'search', query }),
    ),
  ]) {
    assert.deepEqual(await f.send(request), denied);
  }
  for (const id of ['internal', 'private', 'a'.repeat(32), null, 'a'.repeat(33)]) {
    assert.deepEqual(await f.select(id), denied);
  }
  const count = f.replies.length;
  await f.receive({ requestId: 'bad', request: { op: 'search', query: 'orbita' } });
  assert.equal(f.replies.length, count);
  assert.equal(f.prompt, null);
  assert.deepEqual(f.opened, []);
});

test('exact query, title and view limits are inclusive', async () => {
  const title = 'a'.repeat(96);
  const f = fixture(Array(20_000).fill(film({ title })));
  assert.equal((await f.search('aa')).items[0].title, title);
  assert.equal((await f.search('a'.repeat(80))).items.length, 5);
  f.view.items.push(film());
  assert.deepEqual(await f.search('aa'), denied);
  assert.deepEqual(await fixture([]).search(), { status: 'results', items: [] });
});

test('selection consumes the entire menu and only desktop confirmation opens details', async () => {
  const target = film({ title: 'Órbita Verde' });
  const f = fixture([film(), target]);
  const { items } = await f.search();
  assert.deepEqual(await f.select(items[1].id), { status: 'pending' });
  assert.deepEqual(f.opened, []);
  const prompt = f.prompt;
  assert.equal(prompt.title, target.title);
  assert.equal(prompt.remainingMs, 90_000);
  assert.deepEqual(await f.search(), denied);
  assert.deepEqual(await f.select(items[1].id), denied);
  prompt.finish(true);
  prompt.finish(true);
  assert.deepEqual(f.opened, [target]);
  assert.deepEqual(await f.select(items[0].id), denied);
  assert.equal(f.prompt, null);
});

test('cancellation, old dialogs and navigation cannot confirm a later selection', async () => {
  const f = fixture();
  await f.select((await f.search()).items[0].id);
  const old = f.prompt;
  old.finish(false);
  assert.equal(f.prompt, null);
  await f.select((await f.search()).items[0].id);
  const next = f.prompt;
  old.finish(true);
  assert.deepEqual(f.opened, []);
  f.dispose();
  next.finish(true);
  assert.equal(f.prompt, null);
  assert.deepEqual(f.opened, []);
  assert.equal(await f.search(), undefined);
});

test('recheck time, source, category and item identity both at selection and at confirmation', async () => {
  for (const revoke of [
    (f) => (f.time = 90_000),
    (f) => f.view.sources.clear(),
    (f) => f.view.hidden.add('fiction'),
    (f) => f.view.categories.clear(),
    (f) => (f.view.items[0] = film()),
  ]) {
    const before = fixture();
    const { items } = await before.search();
    revoke(before);
    assert.deepEqual(await before.select(items[0].id), denied);
    assert.equal(before.prompt, null);
    const after = fixture();
    await after.select((await after.search()).items[0].id);
    revoke(after);
    after.prompt.finish(true);
    assert.deepEqual(after.opened, []);
  }
});

test('a negative, failed or late native acknowledgement never opens a dialog', async () => {
  for (const ack of [() => false, () => Promise.reject(new Error())]) {
    const f = fixture([film()], (reply) => (reply.status === 'pending' ? ack() : true));
    await f.select((await f.search()).items[0].id);
    assert.equal(f.prompt, null);
  }
  const gate = Promise.withResolvers();
  const f = fixture([film()], (r) => (r.status === 'pending' ? gate.promise : true));
  const id = (await f.search()).items[0].id;
  const choosing = f.select(id);
  assert.deepEqual(await f.select(id), denied);
  f.dispose();
  gate.resolve(true);
  await choosing;
  assert.equal(f.prompt, null);
  assert.deepEqual(f.opened, []);
});
