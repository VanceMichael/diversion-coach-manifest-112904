import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { loadRecords } from '../inspect.mjs';
import { CharterService } from '../src/service.js';
import { createApp } from '../src/server.js';

const records = await loadRecords();

async function jsonFetch(app, method, path, body) {
  const server = app.listen(0);
  await once(server, 'listening');
  const port = server.address().port;
  try {
    const res = await fetch(`http://localhost:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data };
  } finally {
    server.close();
    await once(server, 'close');
  }
}

test('HTTP 全流程：递交→报价→派车→回报→结算→航司视图', async () => {
  const app = createApp(new CharterService({ ...records, logs: [] }));

  const health = await jsonFetch(app, 'GET', '/health');
  assert.equal(health.status, 200);

  const created = await jsonFetch(app, 'POST', '/requests', {
    airlineId: 'H-B', route: [['A', 'F']], windows: [[730, 825]], capacityFloor: 40,
  });
  assert.equal(created.status, 201);
  const requestId = created.data.id;

  const quote = await jsonFetch(app, 'GET', `/requests/${requestId}/quote?at=700`);
  assert.ok(quote.data.options.some(o => o.vehicle === 'V2'));

  const dispatched = await jsonFetch(app, 'POST', `/requests/${requestId}/dispatch`, {
    vehicleId: 'V2', termId: 'CT1', waybill: '88', at: 700,
  });
  assert.equal(dispatched.status, 201);
  const commitmentId = dispatched.data.id;

  const fact = await jsonFetch(app, 'POST', '/facts', {
    id: 'W1', vehicle: 'V2', driver: 'K2', waybill: '88', stage: 'occupied',
    actual: 730, arrived: 800, km: 60, consent_ref: 'H-B',
  });
  assert.equal(fact.status, 201);

  const settled = await jsonFetch(app, 'POST', '/waybills/88/settle', { runId: 'http-1' });
  assert.equal(settled.status, 201);
  assert.equal(settled.data.bills[0].stage, 'occupied');

  const view = await jsonFetch(app, 'GET', '/airlines/H-B/view');
  assert.equal(view.data.find(v => v.commitmentId === commitmentId).settled.length, 1);

  const duty = await jsonFetch(app, 'GET', '/duty/handovers');
  assert.equal(duty.status, 200);

  const bad = await jsonFetch(app, 'POST', `/requests/${requestId}/dispatch`, {
    vehicleId: 'V3', termId: 'CT2', waybill: '89', at: 700,
  });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /不能承接/);
});

test('未知路由返回 404', async () => {
  const app = createApp(new CharterService({ ...records, logs: [] }));
  const res = await jsonFetch(app, 'GET', '/nope');
  assert.equal(res.status, 404);
});
