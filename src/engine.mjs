// 病区无线中继换电 —— 纯领域引擎
// 不依赖网络与存储：输入为归一化后的 db，输出可核实的路径、容量、台账与计划。
// 时间模型：一轮(round)含 6 个时隙(slot 0..5)；逐跳转发必须在收到之后，
// 因此同一条转发链上选中的时隙必须严格递增；回程沿路径反向使用 reverse 时隙。

export const SLOT_COUNT = 6;
export const ROUND_TRIP_ENERGY = 2; // 一个测点一次往返在一台中继上：上行 1 单位 + 回传 1 单位

const norm = (v) => (Array.isArray(v) ? v : []);

/** 在每跳允许时隙列表中找一条严格递增的时隙链；返回字典序最小的一条。 */
export function increasingChain(allowedLists) {
  const chosen = [];
  const dfs = (i, prev) => {
    if (i === allowedLists.length) return [...chosen];
    const opts = [...new Set(norm(allowedLists[i]))].filter((s) => Number.isInteger(s)).sort((a, b) => a - b);
    for (const s of opts) {
      if (s > prev) {
        chosen.push(s);
        const rest = dfs(i + 1, s);
        if (rest) return rest;
        chosen.pop();
      }
    }
    return null;
  };
  return dfs(0, -1);
}

/** 找出终端到值班室(desk)的全部简单路径（链接记录方向即 from -> to）。 */
export function enumeratePaths(db, terminalId) {
  const adj = new Map();
  for (const link of db.links) {
    if (!adj.has(link.from)) adj.set(link.from, []);
    adj.get(link.from).push(link);
  }
  const paths = [];
  const walk = (node, usedLinks, linkChain, nodes) => {
    if (node === 'desk') {
      paths.push({ links: [...linkChain], nodes: [...nodes] });
      return;
    }
    if (nodes.length > 6) return;
    for (const link of adj.get(node) || []) {
      if (usedLinks.has(link)) continue;
      usedLinks.add(link);
      linkChain.push(link);
      nodes.push(link.to);
      walk(link.to, usedLinks, linkChain, nodes);
      linkChain.pop();
      nodes.pop();
      usedLinks.delete(link);
    }
  };
  walk(terminalId, new Set(), [], [terminalId]);
  return paths;
}

/**
 * 评估一条路径的往返批次可行性。
 * 返回 { feasible, uplink, downlink, frames, relaySlots, relayCost, boots, reasons }
 */
export function evaluatePath(path, terminal, terminalsById) {
  const awake = new Set(norm(terminal?.awake));
  const links = path.links;
  const reasons = [];

  // 上行：T -> ... -> desk，逐跳使用 link.forward，时隙严格递增；首跳须在终端唤醒时隙。
  const upLists = links.map((l) => [...norm(l.forward)]);
  if (upLists.length) upLists[0] = upLists[0].filter((s) => awake.has(s));
  const uplinkSlots = increasingChain(upLists);
  if (!uplinkSlots) {
    // 给出可读的卡点：定位第一对无法衔接的相邻跳
    for (let i = 0; i < links.length - 1; i++) {
      const a = norm(links[i].forward);
      const b = norm(links[i + 1].forward);
      if (a.length && b.length && Math.min(...a) > Math.max(...b)) {
        reasons.push({
          code: 'uplink-slot-inversion',
          detail: `上行第 ${i + 1} 跳 ${links[i].from}->${links[i].to} 可用时隙 [${a}] 晚于第 ${i + 2} 跳 ${links[i + 1].from}->${links[i + 1].to} 的 [${b}]，发送与转发时间接不上`,
          hops: [links[i].from + '->' + links[i].to, links[i + 1].from + '->' + links[i + 1].to],
          slots: [...a, ...b],
        });
        break;
      }
    }
    if (!reasons.length) reasons.push({ code: 'uplink-no-chain', detail: '上行不存在逐跳递增的时隙链' });
  }

  // 回传：desk -> ... -> T，沿路径反向使用 link.reverse；末跳（到达终端）须在唤醒时隙。
  const downLinks = [...links].reverse();
  const downLists = downLinks.map((l) => [...norm(l.reverse)]);
  if (downLists.length) downLists[downLists.length - 1] = downLists[downLists.length - 1].filter((s) => awake.has(s));
  const downlinkSlots = increasingChain(downLists);
  if (!downlinkSlots) reasons.push({ code: 'downlink-no-chain', detail: '回传不存在逐跳递增的时隙链，或终端不在约定监听时隙' });

  const feasible = Boolean(uplinkSlots && downlinkSlots);
  const frames = [];
  const relaySlots = new Map();
  const addSlot = (relay, slot) => {
    if (!relaySlots.has(relay)) relaySlots.set(relay, new Set());
    relaySlots.get(relay).add(slot);
  };
  const addFrame = (dir, hopIndex, link, slot) => {
    frames.push({ direction: dir, hop: hopIndex + 1, from: link.from, to: link.to, slot });
    for (const ep of [link.from, link.to]) {
      if (ep !== 'desk' && terminalsById && terminalsById.has(ep)) continue;
      if (ep === 'desk') continue;
      addSlot(ep, slot); // 中继端点（含中继-中继链路上的两端中继）
    }
  };
  if (uplinkSlots) links.forEach((l, i) => addFrame('uplink', i, l, uplinkSlots[i]));
  if (downlinkSlots) downLinks.forEach((l, i) => addFrame('downlink', i, l, downlinkSlots[i]));

  const relayIds = [...relaySlots.keys()];
  const relayCost = {};
  for (const rid of relayIds) relayCost[rid] = ROUND_TRIP_ENERGY;
  const boots = [...new Set(links.map((l) => l.boot).filter(Boolean))];

  return {
    nodes: path.nodes,
    links: links.map((l) => ({ from: l.from, to: l.to, boot: l.boot, forward: [...norm(l.forward)], reverse: [...norm(l.reverse)] })),
    feasible,
    uplinkSlots: uplinkSlots || null,
    downlinkSlots: downlinkSlots || null,
    frames,
    relaySlots: Object.fromEntries([...relaySlots.entries()].map(([k, v]) => [k, [...v].sort((a, b) => a - b)])),
    relayIds,
    relayCost,
    boots,
    reasons,
  };
}

/** 某中继在某业务轮次处于哪一个启动段、是否已下电。 */
export function bootAtRound(db, relayId, round) {
  const relay = db.relays.get(relayId);
  let boot = relay?.boot ?? null;
  let down = false;
  const events = (db.streams.maintenance || []).filter((e) => e.relay === relayId);
  const timeline = [
    ...events.filter((e) => e.kind === 'power-off').map((e) => ({ round: e.round, kind: 'power-off', boot: e.boot })),
    ...events.filter((e) => e.kind === 'battery-replaced').map((e) => ({ round: e.round, kind: 'battery-replaced', boot: e.boot })),
  ].sort((a, b) => a.round - b.round);
  for (const ev of timeline) {
    if (Number.isInteger(ev.round) && ev.round <= round) {
      if (ev.kind === 'power-off') down = true;
      if (ev.kind === 'battery-replaced') {
        down = false;
        if (ev.boot) boot = ev.boot;
      }
    }
  }
  return { boot, down };
}

export function relayGeneration(boot) {
  if (typeof boot === 'string' && /(?:^|-)(old|legacy|v1)$/i.test(boot)) return 'legacy';
  return 'slot'; // 新款支持时隙级局部调整
}

/** 由链路时隙推断中继自身可收发的唤醒时隙集合。 */
export function relayWakeSlots(db, relayId) {
  const slots = new Set();
  for (const l of db.links) {
    if (l.from === relayId || l.to === relayId) {
      for (const s of norm(l.forward)) slots.add(s);
      for (const s of norm(l.reverse)) slots.add(s);
    }
  }
  return [...slots].sort((a, b) => a - b);
}

/** 汇总每条终端->desk 路径的评估结果。 */
export function analyzePaths(db) {
  const terminalIds = new Set(db.terminals.keys());
  const byTerminal = {};
  for (const t of db.terminals.values()) {
    const paths = enumeratePaths(db, t.id).map((p) => evaluatePath(p, t, terminalIds));
    // 规范化排序：可行在前，节点少在前
    paths.sort((a, b) => Number(b.feasible) - Number(a.feasible) || a.nodes.length - b.nodes.length);
    byTerminal[t.id] = paths;
  }
  return byTerminal;
}

/** 中继电量账本：预算、工单前已承诺、剩余可用于新增往返。 */
export function analyzeCapacity(db) {
  const out = {};
  for (const r of db.relays.values()) {
    const spare = r.budget - r.committed;
    const bootState = bootAtRound(db, r.id, Number.POSITIVE_INFINITY);
    // 硬件款式由资料中登记的原启动段决定（r1-old/r4-old 为旧款，换电池不改变款式）；
    // 若来件显式给出 generation 则以其为准。
    const generation = r.generation || relayGeneration(r.boot);
    out[r.id] = {
      id: r.id,
      boot: r.boot,
      currentBoot: bootState.boot,
      generation,
      budget: r.budget,
      committed: r.committed,
      spare,
      canHostExtraRoundTrip: spare >= ROUND_TRIP_ENERGY,
      wakeSlots: relayWakeSlots(db, r.id),
    };
  }
  return out;
}

/** 现场来件中的无线电往返事实，逐点核对其所属轮次与启动段。 */
export function analyzeRadioEvidence(db) {
  return (db.streams.roundChecks || [])
    .filter((r) => r.kind === 'radio')
    .map((rec) => {
      const atRound = bootAtRound(db, rec.relay, rec.round);
      const atArrival = Number.isInteger(rec.arrivedRound) ? bootAtRound(db, rec.relay, rec.arrivedRound) : null;
      const validAtMeasurement = atRound.boot === rec.boot && !atRound.down;
      const staleOldGenerationArrival =
        Boolean(atArrival) && atArrival.boot !== rec.boot && rec.boot !== atArrival.boot;
      return {
        ...rec,
        validAtMeasurement,
        bootActiveAtRound: atRound.boot,
        relayDownAtRound: atRound.down,
        bootAtArrival: atArrival?.boot ?? null,
        staleOldGenerationArrival,
        lag: Number.isInteger(rec.arrivedRound) ? rec.arrivedRound - rec.round : null,
        // 该事实只能证明测量轮 rec.round，不能补齐到达轮或今天的连通性
        evidencesRound: rec.round,
      };
    });
}

export function analyzeVisits(db) {
  return (db.streams.roundChecks || [])
    .filter((r) => r.kind === 'visit')
    .map((rec) => ({ ...rec, worker: rec.worker || inferWorker(db, rec) }));
}

/** 为没有署名的巡检记录推断到场巡检员：该轮次、该楼层唯一可承接者。 */
export function inferWorker(db, visitRec) {
  const need = db.needs.find((n) => n.terminal === visitRec.terminal);
  const floor = visitRec.floor || need?.floor;
  const eligible = db.visitors.filter(
    (w) => w.rounds.includes(visitRec.round) && (!floor || w.floors.includes(floor)),
  );
  return eligible.length === 1 ? eligible[0].worker : null;
}

/** 配额来件的生命周期解释：staged 仅证明排程已发；active 才证明 boot+round 开始执行。 */
export function analyzeAllocations(db) {
  const records = db.streams.allocationWire || [];
  const withdrawn = new Set();
  for (const r of records) {
    if (r.kind === 'withdraw' && r.prior) withdrawn.add(r.prior);
  }
  return records.map((rec) => {
    const cap = db.relays.get(rec.relay);
    const gen = relayGeneration(rec.boot || cap?.boot);
    const isWithdrawnTarget = withdrawn.has(rec.id);
    let adoption = 'not-a-config';
    if (rec.kind === 'staged') adoption = isWithdrawnTarget ? 'staged-withdrawn' : 'staged-pending';
    if (rec.kind === 'active') adoption = isWithdrawnTarget ? 'active-withdrawn' : 'active-adopted';
    if (rec.kind === 'withdraw') adoption = 'withdraw-event';
    const slotConflict = [];
    if ((rec.kind === 'slot' || rec.mode === 'slot') && !isWithdrawnTarget && rec.kind !== 'withdraw') {
      for (const other of records) {
        if (other.id === rec.id || other.kind !== 'active' || other.relay !== rec.relay || other.round !== rec.round) continue;
        if (withdrawn.has(other.id)) continue;
        const overlap = norm(other.slots).filter((s) => norm(rec.slots).includes(s));
        if (overlap.length) slotConflict.push({ with: other.id, slots: overlap });
      }
    }
    const capabilityIssue =
      gen === 'legacy' && rec.mode === 'slot'
        ? '旧款中继只支持整轮(legacy)分配，不接受时隙级局部调整'
        : null;
    return { ...rec, generation: gen, adoption, isWithdrawnTarget, slotConflict, capabilityIssue };
  });
}

/** 工单时间线分组。 */
export function analyzeTickets(db) {
  const byRelay = new Map();
  for (const e of db.streams.maintenance || []) {
    if (!e.relay) continue;
    if (!byRelay.has(e.relay)) byRelay.set(e.relay, []);
    byRelay.get(e.relay).push(e);
  }
  const tickets = [];
  for (const [relay, events] of byRelay) {
    const requests = events.filter((e) => e.kind === 'request');
    for (const req of requests) {
      const offs = events.filter((e) => e.kind === 'power-off');
      const ons = events.filter((e) => e.kind === 'battery-replaced');
      const lastOn = ons[ons.length - 1] || null;
      const lastOff = offs[offs.length - 1] || null;
      let state = 'requested';
      if (lastOn) state = 'replaced';
      else if (lastOff) state = 'powered-off';
      tickets.push({
        id: req.id,
        relay,
        rounds: req.rounds,
        state,
        request: req,
        powerOffs: offs,
        replaced: ons,
        lastPowerOff: lastOff,
        lastReplaced: lastOn,
        events,
        // 更换后新启动段是否已有往返验证事实
        newBootVerified: Boolean(
          lastOn &&
            (db.streams.roundChecks || []).some(
              (c) => c.kind === 'radio' && c.relay === relay && c.boot === lastOn.boot && c.round >= lastOn.round && c.arrivedRound === c.round,
            ),
        ),
      });
    }
  }
  return tickets;
}

/** 某中继直接服务的测点（存在 terminal -> relay 链接）。 */
export function terminalsServedByRelay(db, relayId) {
  const ids = new Set();
  for (const l of db.links) if (l.to === relayId && db.terminals.has(l.from)) ids.add(l.from);
  return [...ids];
}

export function analyze(db) {
  const pathsByTerminal = analyzePaths(db);
  const capacity = analyzeCapacity(db);
  const radio = analyzeRadioEvidence(db);
  const visits = analyzeVisits(db);
  const allocations = analyzeAllocations(db);
  const tickets = analyzeTickets(db);
  return {
    pathsByTerminal,
    capacity,
    radioEvidence: radio,
    visits,
    allocations,
    tickets,
    visitors: db.visitors,
    needs: db.needs,
  };
}

/** 计算每个测点每个需要轮次的逐点台账（只认该轮的事实，不用后来连通性补齐）。 */
export function buildLedger(db, analysis, asOfRound = null) {
  const radioByKey = new Map();
  for (const r of analysis.radioEvidence) radioByKey.set(`${r.terminal}@${r.round}`, r);
  const visitsByKey = new Map();
  for (const v of analysis.visits) {
    const k = `${v.terminal}@${v.round}`;
    if (!visitsByKey.has(k)) visitsByKey.set(k, []);
    visitsByKey.get(k).push(v);
  }
  const assignmentsByKey = new Map();
  for (const a of db.assignments.values()) {
    const k = `${a.terminal}@${a.round}`;
    if (!assignmentsByKey.has(k)) assignmentsByKey.set(k, []);
    assignmentsByKey.get(k).push(a);
  }
  const batchesByKey = new Map();
  for (const b of db.batchPlans?.values?.() || []) {
    const k = `${b.terminal}@${b.round}`;
    if (!batchesByKey.has(k)) batchesByKey.set(k, []);
    batchesByKey.get(k).push(b);
  }

  const ledger = [];
  for (const need of db.needs) {
    for (const round of need.rounds) {
      const key = `${need.terminal}@${round}`;
      const visitFacts = visitsByKey.get(key) || [];
      const radioFact = radioByKey.get(key) || null;
      const assigns = assignmentsByKey.get(key) || [];
      const batches = batchesByKey.get(key) || [];
      const allocMatches = [];
      for (const a of analysis.allocations) {
        if (a.round !== round || a.kind === 'withdraw') continue; // 撤回事件不是该轮的配置
        const paths = analysis.pathsByTerminal[need.terminal] || [];
        for (const p of paths) {
          if (!p.feasible || !p.relayIds.includes(a.relay)) continue;
          const needSlots = p.relaySlots[a.relay] || [];
          const covers = a.mode === 'legacy' || needSlots.every((s) => (a.slots || []).includes(s));
          if (covers) {
            allocMatches.push({
              allocationId: a.id, kind: a.kind, adoption: a.adoption, mode: a.mode, relay: a.relay, slots: a.slots || null,
              linkedToBatch: batches.some((b) => b.allocationId === a.id),
            });
          }
        }
      }
      const observed = visitFacts.length > 0 || Boolean(radioFact?.validAtMeasurement);
      const past = Number.isInteger(asOfRound) && round < asOfRound;
      const deliveredVisit = assigns.some((a) => a.kind === 'visit' && (a.status === 'delivered' || a.status === 'confirmed'));
      const activeBatch = batches.some((b) => b.configState === 'active' || b.status === 'active' || b.status === 'verified');
      const linkedActiveAlloc = allocMatches.some((a) => a.adoption === 'active-adopted' && batches.some((b) => b.allocationId === a.allocationId));
      let status;
      if (visitFacts.length) status = 'visit-confirmed';
      else if (radioFact?.validAtMeasurement) status = 'radio-verified';
      else if (deliveredVisit) status = 'patrol-delivered';
      else if (activeBatch || linkedActiveAlloc) status = 'radio-window-active';
      else if (batches.length || assigns.length || allocMatches.some((a) => a.adoption === 'staged-pending')) status = 'arranged-pending';
      else if (allocMatches.some((a) => a.adoption === 'active-adopted')) status = 'radio-window-active';
      else status = 'gap';
      ledger.push({
        terminal: need.terminal,
        floor: need.floor,
        round,
        past,
        status,
        // 证据口径：只有该轮 visit 或有效 radio 才算已核实；计划/配额/送达都只是机会
        observed,
        evidenceGap: !observed,
        gapRetained: !observed, // 缺少设备证据的时段必须保留，不得用后续连通性补齐
        visitFacts,
        radioFact,
        assignments: assigns,
        batches,
        allocationMatches: allocMatches,
      });
    }
  }
  return ledger;
}
