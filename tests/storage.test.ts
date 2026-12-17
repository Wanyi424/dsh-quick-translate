import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, record } from './helpers';
import { Store } from '../src/storage';
import { DEFAULT_PROMPT } from '../src/prompts';
import type { Translation } from '../src/contracts';

test('startup is lazy; preferences and UTF-8 records persist; interrupted records remain inspectable', async () => {
  const f = await fixture();
  try {
    await assert.rejects(access(f.store.settings.directory));
    assert.equal(f.store.settings.prompt, DEFAULT_PROMPT);
    await f.store.update({ prompt: '只翻译内容', provider: 'p', model: 'm' });
    const r = { ...record(), status: 'running' as const }; await f.store.save(r);
    const reopened = new Store(f.store.settingsFile); await reopened.init();
    assert.equal(reopened.settings.directory, f.store.settings.directory);
    assert.equal((await reopened.read(r.id)).status, 'interrupted');
    assert.equal((await reopened.read(r.id, r.id)).status, 'running');
    assert.equal((await reopened.read(r.id)).result, r.result);
    await assert.rejects(reopened.read('../settings/settings'), /编号/);
  } finally { await f.cleanup(); }
});
test('history is paged, skips malformed records, and clear preserves unrelated files and preferences', async () => {
  const f = await fixture();
  try {
    const records = Array.from({ length: 28 }, (_, i) => record(i));
    for (const r of records) await f.store.save(r);
    const a = await f.store.list(), b = await f.store.list(25);
    assert.equal(a.items.length, 25); assert.equal(a.next, 25); assert.equal(b.items.length, 3); assert.equal(b.next, null);
    // List rows carry one-line source and translation labels; whitespace collapses for the history rail.
    assert.equal(a.items[0].title, 'Hello 世界'); assert.equal(a.items[0].preview, '你好 World');
    await writeFile(join(f.store.settings.directory, `${records[0].id}.json`), '{oops');
    assert.equal((await f.store.list(25)).warnings.length, 1);
    await writeFile(join(f.store.settings.directory, 'keep.txt'), 'mine'); await mkdir(join(f.store.settings.directory, 'folder'));
    assert.equal(await f.store.clear(), 28);
    assert.deepEqual((await readdir(f.store.settings.directory)).sort(), ['folder', 'keep.txt']);
    assert.equal(f.store.settings.prompt, DEFAULT_PROMPT);
  } finally { await f.cleanup(); }
});
test('migration commits new location before deleting copies and removes the empty old directory', async () => {
  const f = await fixture();
  try {
    const r = record(), old = f.store.settings.directory; await f.store.save(r);
    const target = join(f.root, 'moved'); const moved = await f.store.migrate(target);
    assert.equal(moved.moved, 1); assert.equal(moved.oldDirectoryRemoved, true); await assert.rejects(access(old));
    assert.equal((await f.store.read(r.id)).result, r.result);
    const reopened = new Store(f.store.settingsFile); await reopened.init(); assert.equal(reopened.settings.directory, target);
    assert.equal(JSON.parse(await readFile(f.store.settingsFile, 'utf8')).directory, target);
  } finally { await f.cleanup(); }
});
test('migration preserves foreign files and rejects target collisions, nested directories and junctions', async () => {
  const f = await fixture();
  try {
    const r = record(), old = f.store.settings.directory; await f.store.save(r);
    await assert.rejects(f.store.migrate(join(old, 'child')), /父子/);
    await assert.rejects(f.store.migrate(f.root), /父子/);
    const target = join(f.root, 'target'); await mkdir(target);
    await writeFile(join(target, `${r.id}.json`), 'existing');
    await assert.rejects(f.store.migrate(target), /同名/); assert.equal((await f.store.read(r.id)).source, r.source);
    const linked = join(f.root, 'linked'); await symlink(target, linked, 'junction');
    await assert.rejects(f.store.migrate(linked), /普通文件夹/);
    await writeFile(join(old, 'personal.md'), '# keep'); await mkdir(join(old, 'other'));
    const moved = await f.store.migrate(join(f.root, 'safe'));
    assert.equal(moved.oldDirectoryRemoved, false); assert.equal(moved.warnings.length, 1);
    assert.deepEqual((await readdir(old)).sort(), ['other', 'personal.md']);
  } finally { await f.cleanup(); }
});
test('failed settings commit rolls back only copied history; originals and unrelated destination content survive', async () => {
  const f = await fixture();
  try {
    const store = new Store(join(f.root, 'blocked', 'settings.json'), join(f.root, 'old')); await store.init();
    const r = record(); await store.save(r); await writeFile(join(f.root, 'blocked'), 'not a folder');
    const target = join(f.root, 'target'); await mkdir(target); await writeFile(join(target, 'keep.txt'), 'keep');
    await assert.rejects(store.migrate(target));
    assert.equal((await store.read(r.id)).source, r.source); assert.deepEqual(await readdir(target), ['keep.txt']);
  } finally { await f.cleanup(); }
});
test('search scans every record for source or result matches, case-insensitively, with excerpts', async () => {
  const f = await fixture();
  try {
    assert.deepEqual(await f.store.search('anything'), { items: [], total: 0, next: null, warnings: [] }, 'missing directory is an empty result');
    const plain = { ...record(1), source: 'Kubernetes 部署指南', result: 'Kubernetes deployment guide' };
    const resultOnly = { ...record(2), source: 'Hello world', result: '你好，世界' };
    const longSource = { ...record(3), source: `${'甲'.repeat(120)} needle ${'乙'.repeat(120)}`, result: '无关译文' };
    const longResult = { ...record(4), source: '短原文', result: `${'a'.repeat(120)} needle ${'b'.repeat(120)}` };
    for (const r of [plain, resultOnly, longSource, longResult]) await f.store.save(r);
    // Case and repeated whitespace in the keyword are ignored.
    const kubernetes = await f.store.search('  KUBERNETES ');
    assert.equal(kubernetes.total, 1); assert.equal(kubernetes.items[0].id, plain.id); assert.equal(kubernetes.items[0].title, 'Kubernetes 部署指南');
    assert.deepEqual((await f.store.search('世界')).items.map(item => item.id), [resultOnly.id]);
    const found = await f.store.search('needle');
    assert.equal(found.total, 2);
    const sourceHit = found.items.find(item => item.id === longSource.id)!;
    assert.ok(sourceHit.title.startsWith('…') && sourceHit.title.indexOf('needle') <= 8, `source excerpt keeps the match up front: ${sourceHit.title}`);
    const resultHit = found.items.find(item => item.id === longResult.id)!;
    assert.equal(resultHit.title, '短原文');
    assert.ok(resultHit.preview.startsWith('…') && resultHit.preview.indexOf('needle') <= 8, `result excerpt keeps the match up front: ${resultHit.preview}`);
    assert.equal((await f.store.search('not-there')).total, 0);
    await assert.rejects(f.store.search('   '), /关键词/);
    await assert.rejects(f.store.search('x'.repeat(101)), /最多/);
    await assert.rejects(f.store.search(42 as unknown as string), /无效/);
    await assert.rejects(f.store.search('needle', -1), /分页/);
  } finally { await f.cleanup(); }
});
test('search pages through all matches and reports unreadable files without failing', async () => {
  const f = await fixture();
  try {
    for (const r of Array.from({ length: 28 }, (_, i) => record(i))) await f.store.save(r);
    const first = await f.store.search('hello'), second = await f.store.search('hello', 25);
    assert.equal(first.items.length, 25); assert.equal(first.total, 28); assert.equal(first.next, 25);
    assert.equal(second.items.length, 3); assert.equal(second.total, 28); assert.equal(second.next, null);
    assert.equal(new Set([...first.items, ...second.items].map(item => item.id)).size, 28);
    // A running record reads as interrupted unless it is the active run, as in the plain list.
    const running = { ...record(100), status: 'running' as const };
    await f.store.save(running);
    assert.equal((await f.store.search('hello')).items.find(item => item.id === running.id)?.status, 'interrupted');
    assert.equal((await f.store.search('hello', 0, running.id)).items.find(item => item.id === running.id)?.status, 'running');
    await writeFile(join(f.store.settings.directory, `${record(200).id}.json`), '{oops');
    const warned = await f.store.search('hello');
    assert.equal(warned.total, 29); assert.equal(warned.warnings.length, 1);
  } finally { await f.cleanup(); }
});
test('delete hands the record back; restore puts it back unchanged, never over a file or from a malformed record', async () => {
  const f = await fixture();
  try {
    const r = record(); await f.store.save(r);
    const deleted = await f.store.delete(r.id);
    assert.deepEqual(deleted, r); assert.equal((await f.store.list()).total, 0);
    await assert.rejects(access(join(f.store.settings.directory, `${r.id}.json`)), 'the file itself is gone');
    await f.store.restore(deleted);
    assert.deepEqual(await f.store.read(r.id), r);
    await assert.rejects(f.store.restore(deleted), /已经存在/);
    await assert.rejects(f.store.restore({ ...record(), id: '../settings/settings' }), /编号/);
    await assert.rejects(f.store.restore({ ...record(), status: 'deleted' } as unknown as Translation), /格式/);
    assert.equal((await f.store.list()).total, 1);
  } finally { await f.cleanup(); }
});
