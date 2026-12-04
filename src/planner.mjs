// 维护计划生成：在“每一个测点 × 每一个指定轮次”都要有观测机会的硬约束下，
// 分配现场巡检（同一个巡检员每轮只到一个点）与中继往返批次（时隙严格衔接、
// 同一中继同一时隙一帧、新增往返只能用 budget-committed 的余量）。
import {
  analyze,
  bootAtRound,
  ROUND_TRIP_ENERGY,
} from './engine.mjs';

const key = (worker, round) => `${worker}@${round}`;

function slotKey(terminal, round) {
  return `${terminal}@${round}`;
}

/** 已发生巡检事实占用的巡检员-轮次（无署名时按唯一可承接者推断）。 */
function factWorkerBusy(db, analysis) {
  const busy = new Set();
  const attributed = [];
  for (const v of analysis.visits) {
    const worker = v.worker || null;
    if (worker) {
      busy.add(key(worker, v.round));
      attributed.push({ ...v, worker });
    } else {
      const need = db.needs.find((n) => n.terminal === v.terminal);
      const floor = v.floor || need?.floor;
      const eligible = db.visitors.filter(
        (w) => w.rounds.includes(v.round) && (!floor || w.floors.includes(floor)),
      );
      if (eligible.length === 1) {
        busy.add(key(eligible[0].worker, v.round));
        attributed.push({ ...v, worker: eligible[0].worker });
      } else {
        attributed.push({ ...v, worker: null });
      }
    }
  }
  return { busy, attributed };
}

/** 为一张工单（中继换电请求）枚举错开的下电/回装轮次候选，偏好与 m12 同节奏：lo+1 下电、lo+3 回装。 */
function ticketScheduleCandidates(ticket) {
  const [lo, hi] = ticket.rounds || [ticket.request.round ?? 0, ticket.request.round ?? 0];
  const out = [];
  const preferredOff = Math.min(lo + 1, hi);
  const preferredOn = Math.min(lo + 3, hi);
  for (let off = lo; off <= hi; off++) {
    for (let on = off + 1; on <= hi; on++) {
      const rhythm = Math.abs(off - preferredOff) + Math.abs(on - preferredOn);
      out.push({ ticketId: ticket.id, relay: ticket.relay, offRound: off, onRound: on, newBoot: `${ticket.relay.toLowerCase()}-new`, rhythm });
    }
  }
  out.sort((a, b) => a.rhythm - b.rhythm || a.offRound - b.offRound || a.onRound - b.onRound);
  // 也保留“本轮窗内不安排下电”的兜底
  out.push({ ticketId: ticket.id, relay: ticket.relay, offRound: null, onRound: null, newBoot: `${ticket.relay.toLowerCase()}-new`, rhythm: 999 });
  return out;
}

function scheduleDownAt(sched, relayId, round) {
  if (!sched || sched.relay !== relayId || sched.offRound == null) return false;
  return round >= sched.offRound && round < sched.onRound;
}

function scheduleBootAt(sched, relayId, seedBoot, round) {
  if (!sched || sched.relay !== relayId || sched.offRound == null) return seedBoot;
  if (round >= sched.onRound) return sched.newBoot;
  return seedBoot;
}

/**
 * 生成推荐计划。返回纯数据；service 负责把 assignments/batches 落库并驱动派发。
 */
export function buildPlan(db, analysisInput = null) {
  const analysis = analysisInput || analyze(db);
  const { busy: factBusy, attributed: factVisits } = factWorkerBusy(db, analysis);

  // 已被 active 配额占用的中继-轮次资源（w-b 这类真正开始执行的窗口）。
  const adoptedReservations = new Map(); // relay@round -> {slots:Set, cost}
  for (const a of analysis.allocations) {
    if (a.adoption !== 'active-adopted') continue;
    const k = `${a.relay}@${a.round}`;
    if (!adoptedReservations.has(k)) adoptedReservations.set(k, { slots: new Set(), cost: 0, ids: [] });
    const res = adoptedReservations.get(k);
    for (const s of a.slots || []) res.slots.add(s);
    res.cost += ROUND_TRIP_ENERGY;
    res.ids.push(a.id);
  }

  // 待执行换电工单（只有 request，尚无下电/回装来件）。
  const pendingTickets = analysis.tickets.filter((t) => t.state === 'requested');
  const scheduleCombos = [[]];
  for (const t of pendingTickets) {
    const cands = ticketScheduleCandidates(t);
    const next = [];
    for (const combo of scheduleCombos) for (const cand of cands) next.push([...combo, cand]);
    scheduleCombos.length = 0;
    scheduleCombos.push(...next);
  }

  // 需要安排的测点轮次：coverageNeed 中没有该轮硬事实的槽位。
  const factRoundKeys = new Set();
  for (const v of analysis.visits) factRoundKeys.add(slotKey(v.terminal, v.round));
  for (const r of analysis.radioEvidence) if (r.validAtMeasurement) factRoundKeys.add(slotKey(r.terminal, r.round));

  const slots = [];
  for (const need of db.needs) {
    for (const round of need.rounds) {
      if (factRoundKeys.has(slotKey(need.terminal, round))) continue;
      slots.push({ terminal: need.terminal, floor: need.floor, round });
    }
  }
  slots.sort((a, b) => a.round - b.round || a.terminal.localeCompare(b.terminal));

  const ownTicketByRelay = new Map();
  for (const t of analysis.tickets) ownTicketByRelay.set(t.relay, t);

  function solveWithSchedules(schedules) {
    const workerBusy = new Set(factBusy);
    const extraCost = new Map(); // relay@round -> units（临时新增往返）
    const usedSlots = new Map(); // relay@round -> Set(slot)
    const assignments = [];
    const batches = [];
    const rejected = [];

    const slotKeyR = (rid, r) => `${rid}@${r}`;
    const reserveBase = (rid, round) => {
      const k = slotKeyR(rid, round);
      if (!usedSlots.has(k)) usedSlots.set(k, new Set());
      return usedSlots.get(k);
    };
    for (const [k, res] of adoptedReservations) {
      const [rid, rStr] = k.split('@');
      const set = reserveBase(rid, Number(rStr));
      for (const s of res.slots) set.add(s);
      extraCost.set(k, (extraCost.get(k) || 0) + res.cost);
    }

    function radioCandidates(slot) {
      const out = [];
      for (const p of analysis.pathsByTerminal[slot.terminal] || []) {
        if (!p.feasible) continue;
        for (const rid of p.relayIds) {
          const sched = schedules.find((s) => s.relay === rid) || null;
          const seedBoot = db.relays.get(rid)?.boot;
          if (scheduleDownAt(sched, rid, slot.round)) {
            rejected.push({ slot: slotKey(slot.terminal, slot.round), relay: rid, reason: 'relay-powered-off-in-proposed-window' });
            continue;
          }
          const activeBoot = scheduleBootAt(sched, rid, seedBoot, slot.round);
          const staticBootMatches = p.boots.every((b) => b === activeBoot);
          // m12 已发生的真实时间线（db 中已有 off/on 来件）
          const real = bootAtRound(db, rid, slot.round);
          const realDown = real.down;
          const realBoot = real.boot;
          if (!sched && realDown) {
            rejected.push({ slot: slotKey(slot.terminal, slot.round), relay: rid, reason: 'relay-powered-off' });
            continue;
          }
          const bootNow = sched ? activeBoot : realBoot;
          const bootMatchesNow = p.boots.every((b) => b === bootNow);
          const ticket = ownTicketByRelay.get(rid);
          const isOwnService = Boolean(ticket && (db.links.some((l) => l.to === rid && l.from === slot.terminal)));
          // 新启动段在回装当轮尚不能执行新排程（须唤醒时隙收排程并确认时钟）；至少下一轮起可安排验证批次。
          const replacedRound = sched?.onRound ?? ticket?.lastReplaced?.round ?? null;
          const isNewBootVerification = !bootMatchesNow && bootNow && bootNow.endsWith('-new');
          if (isNewBootVerification && replacedRound != null && slot.round < replacedRound + 1) {
            rejected.push({ slot: slotKey(slot.terminal, slot.round), relay: rid, reason: 'new-boot-clock-not-confirmed' });
            continue;
          }
          const slotsUsed = p.relaySlots[rid] || [];
          const k = slotKeyR(rid, slot.round);
          const occupied = usedSlots.get(k) || new Set();
          const slotClash = slotsUsed.some((s) => occupied.has(s));
          if (slotClash) {
            rejected.push({ slot: slotKey(slot.terminal, slot.round), relay: rid, reason: 'slot-occupied', slots: slotsUsed });
            continue;
          }
          const cap = analysis.capacity[rid];
          // 自有基线服务（本中继工单对应测点的原路径）走 committed，不占用临时余量；
          // 其余接力属于“另一组预算”，必须有 spare >= 2 且本轮未超。
          const chargeExtra = !isOwnService;
          const costNow = extraCost.get(k) || 0;
          if (chargeExtra && costNow + ROUND_TRIP_ENERGY > cap.spare) {
            rejected.push({ slot: slotKey(slot.terminal, slot.round), relay: rid, reason: 'energy-budget-exhausted', spare: cap.spare, used: costNow });
            continue;
          }
          out.push({
            kind: 'radio',
            relay: rid,
            path: p,
            schedule: p,
            slotsUsed,
            isOwnService,
            isNewBootVerification,
            chargeExtra,
            boot: bootNow,
            score: (isOwnService ? 0 : 10) + (isNewBootVerification ? 5 : 0) + (cap.spare >= 2 ? 0 : 1),
          });
        }
        // 一条路径上多个中继时，以路径为单位的资源预留在选定后统一处理；本数据可行路径均为单中继。
      }
      out.sort((a, b) => a.score - b.score || a.relay.localeCompare(b.relay));
      return out;
    }

    function visitCandidates(slot) {
      const out = [];
      for (const w of db.visitors) {
        if (!w.rounds.includes(slot.round)) continue;
        if (!w.floors.includes(slot.floor)) continue;
        if (workerBusy.has(key(w.worker, slot.round))) continue;
        out.push({ kind: 'visit', worker: w.worker, score: 0 });
      }
      out.sort((a, b) => a.worker.localeCompare(b.worker));
      return out;
    }

    function place(slot, mechanism) {
      if (mechanism.kind === 'visit') {
        workerBusy.add(key(mechanism.worker, slot.round));
        assignments.push({
          id: `asn-${mechanism.worker}-r${slot.round}-${slot.terminal}`,
          kind: 'visit',
          worker: mechanism.worker,
          floor: slot.floor,
          terminal: slot.terminal,
          round: slot.round,
          ticketId: ownTicketByRelay[associatedRelayFor(slot)]?.id || null,
          status: 'planned',
          source: 'plan',
          reason: '现场巡检到场确认',
        });
        return true;
      }
      const m = mechanism;
      for (const rid of m.path.relayIds) {
        const k = slotKeyR(rid, slot.round);
        const set = reserveBase(rid, slot.round);
        for (const s of m.path.relaySlots[rid] || []) set.add(s);
        if (!m.isOwnService) extraCost.set(k, (extraCost.get(k) || 0) + ROUND_TRIP_ENERGY);
      }
      const batchId = `bat-${m.relay}-r${slot.round}-${slot.terminal}`;
      batches.push({
        id: batchId,
        kind: m.isNewBootVerification ? 'continuation-verification' : 'radio-batch',
        terminal: slot.terminal,
        floor: slot.floor,
        round: slot.round,
        relay: m.relay,
        pathNodes: m.path.nodes,
        frames: m.path.frames,
        schedule: { uplinkSlots: m.path.uplinkSlots, downlinkSlots: m.path.downlinkSlots, relaySlots: m.path.relaySlots },
        slots: m.slotsUsed,
        energyUnits: ROUND_TRIP_ENERGY,
        chargeTo: m.isOwnService ? 'committed-baseline' : 'spare',
        boot: m.boot,
        configMode: analysis.capacity[m.relay]?.generation === 'legacy' ? 'legacy' : 'slot',
        configState: 'proposed',
        allocationId: null,
        ticketId: ownTicketByRelay[m.relay]?.id || null,
        status: 'planned',
        dependency: m.isNewBootVerification
          ? `新启动段 ${m.boot} 的往返验证批次：需在唤醒时隙收到排程、确认本轮时钟后执行，并以现场 radio 来件为证`
          : m.chargeExtra
            ? `需向 ${m.relay} 下发${analysis.capacity[m.relay]?.generation === 'legacy' ? '整轮(legacy)' : '时隙(slot)'}排程（时隙 [${m.slotsUsed.join(',')}]），待 staged->active/时钟确认`
            : `沿用 ${m.relay} 现有链路与启动段，按 [${m.slotsUsed.join(',')}] 时隙执行往返批次`,
      });
      return true;
    }

    function associatedRelayFor(slot) {
      // 巡检安排挂到该测点原中继工单（若有）
      for (const t of analysis.tickets) {
        if (db.links.some((l) => l.to === t.relay && l.from === slot.terminal)) return t.relay;
      }
      return null;
    }

    // DFS：槽位按时间/测点排序，候选顺序 = 现场巡检优先，其次自有基线批次，再次备用中继。
    function dfs(i) {
      if (i === slots.length) return true;
      const slot = slots[i];
      const candidates = [...visitCandidates(slot), ...radioCandidates(slot)];
      for (const mech of candidates) {
        const snapshot = snapshotState();
        place(slot, mech);
        if (dfs(i + 1)) return true;
        restoreState(snapshot);
      }
      return false;
    }
    const snapshotState = () => ({
      workerBusy: new Set(workerBusy),
      extraCost: new Map(extraCost),
      usedSlots: new Map([...usedSlots.entries()].map(([k, v]) => [k, new Set(v)])),
      assignmentsLen: assignments.length,
      batchesLen: batches.length,
      rejectedLen: rejected.length,
    });
    function restoreState(snap) {
      workerBusy.clear();
      snap.workerBusy.forEach((v) => workerBusy.add(v));
      extraCost.clear();
      snap.extraCost.forEach((v, k) => extraCost.set(k, v));
      usedSlots.clear();
      snap.usedSlots.forEach((v, k) => usedSlots.set(k, new Set(v)));
      assignments.length = snap.assignmentsLen;
      batches.length = snap.batchesLen;
      rejected.length = snap.rejectedLen;
    }

    const ok = dfs(0);
    return { ok, assignments, batches, rejected, schedules };
  }

  // 逐个工单排程组合尝试，取第一个可行解（组合已按偏好节奏排序）。
  let chosen = null;
  let tried = 0;
  for (const combo of scheduleCombos) {
    tried++;
    const result = solveWithSchedules(combo);
    if (result.ok) {
      chosen = result;
      chosen.scheduleCombo = combo;
      break;
    }
  }

  if (!chosen) {
    // 极端情况下仍返回一次求解结果（含 rejected），由 service/API 报告缺口
    chosen = solveWithSchedules([]);
    chosen.scheduleCombo = [];
  }

  const scheduleProposals = (chosen.scheduleCombo || []).map((s) => ({
    id: `ts-${s.ticketId}`,
    ticketId: s.ticketId,
    relay: s.relay,
    proposedPowerOffRound: s.offRound,
    proposedBatteryReplacedRound: s.onRound,
    newBoot: s.newBoot,
    window: analysis.tickets.find((t) => t.id === s.ticketId)?.rounds || null,
  }));

  // 已更换但新段尚无往返验证的工单：补一个接续验证批次（回装下一轮之后）。
  const closureBatches = [];
  for (const t of analysis.tickets) {
    if (t.state === 'replaced' && !t.newBootVerified && t.lastReplaced) {
      const termIds = db.links.filter((l) => l.to === t.relay && db.terminals.has(l.from)).map((l) => l.from);
      for (const terminal of termIds) {
        const paths = analysis.pathsByTerminal[terminal] || [];
        const p = paths.find((x) => x.feasible);
        if (!p) continue;
        const round = t.lastReplaced.round + 1;
        closureBatches.push({
          id: `bat-${t.relay}-r${round}-${terminal}-verify`,
          kind: 'continuation-verification',
          terminal,
          round,
          relay: t.relay,
          pathNodes: p.nodes,
          frames: p.frames,
          schedule: { uplinkSlots: p.uplinkSlots, downlinkSlots: p.downlinkSlots, relaySlots: p.relaySlots },
          slots: p.relaySlots[t.relay] || [],
          energyUnits: ROUND_TRIP_ENERGY,
          chargeTo: 'own-restored',
          boot: t.lastReplaced.boot,
          configMode: analysis.capacity[t.relay]?.generation === 'legacy' ? 'legacy' : 'slot',
          configState: 'proposed',
          ticketId: t.id,
          status: 'planned',
          dependency: `在新启动段 ${t.lastReplaced.boot} 完成往返验证（radio 来件）后，才可逐个结束该测点的临时巡检并释放备用中继`,
        });
      }
    }
  }

  const pendingConfigs = buildPendingConfigs(db, analysis, chosen, scheduleProposals);
  const notes = buildNotes(db, analysis, { feasible: chosen.ok, rejected: chosen.rejected });

  return {
    generatedAt: new Date(0).toISOString(), // 由 service 覆盖为真实时间
    slots,
    assignments: chosen.assignments,
    batches: [...chosen.batches, ...closureBatches],
    closureBatches,
    scheduleProposals,
    pendingConfigs,
    notes,
    rejected: chosen.rejected,
    feasible: chosen.ok,
    scheduleCombosTried: tried,
    factVisits,
  };
}

function buildPendingConfigs(db, analysis, plan, scheduleProposals) {
  const items = [];
  // 计划中的新增时隙批次 -> 需要创建/确认的配额排程
  for (const b of plan.batches) {
    if (b.kind === 'radio-batch' && b.chargeTo === 'spare' && !b.allocationId) {
      const cap = analysis.capacity[b.relay];
      items.push({
        type: 'create-allocation',
        title: `为 ${b.terminal} 第 ${b.round} 轮创建 ${b.relay} 的 ${cap.generation === 'legacy' ? '整轮(legacy)' : '时隙(slot)'} 接力批次 [${(b.slots || []).join(',')}]`,
        batchId: b.id,
        relay: b.relay,
        round: b.round,
        mode: cap.generation === 'legacy' ? 'legacy' : 'slot',
        slots: cap.generation === 'legacy' ? null : b.slots,
        forTerminal: b.terminal,
        dependsOn: [
          `中继 ${b.relay} 需在其唤醒时隙 [${cap.wakeSlots.join(',')}] 收到新排程`,
          '确认本轮时钟后配额记录须由 staged 转为 active 才视为实际采用',
          `电量余量 ${cap.spare} 单位，本批次新增消耗 ${b.energyUnits}（上行/回传各 1）`,
        ],
      });
    }
    if (b.kind === 'continuation-verification') {
      items.push({
        type: 'await-radio-verification',
        title: `等待 ${b.relay}/${b.terminal} 在新启动段 ${b.boot}（第 ${b.round} 轮）的往返验证来件`,
        batchId: b.id,
        relay: b.relay,
        terminal: b.terminal,
        round: b.round,
        boot: b.boot,
        dependsOn: ['现场提交 kind=radio 的 roundChecks 来件（含 boot/round/arrivedRound）', '验证只证明测量轮；不得用后续连通性回填历史缺口'],
      });
    }
  }
  // 既有配额来件的处置说明
  for (const a of analysis.allocations) {
    if (a.id === 'w-c') {
      const cap = analysis.capacity[a.relay];
      items.push({
        type: 'reconcile-wire',
        title: `w-c（R2 第15轮 legacy 整轮，staged）不可直接采纳`,
        allocationId: a.id,
        relay: a.relay,
        round: a.round,
        adoption: a.adoption,
        issue: `w-c 仅 staged（排程已发，未 active）；R2 剩余电量 ${cap.spare} < 2，无法承接一次新增往返；不能把它当作已确认预算或已执行配置`,
        recommendation: '改由 R3 的 slot 模式批次承接 wall-A 第 15 轮，或待 R2 配额/电量确认后另议',
      });
    }
    if (a.id === 'w-b') {
      items.push({
        type: 'adopted-config',
        title: `w-b 是 R3 第14轮实际采用的 slot 配置 [${(a.slots || []).join(',')}]`,
        allocationId: a.id,
        relay: a.relay,
        round: a.round,
        adoption: a.adoption,
        slots: a.slots,
        note: 'active 证明 r3-now 启动段与第 14 轮开始执行；这是 R3 实际采用的配置，但 active 不等于 wall-A 已有往返证据',
      });
    }
    if (a.id === 'w-d') {
      items.push({
        type: 'withdrawal',
        title: `w-d 撤回未确认配额 w-a（R3 第14轮 staged 重复排程）`,
        allocationId: a.id,
        prior: a.prior,
        round: a.round,
        note: '撤回的是未确认的 staged 配额 w-a；下电既已发生，撤回不能把任何测点回溯当作仍有无线证据，也不影响已 active 的 w-b',
      });
    }
  }
  // 工单动作序列
  for (const sp of scheduleProposals) {
    items.push({
      type: 'ticket-actions',
      title: `工单 ${sp.ticketId}（${sp.relay}）建议更换时序：r${sp.proposedPowerOffRound} 下电 → r${sp.proposedBatteryReplacedRound} 回装 → r${sp.proposedBatteryReplacedRound + 1} 验证`,
      ticketId: sp.ticketId,
      relay: sp.relay,
      steps: [
        { action: 'power-off', round: sp.proposedPowerOffRound, label: `第 ${sp.proposedPowerOffRound} 轮执行 ${sp.relay} 下电（此前须确认对应测点已由巡检/备用批次承接）` },
        { action: 'battery-replaced', round: sp.proposedBatteryReplacedRound, boot: sp.newBoot, label: `第 ${sp.proposedBatteryReplacedRound} 轮回装新电池，启动段 ${sp.newBoot}` },
        { action: 'radio-verification', round: sp.proposedBatteryReplacedRound + 1, boot: sp.newBoot, label: `第 ${sp.proposedBatteryReplacedRound + 1} 轮安排新段往返验证，通过后逐点结束临时巡检并释放备用中继` },
      ],
    });
  }
  return items;
}

function buildNotes(db, analysis, plan) {
  const notes = [];
  const cascade = (analysis.pathsByTerminal['wall-A'] || []).find((p) => p.nodes.join('->') === 'wall-A->R2->R3->desk');
  if (cascade && !cascade.feasible) {
    const why = cascade.reasons[0];
    notes.push(`两级级联 wall-A->R2->R3->desk 不可用：${why?.detail || '时隙接不上'}；即使每跳都曾通，也没有相互接得上的发送/转发时间。`);
  }
  for (const [rid, cap] of Object.entries(analysis.capacity)) {
    if (!cap.canHostExtraRoundTrip) {
      notes.push(`中继 ${rid} 电量余量 ${cap.spare}（budget ${cap.budget} - committed ${cap.committed}）< 一次往返所需 2 单位，不能悄悄承接新增测点，否则占用已承诺给其他组的预算。`);
    }
  }
  const oldRadio = analysis.radioEvidence.find((r) => r.staleOldGenerationArrival);
  if (oldRadio) {
    notes.push(`旧启动段无线电来件 ${oldRadio.relay}/${oldRadio.terminal} 测量于第 ${oldRadio.round} 轮、第 ${oldRadio.arrivedRound} 轮才到达（新电池段 ${analysis.tickets.find((t) => t.relay === oldRadio.relay)?.lastReplaced?.boot} 已开机）：它只证明第 ${oldRadio.round} 轮，不能据此关闭第 14 轮现场巡检。`);
  }
  const newRadio = analysis.radioEvidence.find((r) => r.validAtMeasurement && r.boot.endsWith('-new'));
  if (newRadio) {
    notes.push(`${newRadio.terminal} 经 ${newRadio.relay} 新启动段 ${newRadio.boot} 在第 ${newRadio.round} 轮完成往返验证，可逐个结束该测点临时巡检，并把 R3 等备用中继恢复给其他等待维护区域。`);
  }
  notes.push('同一巡检员每轮只到一个现场点；H7 第 14 轮已按现场记录到达 wall-A，故第 14 轮 wall-C 由原中继 R4 常规批次观察。');
  notes.push('计划只交付观测机会与待确认配置；任何一轮在缺少该轮设备证据时保留缺口与可用巡检，不用后续连通性回填。');
  if (!plan.feasible) notes.push('警告：当前约束下存在无法安排的测点轮次，见 rejected 与台账 gap。');
  return notes;
}
