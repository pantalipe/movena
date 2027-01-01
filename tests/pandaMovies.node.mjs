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

function fixture(items = [film()], ack = async () => true, playback) {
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
    playback,
  );
  async function send(request) {
    const index = flow.replies.length;
    await session.receive({ requestId: 'f'.repeat(32), request });
    return flow.replies[index];
  }
  return Object.assign(flow, session, {
    send,
    search: (query = 'orbita') => send({ op: 'searchpage', query }),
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
  assert.deepEqual(await f.search('Outro'), {
    status: 'results',
    items: [],
    page: 0,
    hasMore: false,
  });
  assert.deepEqual(await f.select(second.items[0].id), denied);
});

test('play is a separate opt-in, single-use action with no desktop prompt', async () => {
  const played = [];
  const playback = {
    busy: () => false,
    play: async (...args) => {
      played.push(args);
      return true;
    },
  };
  const f = fixture([film()], undefined, playback);
  const legacy = await f.search();
  assert.equal(legacy.items[0].play, undefined);
  assert.deepEqual(await f.send({ op: 'play', id: legacy.items[0].id }), denied);
  const result = await f.send({ op: 'searchplay', query: 'orbita' });
  assert.equal(result.items[0].play, true);
  await f.send({ op: 'play', id: result.items[0].id });
  assert.equal(played.length, 1);
  assert.equal(played[0][0], f.view.items[0]);
  assert.equal(played[0][2](), true);
  assert.equal(f.prompt, null);
  assert.deepEqual(f.opened, []);
  assert.deepEqual(await f.select(result.items[0].id), denied);
  assert.deepEqual(await f.send({ op: 'play', id: result.items[0].id }), denied);
  const off = fixture();
  assert.equal((await off.send({ op: 'searchplay', query: 'orbita' })).items[0].play, undefined);
});

test('busy, invalid, stale, hidden, disabled and expired play never dispatch', async () => {
  for (const revoke of [
    (f) => f.view.sources.clear(),
    (f) => f.view.hidden.add('fiction'),
    (f) => f.view.categories.clear(),
    (f) => f.view.items.splice(0),
    (f) => {
      f.time = 90_000;
    },
    (f) => f.dispose(),
    (f) => {
      f.occupied = true;
    },
  ]) {
    let calls = 0;
    let f;
    const playback = {
      busy: () => f.occupied,
      play: async () => {
        calls++;
        return true;
      },
    };
    f = fixture([film()], undefined, playback);
    f.occupied = false;
    const result = await f.send({ op: 'searchplay', query: 'orbita' });
    revoke(f);
    await f.send({ op: 'play', id: result.items[0].id });
    assert.equal(calls, 0);
  }
});

test('failed playback consumes menu; navigation during prep invalidates current guard', async () => {
  let occupied = true;
  let dispatched = 0;
  const busy = fixture([film()], undefined, {
    busy: () => occupied,
    play: async () => {
      dispatched++;
      return true;
    },
  });
  const result = await busy.send({ op: 'searchplay', query: 'orbita' });
  await busy.send({ op: 'play', id: result.items[0].id });
  occupied = false;
  await busy.send({ op: 'play', id: result.items[0].id });
  assert.equal(dispatched, 0);
  for (const fail of [
    async () => false,
    async () => {
      throw new Error('private');
    },
  ]) {
    const f = fixture([film()], undefined, { busy: () => false, play: fail });
    const { items } = await f.send({ op: 'searchplay', query: 'orbita' });
    assert.deepEqual(await f.send({ op: 'play', id: items[0].id }), denied);
    assert.deepEqual(await f.select(items[0].id), denied);
  }
  const gate = Promise.withResolvers();
  let valid;
  const f = fixture([film()], undefined, {
    busy: () => false,
    play: async (_, __, current) => {
      await gate.promise;
      valid = current();
      return false;
    },
  });
  const { items } = await f.send({ op: 'searchplay', query: 'orbita' });
  const pending = f.send({ op: 'play', id: items[0].id });
  assert.deepEqual(await f.send({ op: 'play', id: items[0].id }), denied);
  f.dispose();
  gate.resolve();
  await pending;
  assert.equal(valid, false);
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
  const f = fixture(Array(100_000).fill(film({ title })));
  assert.equal((await f.search('aa')).items[0].title, title);
  assert.equal((await f.search('a'.repeat(80))).items.length, 5);
  f.view.items.push(film());
  assert.deepEqual(await f.search('aa'), denied);
  assert.deepEqual(await fixture([]).search(), {
    status: 'results',
    items: [],
    page: 0,
    hasMore: false,
  });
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

test('large catalogue search finds late matching films and still returns at most five', async () => {
  const filler = film({ title: 'Unrelated' });
  const f = fixture([
    ...Array(25_000).fill(filler),
    ...Array.from({ length: 8 }, (_, i) => film({ id: `match-${i}`, title: `Orbita ${i}` })),
  ]);
  const reply = await f.search('orbita');
  assert.equal(reply.status, 'results');
  assert.equal(reply.items.length, 5);
  assert.equal(reply.items[4].title, 'Orbita 4');
  assert.deepEqual(await f.search('missing'), {
    status: 'results',
    items: [],
    page: 0,
    hasMore: false,
  });
});

test('pagination follows filtered matches, fresh single-use page tickets and exact query/page binding', async () => {
  const items = Array.from({ length: 12 }, (_, i) => film({ id: String(i), title: 'Orbita ' + i }));
  const f = fixture(
    items.flatMap((item) => [film({ categoryId: 'hidden' }), film({ sourceId: 'off' }), item]),
  );
  const first = await f.search();
  assert.equal(first.page, 0);
  assert.equal(first.hasMore, true);
  assert.equal(first.previous, undefined);
  const page = (id, n, query = 'orbita') => f.send({ op: 'page', id, page: n, query });
  for (const n of [-1, 0, 2, 1.5, 20_000, '1', true])
    assert.deepEqual(await page(first.next, n), denied);
  assert.deepEqual(await page(first.next, 1, 'other'), denied);
  const second = await page(first.next, 1);
  assert.equal(second.page, 1);
  assert.deepEqual(
    second.items.map((i) => i.title),
    ['Orbita 5', 'Orbita 6', 'Orbita 7', 'Orbita 8', 'Orbita 9'],
  );
  assert.equal(second.hasMore, true);
  assert.deepEqual(await page(first.next, 1), denied);
  assert.deepEqual(await f.select(first.items[0].id), denied);
  const last = await page(second.next, 2);
  assert.deepEqual(
    last.items.map((i) => i.title),
    ['Orbita 10', 'Orbita 11'],
  );
  assert.equal(last.hasMore, false);
  assert.equal(last.next, undefined);
  const back = await page(last.previous, 1);
  assert.notEqual(back.items[0].id, second.items[0].id);
  assert.notEqual(back.previous, second.previous);
  assert.deepEqual(await page(last.previous, 1), denied);
});

test('page tickets expire, are revoked by selection, search, disposal and source changes', async () => {
  for (const revoke of [
    (f) => {
      f.time = 90_000;
    },
    (f) => f.dispose(),
    (f) => f.search('other'),
    (f) => f.select(f.first.items[0].id),
  ]) {
    const f = fixture(Array.from({ length: 6 }, (_, i) => film({ title: 'Orbita ' + i })));
    f.first = await f.search();
    await revoke(f);
    const result = await f.send({ op: 'page', id: f.first.next, query: 'orbita', page: 1 });
    assert.ok(result === undefined || result.status === 'unavailable');
  }
  const f = fixture(Array(10).fill(film()));
  const first = await f.search();
  f.view.sources.clear();
  const result = await f.send({ op: 'page', id: first.next, query: 'orbita', page: 1 });
  assert.deepEqual(result.items, []);
});

test('the sixth eligible match is lookahead only; exact five has no next page', async () => {
  const f = fixture(Array(5).fill(film()));
  assert.equal((await f.search()).hasMore, false);
  let reads = 0;
  const sixth = film();
  Object.defineProperty(sixth, 'title', {
    get() {
      reads++;
      return 'Orbita Lookahead';
    },
  });
  f.view.items.push(sixth);
  f.view.items.push(
    new Proxy(
      {},
      {
        get() {
          throw Error('scanned beyond lookahead');
        },
      },
    ),
  );
  const result = await f.search();
  assert.equal(result.hasMore, true);
  assert.equal(result.items.length, 5);
  assert.ok(reads > 0);
  assert.ok(!JSON.stringify(result).includes('Lookahead'));
});

test('100k no-match scan and final page stay bounded, including long titles', async () => {
  const f = fixture(Array(100_000).fill(film({ title: 'Unrelated' })));
  assert.deepEqual(await f.search(), { status: 'results', items: [], page: 0, hasMore: false });
  f.view.items[99_999] = film({ title: 'Orbita ' + 'A'.repeat(89) });
  const result = await f.search();
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].title.length, 96);
  assert.equal(result.hasMore, false);
});

test('legacy search ops retain their original results schema without page metadata', async () => {
  const f = fixture();
  const reply = await f.send({ op: 'search', query: 'orbita' });
  assert.deepEqual(Object.keys(reply).sort(), ['items', 'status']);
  assert.deepEqual(Object.keys(await f.send({ op: 'searchplay', query: 'orbita' })).sort(), [
    'items',
    'status',
  ]);
});
