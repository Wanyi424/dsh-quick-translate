import test from 'node:test';
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { Controller, UNDO_MS } from '../src/controller';
import { Runtime } from '../src/runtime';
import { createHandler } from '../src/host';
import { fixture, record } from './helpers';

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
