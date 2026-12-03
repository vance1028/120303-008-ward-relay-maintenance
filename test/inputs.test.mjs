import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { packets, send } from '../tools/device-feed.mjs';

const file = new URL('../inputs.json', import.meta.url);
const input = JSON.parse(await readFile(file, 'utf8'));

const stream = "roundChecks";

test('现场来件包含用于联调的字段关系', () => {
  assert.ok(input.relays.some(row => row.budget - row.committed < 2));
  assert.ok(input.links.some(a => input.links.some(b => a.to === b.from && Math.min(...a.forward) > Math.max(...b.forward))));
  assert.ok(input.roundChecks.some(row => row.kind === 'radio' && input.maintenance.some(work => work.kind === 'battery-replaced' && work.relay === row.relay && work.boot !== row.boot && work.round <= row.arrivedRound)));
  assert.ok(input.roundChecks.some(row => row.kind === 'visit'));
  assert.equal(input.maintenance.filter(event => event.kind === 'request').length, 2);
  assert.ok(input.links.filter(row => row.to === 'R3' && row.from.startsWith('wall-')).length === 2);
  assert.equal(new Set(input.allocationWire.filter(row=>row.kind==='staged').map(row=>row.mode)).size,2);
  assert.ok(input.visitors.some(row=>row.floors.length>1 && input.coverageNeed.every(need=>need.rounds.includes(row.rounds[0]))));
});

test('消息保持资料顺序并原样送达本机接收端', async t => {
  const received = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    response.writeHead(204).end();
  });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await send(file, stream, 'http://127.0.0.1:' + server.address().port + '/packets');
  assert.deepEqual(received, input[stream].map(record => ({ stream, record })));
});

test('未公布的数据流会给出错误', async () => {
  await assert.rejects(packets(file, 'toString'), /对象数组/);
});
