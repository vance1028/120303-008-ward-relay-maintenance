// 维护接入服务的核心状态与业务办理：
//  - 沿用 {stream, record} 中心来件协议（HTTP /packets 与 TCP 轮询同路进入 ingestPacket）
//  - 来件按数据流文件顺序保留；相同内容/身份去重，重复送达不产生重复业务
//  - 现场可办理：新预约、下电、回装、现场确认(visit)、接续验证(radio)、重开巡检、派发
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { analyze, buildLedger } from './engine.mjs';
import { buildPlan } from './planner.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_INPUT = join(HERE, '..', 'inputs.json');

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export class MaintenanceService {
  constructor(input, options = {}) {
    this.input = input;
    this.options = options;
    this.db = {
      data: input,
      // 参考集合初始为空：基线资料统一经 _ingestRecord -> _applyReferenceStream 装入，
      // 避免“初始展开 + 来件应用”导致同一条链接/记录重复。
      terminals: new Map(),
      relays: new Map(),
      links: [],
      needs: [],
      visitors: [],
      streams: {},
      assignments: new Map(),
      batchPlans: new Map(),
      inspectionOrders: new Map(),
      peers: new Map(),
      commands: [],
      ingested: [],
    };
    this.fingerprints = new Set();
    this.clockRound = options.clockRound ?? null;
    this.plan = null;
    this.bus = null; // DeviceBus 由 server 注入
    // 基线资料作为已到来件装入（指纹去重，之后 device-feed 重放同一文件不会重复计账）
    for (const stream of ['terminals', 'relays', 'links', 'maintenance', 'roundChecks', 'allocationWire', 'coverageNeed', 'visitors']) {
      const rows = input[stream];
      if (!Array.isArray(rows)) continue;
      this.db.streams[stream] = [];
      for (const record of rows) this._ingestRecord(stream, record, { source: 'seed', silent: true });
    }
    this.regeneratePlan({ persist: true });
  }

  static async fromFile(path = DEFAULT_INPUT, options = {}) {
    const input = JSON.parse(await readFile(path, 'utf8'));
    return new MaintenanceService(input, options);
  }

  fingerprint(stream, record) {
    const identity = record && typeof record === 'object' && !Array.isArray(record) && record.id != null
      ? `id:${record.id}`
      : `hash:${stableStringify(record)}`;
    return `${stream}#${identity}`;
  }

  /** 装入一条来件。返回 {duplicate, seq}。 */
  ingestPacket(packet, meta = {}) {
    if (!packet || typeof packet !== 'object' || Array.isArray(packet)) throw new Error('来件须为 {stream, record} 对象');
    const { stream, record } = packet;
    if (typeof stream !== 'string' || !stream) throw new Error('缺少 stream');
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('record 须为对象');
    return this._ingestRecord(stream, record, meta);
  }

  _ingestRecord(stream, record, meta) {
    const fp = this.fingerprint(stream, record);
    if (this.fingerprints.has(fp)) {
      return { duplicate: true, fingerprint: fp, seq: this.db.ingested.length };
    }
    this.fingerprints.add(fp);
    if (!Array.isArray(this.db.streams[stream])) this.db.streams[stream] = [];
    const seq = this.db.streams[stream].length;
    this.db.streams[stream].push(record);
    this.db.ingested.push({ seq, stream, fingerprint: fp, source: meta.source || 'http', at: new Date().toISOString() });
    this._applyReferenceStream(stream, record);
    this._onDomainRecord(stream, record);
    return { duplicate: false, fingerprint: fp, seq };
  }

  _applyReferenceStream(stream, record) {
    if (stream === 'terminals' && record.id) this.db.terminals.set(record.id, record);
    if (stream === 'relays' && record.id) this.db.relays.set(record.id, { ...(this.db.relays.get(record.id) || {}), ...record });
    if (stream === 'links') this.db.links.push(record);
    if (stream === 'coverageNeed') {
      const idx = this.db.needs.findIndex((n) => n.terminal === record.terminal);
      if (idx >= 0) this.db.needs[idx] = record;
      else this.db.needs.push(record);
    }
    if (stream === 'visitors') {
      const idx = this.db.visitors.findIndex((v) => v.worker === record.worker);
      if (idx >= 0) this.db.visitors[idx] = record;
      else this.db.visitors.push(record);
    }
  }

  _onDomainRecord(stream, record) {
    if (stream === 'roundChecks' && record.kind === 'visit') {
      // 现场确认收取：自动关联同测点同轮次的计划巡检
      for (const a of this.db.assignments.values()) {
        if (a.kind === 'visit' && a.terminal === record.terminal && a.round === record.round && a.status !== 'confirmed') {
          a.status = 'confirmed';
          a.confirmedAt = new Date().toISOString();
          a.checkId = record.id || `${record.terminal}@${record.round}`;
        }
      }
    }
    if (stream === 'allocationWire' && record.kind === 'active') {
      for (const b of this.db.batchPlans.values()) {
        if (b.relay === record.relay && b.round === record.round && b.terminal && (record.slots || []).every((s) => (b.slots || []).includes(s)) === false) {
          // 时隙不完全包含时仍按中继+轮次关联（配额可能是整轮）
        }
        if (b.relay === record.relay && b.round === record.round) {
          b.configState = 'active';
          b.allocationId = record.id;
          if (b.status === 'planned') b.status = 'allocated';
        }
      }
    }
  }

  // ---------- 分析与计划 ----------

  analysis() {
    return analyze(this.db);
  }

  ledger(asOf = this.clockRound) {
    return buildLedger(this.db, this.analysis(), asOf);
  }

  regeneratePlan({ persist = true } = {}) {
    const plan = buildPlan(this.db);
    plan.generatedAt = new Date().toISOString();
    this.plan = plan;
    if (persist) {
      const liveAssignmentIds = new Set();
      for (const a of plan.assignments) {
        liveAssignmentIds.add(a.id);
        const existing = this.db.assignments.get(a.id);
        if (existing) {
          // 保留已派发/已确认状态与送达痕迹
          Object.assign(a, {
            status: existing.status,
            dispatchedAt: existing.dispatchedAt,
            deliveredAt: existing.deliveredAt,
            confirmedAt: existing.confirmedAt,
            commandId: existing.commandId,
            delivery: existing.delivery,
            inspectionOrderId: existing.inspectionOrderId,
          });
        }
        this.db.assignments.set(a.id, a);
      }
      // 新事实使槽位已被覆盖时，旧的纯计划安排标记 superseded；已送达/已确认的真实任务保留。
      for (const [id, a] of this.db.assignments) {
        if (!liveAssignmentIds.has(id) && a.status === 'planned' && !a.inspectionOrderId) a.status = 'superseded';
      }
      const liveBatchIds = new Set();
      const verifiedKeys = new Set(
        this.analysis().radioEvidence.filter((r) => r.validAtMeasurement).map((r) => `${r.terminal}@${r.round}@${r.relay}`),
      );
      for (const b of plan.batches) {
        liveBatchIds.add(b.id);
        const existing = this.db.batchPlans.get(b.id);
        if (existing) {
          b.configState = existing.configState;
          b.allocationId = existing.allocationId;
          b.status = existing.status;
        }
        if (verifiedKeys.has(`${b.terminal}@${b.round}@${b.relay}`)) {
          b.status = 'verified';
          b.verifiedAt = new Date().toISOString();
        }
        this.db.batchPlans.set(b.id, b);
      }
      for (const [id, b] of this.db.batchPlans) {
        if (liveBatchIds.has(id)) continue;
        // 批次已不在新计划中（对应工单已验证闭合等）：若已有匹配 radio 事实则标记 verified，
        // 否则仅把尚未执行的纯计划标记 superseded；active/已派发痕迹保留。
        if (verifiedKeys.has(`${b.terminal}@${b.round}@${b.relay}`)) {
          b.status = 'verified';
          b.verifiedAt = new Date().toISOString();
        } else if (b.status === 'planned') {
          b.status = 'superseded';
        }
      }
    }
    return plan;
  }

  // ---------- 业务办理（现场人员通过 HTTP API / 设备命令办理） ----------

  createTicket({ id, relay, rounds, note } = {}) {
    if (!this.db.relays.has(relay)) throw Object.assign(new Error(`未知中继 ${relay}`), { status: 400 });
    if (!Array.isArray(rounds) || rounds.length !== 2 || !rounds.every(Number.isInteger)) {
      throw Object.assign(new Error('rounds 须为 [起轮, 止轮] 两个整数'), { status: 400 });
    }
    if (rounds[0] > rounds[1]) throw Object.assign(new Error('轮次区间起点不得大于终点'), { status: 400 });
    const ticketId = id || `m-${relay.toLowerCase()}-${Date.now().toString(36)}`;
    if ((this.db.streams.maintenance || []).some((e) => e.id === ticketId)) {
      throw Object.assign(new Error(`工单 ${ticketId} 已存在`), { status: 409 });
    }
    const record = { id: ticketId, kind: 'request', relay, rounds, note: note || undefined };
    this._ingestRecord('maintenance', record, { source: 'api' });
    this.regeneratePlan();
    return this.ticketView(ticketId);
  }

  appendMaintenanceEvent(ticketId, kind, { round, boot } = {}) {
    const ticket = this.ticketById(ticketId);
    if (!Number.isInteger(round)) throw Object.assign(new Error('round 须为整数'), { status: 400 });
    const id = `${ticketId}-${kind}-r${round}`;
    if ((this.db.streams.maintenance || []).some((e) => e.id === id)) {
      return { duplicate: true, ticket: this.ticketView(ticketId) };
    }
    const record = { id, kind, relay: ticket.relay, round };
    if (kind === 'battery-replaced') record.boot = boot || `${ticket.relay.toLowerCase()}-new`;
    if (kind === 'power-off' && boot) record.boot = boot;
    this._ingestRecord('maintenance', record, { source: 'api' });
    this.regeneratePlan();
    return { duplicate: false, event: record, ticket: this.ticketView(ticketId) };
  }

  /** 收取现场确认：visit=人工巡检到场；radio=新代次/路径往返现场验证。 */
  submitRoundCheck({ kind = 'visit', terminal, round, relay, worker, boot, arrivedRound } = {}) {
    if (!this.db.terminals.has(terminal)) throw Object.assign(new Error(`未知测点 ${terminal}`), { status: 400 });
    if (!Number.isInteger(round)) throw Object.assign(new Error('round 须为整数'), { status: 400 });
    if (!['visit', 'radio'].includes(kind)) throw Object.assign(new Error('kind 须为 visit 或 radio'), { status: 400 });
    const inferredRelay = relay || this._primaryRelayFor(terminal);
    const id = `rc-${kind}-${terminal}-r${round}-${boot || worker || 'x'}`;
    if ((this.db.streams.roundChecks || []).some((e) => e.id === id)) {
      return { duplicate: true, check: this.db.streams.roundChecks.find((e) => e.id === id) };
    }
    const record = { id, relay: inferredRelay, terminal, kind, round };
    if (worker) record.worker = worker;
    if (kind === 'radio') {
      if (!boot) throw Object.assign(new Error('radio 验证须带 boot 启动段'), { status: 400 });
      record.boot = boot;
      record.arrivedRound = Number.isInteger(arrivedRound) ? arrivedRound : round;
    }
    this._ingestRecord('roundChecks', record, { source: 'api' });
    this.regeneratePlan();
    return { duplicate: false, check: record, ledger: this.ledger() };
  }

  /** 重开巡检：为指定测点的若干轮次建立巡检单并尝试派给可承接巡检员。 */
  reopenInspection({ terminal, rounds, reason, worker } = {}) {
    if (!this.db.terminals.has(terminal)) throw Object.assign(new Error(`未知测点 ${terminal}`), { status: 400 });
    if (!Array.isArray(rounds) || !rounds.every(Number.isInteger)) throw Object.assign(new Error('rounds 须为整数数组'), { status: 400 });
    const orderId = `ro-${terminal}-${rounds.join('_')}`;
    if (this.db.inspectionOrders.has(orderId)) return { duplicate: true, order: this.db.inspectionOrders.get(orderId) };
    const need = this.db.needs.find((n) => n.terminal === terminal);
    const floor = need?.floor;
    const order = { id: orderId, terminal, floor, rounds, reason: reason || '证据不足，重开现场巡检', status: 'open', createdAt: new Date().toISOString(), assignments: [] };
    this.db.inspectionOrders.set(orderId, order);
    const created = [];
    for (const round of rounds) {
      const eligible = this.db.visitors.filter(
        (w) => w.rounds.includes(round) && (!floor || w.floors.includes(floor)) && (!worker || w.worker === worker),
      );
      // 同一巡检员每轮只到一个点：已计划/已派发/已确认的占用 + 已发生巡检事实的到场人
      const busy = new Set([...this.db.assignments.values()]
        .filter((a) => a.worker && !['superseded', 'cancelled', 'unassigned'].includes(a.status))
        .map((a) => `${a.worker}@${a.round}`));
      for (const v of this.analysis().visits) {
        if (v.worker) busy.add(`${v.worker}@${v.round}`);
      }
      const choice = eligible.find((w) => !busy.has(`${w.worker}@${round}`));
      const aid = `asn-reopen-${orderId}-r${round}`;
      const assignment = {
        id: aid,
        kind: 'visit',
        worker: choice?.worker || null,
        floor,
        terminal,
        round,
        ticketId: null,
        inspectionOrderId: orderId,
        status: choice ? 'planned' : 'unassigned',
        source: 'reopen',
        reason: order.reason,
      };
      this.db.assignments.set(aid, assignment);
      order.assignments.push(aid);
      created.push(assignment);
    }
    this.regeneratePlan();
    return { order, assignments: created, feasible: created.every((a) => a.worker) };
  }

  createAllocation({ id, kind = 'staged', relay, boot, mode, round, slots, prior } = {}) {
    if (!this.db.relays.has(relay)) throw Object.assign(new Error(`未知中继 ${relay}`), { status: 400 });
    if (!Number.isInteger(round)) throw Object.assign(new Error('round 须为整数'), { status: 400 });
    const allocId = id || `w-${relay.toLowerCase()}-r${round}-${Date.now().toString(36)}`;
    if ((this.db.streams.allocationWire || []).some((e) => e.id === allocId)) {
      throw Object.assign(new Error(`配额来件 ${allocId} 已存在`), { status: 409 });
    }
    const record = { id: allocId, kind, relay, boot: boot || this.db.relays.get(relay).boot, mode: mode || (slots ? 'slot' : 'legacy'), round };
    if (Array.isArray(slots)) record.slots = slots;
    if (prior) record.prior = prior;
    this._ingestRecord('allocationWire', record, { source: 'api' });
    this.regeneratePlan();
    return record;
  }

  async dispatchAssignment(assignmentId) {
    const a = this.db.assignments.get(assignmentId);
    if (!a) throw Object.assign(new Error(`未知巡检安排 ${assignmentId}`), { status: 404 });
    if (a.kind !== 'visit') throw Object.assign(new Error('只有现场巡检安排可派发给手持机'), { status: 400 });
    if (a.status === 'confirmed') return { ok: true, already: true, assignment: a };
    const peerId = `handheld:${a.worker}`;
    const busEntry = this.bus?.peers?.get?.(peerId) || null;
    const peer = busEntry?.info || this.db.peers.get(peerId) || null;
    const client = busEntry?.client || peer?.client || null;
    const commandId = `cmd-${a.id}-${this.db.commands.length + 1}`;
    const data = {
      type: 'inspection-assignment',
      assignmentId: a.id,
      worker: a.worker,
      terminal: a.terminal,
      floor: a.floor,
      round: a.round,
      instruction: `请于第 ${a.round} 轮到 ${a.terminal}（${a.floor || ''}病区）现场巡检并回报`,
    };
    a.status = 'dispatched';
    a.dispatchedAt = new Date().toISOString();
    a.commandId = commandId;
    const log = { id: commandId, target: peer?.id || peerId, targetKind: 'handheld', worker: a.worker, data, at: new Date().toISOString(), acked: false };
    this.db.commands.push(log);
    if (client) {
      try {
        const ack = await client.command(commandId, data);
        log.acked = true;
        log.ack = ack;
        a.status = 'delivered'; // transport-ack 仅表示手持机进程收到字节；业务结果仍以来件为准
        a.deliveredAt = new Date().toISOString();
        a.delivery = { transportAck: true, at: a.deliveredAt };
      } catch (err) {
        log.error = String(err.message || err);
        a.status = 'dispatched';
        a.delivery = { transportAck: false, error: log.error };
        return { ok: false, delivered: false, error: log.error, assignment: a };
      }
    } else {
      a.delivery = { transportAck: false, reason: 'no-handheld-peer-registered' };
    }
    return { ok: true, delivered: a.status === 'delivered', assignment: a, command: log };
  }

  /** 手持机查询：只显示实际接到（传输层收讫）的巡检。 */
  handheldView(worker) {
    const tasks = [...this.db.assignments.values()].filter(
      (a) => a.worker === worker && (a.status === 'delivered' || a.status === 'confirmed'),
    );
    return { worker, tasks: tasks.map((a) => ({ ...a })) };
  }

  relayConfigView(relayId) {
    const cap = this.analysis().capacity[relayId];
    if (!cap) throw Object.assign(new Error(`未知中继 ${relayId}`), { status: 404 });
    const allocs = this.analysis().allocations.filter((a) => a.relay === relayId);
    const adopted = allocs.filter((a) => a.adoption === 'active-adopted');
    const pending = allocs.filter((a) => a.adoption === 'staged-pending' || a.adoption === 'staged-withdrawn');
    const batches = [...this.db.batchPlans.values()].filter((b) => b.relay === relayId);
    return {
      relay: relayId,
      boot: cap.currentBoot,
      generation: cap.generation,
      wakeSlots: cap.wakeSlots,
      energy: { budget: cap.budget, committed: cap.committed, spare: cap.spare },
      adoptedConfig: adopted.map((a) => ({ id: a.id, round: a.round, mode: a.mode, slots: a.slots || null, boot: a.boot })),
      pendingWire: pending.map((a) => ({ id: a.id, kind: a.kind, adoption: a.adoption, round: a.round, mode: a.mode, slots: a.slots || null })),
      plannedBatches: batches.map((b) => ({ id: b.id, terminal: b.terminal, round: b.round, kind: b.kind, configState: b.configState, status: b.status, slots: b.slots })),
      note: '只有 active 来件证明该 boot 与 round 开始执行；staged 仅证明排程已发。旧款(legacy)只接受整轮分配，新款 slot 可做不涉及已确认窗口的局部调整。',
    };
  }

  opportunities(asOf = 0) {
    const items = [];
    for (const a of this.db.assignments.values()) {
      if (a.round < asOf) continue;
      if (a.status === 'superseded' || a.status === 'cancelled') continue;
      let readiness = 'planned';
      if (a.status === 'dispatched') readiness = 'awaiting-transport-ack';
      if (a.status === 'delivered') readiness = 'handheld-received-await-confirmation';
      if (a.status === 'confirmed') readiness = 'confirmed';
      if (a.status === 'unassigned') readiness = 'no-worker-capacity';
      items.push({ kind: 'visit', id: a.id, round: a.round, terminal: a.terminal, floor: a.floor, observer: a.worker || null, readiness, assignmentStatus: a.status });
    }
    for (const b of this.db.batchPlans.values()) {
      if (b.round < asOf) continue;
      if (b.status === 'superseded' || b.status === 'cancelled') continue;
      let readiness = 'batch-planned';
      if (b.configState === 'staged') readiness = 'schedule-sent-pending-clock-confirm';
      if (b.configState === 'active') readiness = 'window-active-await-radio-proof';
      if (b.status === 'verified') readiness = 'verified';
      items.push({ kind: b.kind === 'continuation-verification' ? 'radio-verification' : 'radio-batch', id: b.id, round: b.round, terminal: b.terminal, observer: b.relay, readiness, configState: b.configState, slots: b.slots, dependency: b.dependency });
    }
    items.sort((a, b) => a.round - b.round || a.terminal.localeCompare(b.terminal) || a.kind);
    const nextRound = items.find((i) => !['confirmed', 'verified'].includes(i.readiness))?.round ?? null;
    return { asOf, nextRound, items };
  }

  ticketById(id) {
    const t = this.analysis().tickets.find((x) => x.id === id);
    if (!t) throw Object.assign(new Error(`未知工单 ${id}`), { status: 404 });
    return t;
  }

  ticketView(id) {
    const t = this.ticketById(id);
    const ledger = this.ledger();
    const terminals = [...new Set(this.db.links.filter((l) => l.to === t.relay && this.db.terminals.has(l.from)).map((l) => l.from))];
    return {
      ...t,
      affectedTerminals: terminals,
      ledger: ledger.filter((l) => terminals.includes(l.terminal)),
    };
  }

  _primaryRelayFor(terminal) {
    const links = this.db.links.filter((l) => l.from === terminal);
    // 优先取存在换电工单的原中继
    for (const t of this.analysis().tickets) {
      if (links.some((l) => l.to === t.relay)) return t.relay;
    }
    return links[0]?.to || null;
  }

  report({ asOf } = {}) {
    const analysis = this.analysis();
    const ledger = this.ledger(asOf);
    return {
      service: 'ward-relay-maintenance-access',
      generatedAt: new Date().toISOString(),
      clockRound: this.clockRound,
      asOf: asOf ?? this.clockRound,
      summary: {
        terminals: this.db.terminals.size,
        relays: this.db.relays.size,
        tickets: analysis.tickets.length,
        needSlots: ledger.length,
        gaps: ledger.filter((l) => l.status === 'gap').length,
        evidenceGaps: ledger.filter((l) => l.evidenceGap).length,
        observed: ledger.filter((l) => l.observed).length,
        assignments: this.db.assignments.size,
        deliveredAssignments: [...this.db.assignments.values()].filter((a) => a.status === 'delivered' || a.status === 'confirmed').length,
      },
      analysis,
      ledger,
      plan: this.plan,
      opportunities: this.opportunities(asOf ?? 0),
    };
  }
}
