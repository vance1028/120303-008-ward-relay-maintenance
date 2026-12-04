import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MaintenanceService } from '../src/service.mjs';
import { createHttpServer } from '../src/http.mjs';
import { DeviceBus } from '../src/device-bus.mjs';
import { send } from '../tools/device-feed.mjs';

const inputUrl = new URL('../inputs.json', import.meta.url);
const input = JSON.parse(await readFile(inputUrl, 'utf8'));
const peerPath = fileURLToPath(new URL('../tools/fixture-peer.mjs', import.meta.url));
const inputPath = fileURLToPath(inputUrl);
const fixturePath = fileURLToPath(new URL('./fixtures/incoming.json', import.meta.url));

const newService = () => new MaintenanceService(input);
const ledgerAt = (svc, terminal, round) => svc.ledger().find((l) => l.terminal === terminal && l.round === round);

async function startPeer(t) {
  const proc = spawn(process.execPath, [peerPath, inputPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(async () => {
    proc.kill();
    await once(proc, 'exit').catch(() => {});
  });
  const rl = createInterface({ input: proc.stdout });
  const portLine = JSON.parse((await once(rl, 'line'))[0]);
  const commands = [];
  rl.on('line', (line) => {
    try {
      const msg = JSON.parse(line);
      if (msg.kind === 'received-command') commands.push(msg);
    } catch { /* ignore */ }
  });
  return { proc, port: portLine.port, rl, commands };
}

test('路径与时隙：两级级联接不上，直连往返批次时隙链正确', () => {
  const svc = newService();
  const paths = svc.analysis().pathsByTerminal;
  const find = (term, chain) => paths[term].find((p) => p.nodes.join('->') === chain);

  const cascade = find('wall-A', 'wall-A->R2->R3->desk');
  assert.equal(cascade.feasible, false);
  assert.match(cascade.reasons[0].detail, /接不上/);

  assert.deepEqual(find('wall-A', 'wall-A->R1->desk').uplinkSlots, [0, 1]);
  assert.deepEqual(find('wall-A', 'wall-A->R1->desk').downlinkSlots, [3, 4]);
  assert.deepEqual(find('wall-A', 'wall-A->R2->desk').uplinkSlots, [0, 2]);
  assert.deepEqual(find('wall-A', 'wall-A->R2->desk').downlinkSlots, [3, 4]);
  assert.deepEqual(find('wall-A', 'wall-A->R3->desk').uplinkSlots, [0, 1]);
  assert.deepEqual(find('wall-A', 'wall-A->R3->desk').downlinkSlots, [2, 4]);
  assert.deepEqual(find('wall-C', 'wall-C->R3->desk').uplinkSlots, [0, 1]);
  assert.deepEqual(find('wall-C', 'wall-C->R3->desk').downlinkSlots, [2, 4]);
  assert.deepEqual(find('wall-C', 'wall-C->R4->desk').uplinkSlots, [2, 3]);
  assert.deepEqual(find('wall-C', 'wall-C->R4->desk').downlinkSlots, [1, 4]);

  // 回传末跳必须落在探头约定监听时隙
  for (const term of ['wall-A', 'wall-B', 'wall-C']) {
    const awake = new Set(svc.db.terminals.get(term).awake);
    for (const p of paths[term]) {
      if (!p.feasible) continue;
      assert.ok(awake.has(p.downlinkSlots.at(-1)), `${term} 回传末时隙 ${p.downlinkSlots.at(-1)} 不在唤醒表`);
    }
  }
});

test('电量预算与款式：只有 R3 有余量承接新增往返，旧款只支持整轮', () => {
  const cap = newService().analysis().capacity;
  assert.equal(cap.R3.spare, 3);
  assert.equal(cap.R3.canHostExtraRoundTrip, true);
  for (const id of ['R1', 'R2', 'R4']) {
    assert.equal(cap[id].canHostExtraRoundTrip, false, `${id} 余量 ${cap[id].spare} 不应能承接新增往返`);
    assert.ok(cap[id].spare < 2);
  }
  assert.equal(cap.R1.generation, 'legacy');
  assert.equal(cap.R4.generation, 'legacy');
  assert.equal(cap.R2.generation, 'slot');
  assert.equal(cap.R3.generation, 'slot');
  assert.deepEqual(cap.R3.wakeSlots, [0, 1, 2, 3, 4]);
});

test('配额采纳与证据纪律：active 才采用，迟到旧段不补齐历史轮次', () => {
  const svc = newService();
  const a = svc.analysis();
  const alloc = Object.fromEntries(a.allocations.map((x) => [x.id, x]));
  assert.equal(alloc['w-b'].adoption, 'active-adopted');
  assert.deepEqual(alloc['w-b'].slots, [0, 1, 2, 4]);
  assert.equal(alloc['w-a'].adoption, 'staged-withdrawn');
  assert.equal(alloc['w-c'].adoption, 'staged-pending');
  assert.equal(alloc['w-d'].adoption, 'withdraw-event');

  const oldRadio = a.radioEvidence.find((r) => r.boot === 'r1-old');
  assert.equal(oldRadio.validAtMeasurement, true);
  assert.equal(oldRadio.staleOldGenerationArrival, true);
  assert.equal(oldRadio.evidencesRound, 12);
  const newRadio = a.radioEvidence.find((r) => r.boot === 'r1-new');
  assert.equal(newRadio.validAtMeasurement, true);
  assert.equal(newRadio.round, 17);

  assert.equal(ledgerAt(svc, 'wall-A', 14).status, 'visit-confirmed');
  assert.equal(ledgerAt(svc, 'wall-A', 14).observed, true);
  for (const round of [15, 16]) {
    const l = ledgerAt(svc, 'wall-A', round);
    assert.equal(l.observed, false);
    assert.equal(l.evidenceGap, true);
    assert.equal(l.radioFact, null, `迟到旧 radio 不得覆盖 wall-A 第 ${round} 轮`);
  }
  for (const round of [14, 15, 16, 17]) {
    assert.equal(ledgerAt(svc, 'wall-C', round).observed, false);
  }
});

test('推荐计划：两层竞争下每个测点轮次都有机会，且不违反人力/电量/时隙约束', () => {
  const svc = newService();
  const plan = svc.plan;
  assert.equal(plan.feasible, true);

  const ids = new Set(plan.assignments.map((a) => a.id));
  assert.ok(ids.has('asn-H7-r16-wall-A'));
  assert.ok(ids.has('asn-H9-r15-wall-C'));
  assert.ok(ids.has('asn-H9-r17-wall-C'));
  // H7 第 14 轮已被种子巡检事实占用（wall-A 到场），计划不再重复派
  assert.ok(!plan.assignments.some((a) => a.worker === 'H7' && a.round === 14));

  // 同一巡检员每轮至多一个现场点（含已发生事实的推断到场）
  const busy = new Set();
  for (const v of plan.factVisits) {
    assert.ok(v.worker, '种子巡检应能推断到场巡检员');
    const k = `${v.worker}@${v.round}`;
    assert.ok(!busy.has(k), `事实重复占用 ${k}`);
    busy.add(k);
  }
  for (const a of plan.assignments) {
    const k = `${a.worker}@${a.round}`;
    assert.ok(!busy.has(k), `巡检员冲突 ${k}（${a.terminal}）`);
    busy.add(k);
  }

  const batches = Object.fromEntries(plan.batches.map((b) => [b.id, b]));
  assert.equal(batches['bat-R3-r15-wall-A'].relay, 'R3');
  assert.deepEqual(batches['bat-R3-r15-wall-A'].slots, [0, 1, 2, 4]);
  assert.equal(batches['bat-R3-r16-wall-C'].relay, 'R3');
  assert.deepEqual(batches['bat-R3-r16-wall-C'].slots, [0, 1, 2, 4]);
  assert.equal(batches['bat-R4-r14-wall-C'].chargeTo, 'committed-baseline');
  // R2 余量不足，计划不得把新增接力批派发给他
  assert.ok(!plan.batches.some((b) => b.relay === 'R2' && b.chargeTo === 'spare'));
  // R3 同一轮内时隙不重叠（A15/C16 在不同轮）
  const slotUse = new Map();
  for (const b of plan.batches) {
    const k = `${b.relay}@${b.round}`;
    const set = slotUse.get(k) || new Set();
    for (const s of b.slots || []) {
      assert.ok(!set.has(s), `${k} 时隙 ${s} 被两个批次占用`);
      set.add(s);
    }
    slotUse.set(k, set);
  }

  const ts = plan.scheduleProposals.find((s) => s.ticketId === 'm14');
  assert.equal(ts.proposedPowerOffRound, 15);
  assert.equal(ts.proposedBatteryReplacedRound, 17);
  assert.equal(ts.newBoot, 'r4-new');

  assert.ok(plan.pendingConfigs.some((c) => c.type === 'create-allocation' && c.relay === 'R3' && c.round === 15));
  assert.ok(plan.pendingConfigs.some((c) => c.type === 'reconcile-wire' && c.allocationId === 'w-c'));
  assert.ok(plan.notes.some((n) => n.includes('级联') && n.includes('接不上')));

  // 每个尚无事实的需要轮次都必须有安排（机会不丢失）
  const covered = new Set([
    ...plan.assignments.map((a) => `${a.terminal}@${a.round}`),
    ...plan.batches.map((b) => `${b.terminal}@${b.round}`),
  ]);
  for (const l of svc.ledger()) {
    if (!l.observed) assert.ok(covered.has(`${l.terminal}@${l.round}`), `缺少安排: ${l.terminal}@${l.round}`);
  }
});

test('现场办理 m14 全流程、证据逐点闭合，竞争单延时不改已履行巡检', () => {
  const svc = newService();

  // H7 第 16 轮 wall-A 巡检实际履行（现场确认来件）
  svc.submitRoundCheck({ kind: 'visit', terminal: 'wall-A', round: 16, worker: 'H7' });
  assert.equal(svc.db.assignments.get('asn-H7-r16-wall-A').status, 'confirmed');
  assert.ok(svc.handheldView('H7').tasks.some((t) => t.id === 'asn-H7-r16-wall-A' && t.status === 'confirmed'));

  // m14：下电 -> 回装 -> 新段往返验证
  let r = svc.appendMaintenanceEvent('m14', 'power-off', { round: 15 });
  assert.equal(r.ticket.state, 'powered-off');
  r = svc.appendMaintenanceEvent('m14', 'battery-replaced', { round: 17 });
  assert.equal(r.ticket.state, 'replaced');
  assert.equal(r.ticket.lastReplaced.boot, 'r4-new');
  const rc = svc.submitRoundCheck({ kind: 'radio', terminal: 'wall-C', round: 18, relay: 'R4', boot: 'r4-new', arrivedRound: 18 });
  assert.equal(rc.duplicate, false);
  assert.equal(svc.ticketView('m14').newBootVerified, true);
  const closure = svc.db.batchPlans.get('bat-R4-r18-wall-C-verify');
  assert.ok(closure);
  assert.equal(closure.status, 'verified');

  // 另一个楼层的竞争维护单登记（R2，窗口 16-19），其排程变化不得改动 H7 已履行巡检
  svc.createTicket({ id: 'm20', relay: 'R2', rounds: [16, 19] });
  svc.regeneratePlan();
  assert.equal(svc.db.assignments.get('asn-H7-r16-wall-A').status, 'confirmed');
  assert.ok(svc.handheldView('H7').tasks.some((t) => t.id === 'asn-H7-r16-wall-A'));
  // H9 第 15 轮安排保持原样（其中一份单延时不自动改变另一份已登记/履行的巡检）
  assert.equal(svc.db.assignments.get('asn-H9-r15-wall-C').status, 'planned');

  // 幂等
  assert.equal(svc.submitRoundCheck({ kind: 'radio', terminal: 'wall-C', round: 18, relay: 'R4', boot: 'r4-new', arrivedRound: 18 }).duplicate, true);
  // 入参校验
  assert.throws(() => svc.createTicket({ relay: 'NOPE', rounds: [1, 2] }), /未知中继/);
  assert.throws(() => svc.createTicket({ relay: 'R3', rounds: [5, 2] }), /起点/);

  // 重开巡检：wall-A 第 15 轮没有可承接的 north 人力 -> 明确无人力，保留缺口
  const roA = svc.reopenInspection({ terminal: 'wall-A', rounds: [15], reason: '旧段迟到，补巡' });
  assert.equal(roA.feasible, false);
  assert.equal(roA.assignments[0].status, 'unassigned');
  // wall-C 第 15 轮 H9 已在计划中 -> 不得重复派人
  const roC = svc.reopenInspection({ terminal: 'wall-C', rounds: [15] });
  assert.equal(roC.assignments[0].worker, null);

  // 配额/中继配置视图：旧款 R4 的 slot 局部调整会被拒绝并说明
  svc.ingestPacket({ stream: 'allocationWire', record: { id: 'w-legacy-slot-bad', kind: 'staged', relay: 'R4', boot: 'r4-old', mode: 'slot', round: 16, slots: [0, 1] } }, { source: 'test' });
  const bad = svc.analysis().allocations.find((x) => x.id === 'w-legacy-slot-bad');
  assert.match(bad.capabilityIssue, /旧款/);
  const r3cfg = svc.relayConfigView('R3');
  assert.ok(r3cfg.adoptedConfig.some((a) => a.id === 'w-b'));
  assert.equal(r3cfg.generation, 'slot');
  assert.equal(svc.relayConfigView('R4').generation, 'legacy');
});

test('HTTP 服务：/packets 兼容 device-feed 发送，业务 API 可办理与查询', async (t) => {
  const svc = newService();
  const bus = new DeviceBus(svc);
  svc.bus = bus;
  const server = createHttpServer(svc, bus);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  // 既有发送工具按文件顺序逐条送达 {stream, record}
  await send(fixturePath, 'roundChecks', `${base}/packets`);
  assert.ok(svc.db.streams.roundChecks.some((r) => r.id === 'fixture-rc-c-r18'));
  // 重放基线 maintenance（服务已种子化）不应报错且幂等
  await send(inputPath, 'maintenance', `${base}/packets`);
  assert.equal(svc.db.streams.maintenance.filter((e) => e.id === 'm12').length, 1);

  assert.equal((await (await fetch(`${base}/health`)).json()).ok, true);
  const terminals = await (await fetch(`${base}/api/terminals`)).json();
  assert.ok(terminals.terminals.some((x) => x.terminal === 'wall-A' && x.ledger.length === 3));
  const plan = await (await fetch(`${base}/api/plan`)).json();
  assert.ok(plan.assignments.some((a) => a.id === 'asn-H7-r16-wall-A'));
  const opp = await (await fetch(`${base}/api/opportunities?from=14`)).json();
  assert.ok(opp.items.some((i) => i.id === 'bat-R3-r15-wall-A'));
  const h7 = await (await fetch(`${base}/api/handheld/H7`)).json();
  assert.deepEqual(h7.tasks, []); // 尚未派发 -> 手持机看不到任何巡检

  const created = await fetch(`${base}/api/tickets`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'm-http-1', relay: 'R3', rounds: [20, 22] }),
  });
  assert.equal(created.status, 201);
  const body = await created.json();
  assert.equal(body.id, 'm-http-1');
  const notFound = await fetch(`${base}/api/unknown`);
  assert.equal(notFound.status, 404);

  // 直接 POST 一个来件包也走同一入口
  const posted = await fetch(`${base}/packets`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stream: 'allocationWire', record: { id: 'w-http-new', kind: 'staged', relay: 'R3', boot: 'r3-now', mode: 'slot', round: 20, slots: [0, 1, 2, 4] } }),
  });
  assert.equal(posted.status, 200);
  assert.ok(svc.db.streams.allocationWire.some((r) => r.id === 'w-http-new'));
});

test('两层同时提交竞争工单：排程错峰且共享资源分配仍满足全部观测机会', () => {
  // 只保留两张 request（模拟两层同时登记、尚未办理下电/回装）
  const bothRequested = structuredClone(input);
  bothRequested.maintenance = input.maintenance.filter((e) => e.kind === 'request');
  const svc = new MaintenanceService(bothRequested);
  const plan = svc.plan;
  assert.equal(plan.feasible, true);
  const sp = Object.fromEntries(plan.scheduleProposals.map((s) => [s.ticketId, s]));
  assert.ok(sp.m12 && sp.m14);
  // 错峰节奏与资料历史一致：北 R1 r13 下电/r15 回装；南 R4 r15 下电/r17 回装
  assert.equal(sp.m12.proposedPowerOffRound, 13);
  assert.equal(sp.m12.proposedBatteryReplacedRound, 15);
  assert.equal(sp.m14.proposedPowerOffRound, 15);
  assert.equal(sp.m14.proposedBatteryReplacedRound, 17);
  // 同一轮 R1/R4 换电窗口错开；共享 R3 批次落在不同轮（A15、C16）
  assert.ok(plan.batches.some((b) => b.id === 'bat-R3-r15-wall-A'));
  assert.ok(plan.batches.some((b) => b.id === 'bat-R3-r16-wall-C'));
  // 人力分配不冲突
  const seen = new Set();
  for (const a of plan.assignments) {
    const k = `${a.worker}@${a.round}`;
    assert.ok(!seen.has(k), `巡检员重复占用 ${k}`);
    seen.add(k);
  }
  // 计划覆盖全部未证实需要槽位
  const covered = new Set([...plan.assignments.map((a) => `${a.terminal}@${a.round}`), ...plan.batches.map((b) => `${b.terminal}@${b.round}`)]);
  for (const l of svc.ledger()) if (!l.observed) assert.ok(covered.has(`${l.terminal}@${l.round}`));
});

test('TCP 联调协议：poll 汇入去重，command 派发后手持机只显示实际接到的巡检', async (t) => {
  const peerH7 = await startPeer(t);
  const peerH9 = await startPeer(t);

  const svc = newService();
  const bus = new DeviceBus(svc);
  svc.bus = bus;
  const server = createHttpServer(svc, bus);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  await bus.register({ id: 'handheld:H7', host: '127.0.0.1', port: peerH7.port, role: 'handheld', worker: 'H7' });
  await bus.register({ id: 'handheld:H9', host: '127.0.0.1', port: peerH9.port, role: 'handheld', worker: 'H9' });

  // 经既有 poll 协议读取设备流：基线记录已种子化 -> 全部判重；偏移推进后再读为空
  const sync1 = await bus.syncStream('handheld:H7', 'allocationWire');
  assert.equal(sync1.ingestedCount, 4);
  assert.equal(sync1.duplicates, 4);
  const sync2 = await bus.syncStream('handheld:H7', 'allocationWire');
  assert.equal(sync2.ingestedCount, 0);

  // 服务内派发 -> TCP command -> 替身 transport-ack -> delivered
  const d7 = await svc.dispatchAssignment('asn-H7-r16-wall-A');
  assert.equal(d7.delivered, true);
  const d9 = await svc.dispatchAssignment('asn-H9-r15-wall-C');
  assert.equal(d9.delivered, true);

  // HTTP 派发第三条（H9 第 17 轮）走完整 HTTP->总线->TCP 链路
  const httpDispatch = await fetch(`${base}/api/assignments/asn-H9-r17-wall-C/dispatch`, { method: 'POST' });
  assert.equal(httpDispatch.status, 200);
  const d9b = await httpDispatch.json();
  assert.equal(d9b.delivered, true);

  // 手持机视图隔离：只显示自己实际收到的任务
  const h7 = svc.handheldView('H7');
  const h9 = svc.handheldView('H9');
  assert.equal(h7.tasks.length, 1);
  assert.equal(h7.tasks[0].id, 'asn-H7-r16-wall-A');
  assert.equal(h7.tasks[0].status, 'delivered');
  assert.deepEqual(h9.tasks.map((x) => x.id).sort(), ['asn-H9-r15-wall-C', 'asn-H9-r17-wall-C']);
  const httpH7 = await (await fetch(`${base}/api/handheld/H7`)).json();
  assert.equal(httpH7.tasks.length, 1);
  assert.equal(httpH7.tasks[0].worker, 'H7');

  // 命令字节确实到达对应替身（替身 stdout 记录 received-command）
  await waitFor(() => peerH7.commands.some((c) => c.data?.assignmentId === 'asn-H7-r16-wall-A'));
  await waitFor(() => peerH9.commands.some((c) => c.data?.assignmentId === 'asn-H9-r17-wall-C'));
  assert.ok(peerH7.commands.every((c) => c.data?.worker === 'H7'));

  // 中继配置查询反映 active 配额
  const cfg = await (await fetch(`${base}/api/relays/R3/config`)).json();
  assert.ok(cfg.adoptedConfig.some((a) => a.id === 'w-b'));

  bus.closeAll();
});

function waitFor(predicate, timeoutMs = 4000, intervalMs = 20) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        if (predicate()) return resolve();
      } catch { /* ignore */ }
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor 超时'));
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}
