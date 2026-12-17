import test from 'node:test';
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { Controller, UNDO_MS } from '../src/controller';
import { Runtime } from '../src/runtime';
import { createHandler } from '../src/host';
import { fixture, record, until } from './helpers';

test('a deleted record leaves the disk at once, and memory when the Undo window closes, with or without the page', async t => {
  const f = await fixture();
  const runtime = new Runtime(f.store, { listProviders: () => [], listModels: async () => [], stream: async function* () {} });
  const handle = createHandler(runtime);
  // The page's transport, routed straight to the real host handler and store.
  Object.assign(globalThis, { window: { __DSH_TRANSPORT__: { fetch: (_path: string, init: RequestInit) => handle(new Request('http://localhost/api/translate', init)) } } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const file = (id: string) => join(f.store.settings.directory, `${id}.json`);
  try {
    const kept = record(), gone = record(1); await f.store.save(kept); await f.store.save(gone);
    const c = new Controller(); await c.history();
    await c.remove(gone.id);
    await assert.rejects(access(file(gone.id)), 'the file is removed at once, not hidden');
    assert.equal(c.snapshot().undo?.record.id, gone.id);
    await c.undoRemove();
    assert.deepEqual(await f.store.read(gone.id), gone, 'Undo writes the record back unchanged');
    // Any other notice ends the offer, and drops the kept copy, at once.
    await c.remove(gone.id); c.notify('已复制');
    assert.equal(c.snapshot().undo, null);
    await c.undoRemove(); await assert.rejects(access(file(gone.id)));
    // Otherwise the window closes by itself; no page needs to be showing. Nothing is kept, and nothing comes back.
    await f.store.save(gone); await c.history();
    await c.remove(gone.id);
    t.mock.timers.tick(UNDO_MS);
    assert.equal(c.snapshot().undo, null); assert.equal(c.snapshot().notice, '');
    await c.undoRemove(); await assert.rejects(access(file(gone.id)));
    assert.deepEqual(c.snapshot().history.items.map(item => item.id), [kept.id]);
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
    await runtime.dispose(); await f.cleanup();
  }
});

test('history search waits for a pause, refreshes after delete and undo, and resets on clear', async () => {
  const f = await fixture();
  const runtime = new Runtime(f.store, { listProviders: () => [], listModels: async () => [], stream: async function* () {} });
  const handle = createHandler(runtime);
  Object.assign(globalThis, { window: { __DSH_TRANSPORT__: { fetch: (_path: string, init: RequestInit) => handle(new Request('http://localhost/api/translate', init)) } } });
  try {
    const a = { ...record(), source: 'Alpha 原文', result: 'Alpha 译文' };
    const b = { ...record(1), source: 'Beta 原文', result: 'Beta 译文' };
    await f.store.save(a); await f.store.save(b);
    const c = new Controller(); await c.history();
    c.setSearch('alpha');
    assert.equal(c.snapshot().search, 'alpha'); assert.equal(c.snapshot().searching, true); assert.equal(c.snapshot().results, null);
    await until(() => !!c.snapshot().results);
    assert.deepEqual(c.snapshot().results!.items.map(item => item.id), [a.id]); assert.equal(c.snapshot().searching, false);
    // A new keyword clears the previous answer while its own request waits for the debounce.
    c.setSearch('beta');
    assert.equal(c.snapshot().results, null); assert.equal(c.snapshot().searching, true);
    await until(() => !!c.snapshot().results);
    assert.deepEqual(c.snapshot().results!.items.map(item => item.id), [b.id]);
    // Deleting the only match empties the results; Undo brings the record and its result back.
    await c.remove(b.id);
    assert.equal(c.snapshot().results!.total, 0);
    await c.undoRemove();
    assert.deepEqual(c.snapshot().results!.items.map(item => item.id), [b.id]);
    // Clearing the field returns to browsing without a request.
    c.setSearch('');
    assert.equal(c.snapshot().searching, false); assert.equal(c.snapshot().results, null);
    // An IME composition updates only the field text; the search waits for the committed characters.
    c.setSearch('yuan', true);
    assert.equal(c.snapshot().search, 'yuan'); assert.equal(c.snapshot().query, ''); assert.equal(c.snapshot().searching, false); assert.equal(c.snapshot().results, null);
    c.setSearch('原文', false);
    assert.equal(c.snapshot().query, '原文'); assert.equal(c.snapshot().searching, true);
    await until(() => !!c.snapshot().results);
    assert.equal(c.snapshot().results!.total, 2);
    // Clearing all history resets the active search with it.
    await c.clear();
    assert.equal(c.snapshot().search, ''); assert.equal(c.snapshot().query, ''); assert.equal(c.snapshot().results, null); assert.equal(c.snapshot().searching, false);
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
    await runtime.dispose(); await f.cleanup();
  }
});

test('search loads further pages of matches on demand', async () => {
  const f = await fixture();
  const runtime = new Runtime(f.store, { listProviders: () => [], listModels: async () => [], stream: async function* () {} });
  const handle = createHandler(runtime);
  Object.assign(globalThis, { window: { __DSH_TRANSPORT__: { fetch: (_path: string, init: RequestInit) => handle(new Request('http://localhost/api/translate', init)) } } });
  try {
    for (const r of Array.from({ length: 28 }, (_, i) => record(i))) await f.store.save(r);
    const c = new Controller();
    c.setSearch('hello');
    await until(() => !!c.snapshot().results);
    assert.equal(c.snapshot().results!.items.length, 25); assert.equal(c.snapshot().results!.total, 28); assert.equal(c.snapshot().results!.next, 25);
    await c.searchMore();
    assert.equal(c.snapshot().results!.items.length, 28); assert.equal(c.snapshot().results!.next, null);
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
    await runtime.dispose(); await f.cleanup();
  }
});
