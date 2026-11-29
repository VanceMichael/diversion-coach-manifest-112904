import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { EventStore } from '../src/store.js';

test('事件只追加并可从文件回放', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'charter-'));
  const file = join(dir, 'events.jsonl');
  try {
    const store = new EventStore(file);
    await store.append('request.submitted', { id: 'C1', at: 500 });
    await store.append('commitment.dispatched', { id: 'P1', at: 520 });

    const replayed = new EventStore(file);
    const events = await replayed.replay();
    assert.equal(events.length, 2);
    assert.equal(events[0].seq, 1);
    assert.equal(events[0].type, 'request.submitted');
    assert.equal(events[1].payload.id, 'P1');
    Object.freeze(events[0]); // 事件对象本身不可变
    assert.throws(() => { events[0].seq = 99; }, TypeError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('内存存储不依赖文件', () => {
  const store = new EventStore();
  store.append('fact.recorded', { id: 'R9' });
  assert.equal(store.events.length, 1);
});
