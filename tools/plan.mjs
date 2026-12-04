#!/usr/bin/env node
// 命令行核对报告：node tools/plan.mjs [inputs.json] [--json] [--as-of N]
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MaintenanceService } from '../src/service.mjs';

function line(s = '') {
  console.log(s);
}

function printText(report) {
  const { analysis, ledger, plan } = report;
  line('='.repeat(72));
  line('病区无线中继换电 · 覆盖证明与维护计划（本地联调资料）');
  line('='.repeat(72));

  line('\n【1】往返路径时隙衔接（上行/回传均须逐跳递增，且落在探头唤醒时隙）');
  for (const [term, paths] of Object.entries(analysis.pathsByTerminal)) {
    for (const p of paths) {
      const tag = p.feasible ? '可行' : '不可行';
      const sched = p.feasible
        ? `上行时隙链 [${p.uplinkSlots.join(' -> ')}]；回传时隙链 [${p.downlinkSlots.join(' -> ')}]`
        : p.reasons.map((r) => r.detail).join('；');
      line(`  ${term} -> ${p.nodes.slice(1).join(' -> ')}  [${tag}]  boot={${p.boots.join(',')}}`);
      line(`      ${sched}`);
    }
  }

  line('\n【2】中继电量（一次测点往返在每台中继耗 2 单位：上行/回传各 1）');
  for (const c of Object.values(analysis.capacity)) {
    line(`  ${c.id}: boot=${c.currentBoot}(${c.generation}) 预算 ${c.budget} / 已承诺 ${c.committed} / 余量 ${c.spare} ` +
      `可承接新增往返=${c.canHostExtraRoundTrip ? '是' : '否'}；唤醒时隙 [${c.wakeSlots.join(',')}]`);
  }

  line('\n【3】配额来件采纳（staged 仅证明已发；active 才证明 boot+round 开始执行）');
  for (const a of analysis.allocations) {
    line(`  ${a.id} ${a.kind} -> ${a.adoption} | ${a.relay} boot=${a.boot} mode=${a.mode} round=${a.round}${a.slots ? ` slots=[${a.slots.join(',')}]` : ''}${a.prior ? ` prior=${a.prior}` : ''}` +
      (a.capabilityIssue ? ` | 问题: ${a.capabilityIssue}` : '') + (a.slotConflict.length ? ` | 时隙冲突: ${JSON.stringify(a.slotConflict)}` : ''));
  }

  line('\n【4】逐点台账（只认该轮事实；迟到的旧段确认不补齐历史轮次）');
  for (const l of ledger) {
    const facts = [
      ...l.visitFacts.map((v) => `巡检到场${v.worker ? '(' + v.worker + ')' : ''}`),
      ...(l.radioFact ? [`radio ${l.radioFact.relay}/${l.radioFact.boot}@r${l.radioFact.round}${l.radioFact.staleOldGenerationArrival ? ` 迟到@r${l.radioFact.arrivedRound} 旧段` : ''}${l.radioFact.validAtMeasurement ? ' 有效' : ' 无效'}`] : []),
    ].join('；') || '无该轮证据';
    const gapMark = l.evidenceGap ? '  [证据缺口·保留]' : '';
    line(`  ${l.terminal}(${l.floor || '-'}) 第${l.round}轮: ${l.status}${gapMark}  [${facts}]`);
  }

  line('\n【5】工单状态');
  for (const t of analysis.tickets) {
    line(`  ${t.id} 中继 ${t.relay} 窗口[${t.rounds}] 状态=${t.state} 下电=${t.lastPowerOff ? 'r' + t.lastPowerOff.round : '—'} 回装=${t.lastReplaced ? 'r' + t.lastReplaced.round + '/' + t.lastReplaced.boot : '—'} 新段已验证=${t.newBootVerified ? '是' : '否'}`);
  }

  line('\n【6】推荐安排（预计采用的往返批次 / 到场安排）');
  for (const a of plan.assignments) {
    line(`  到场: ${a.worker} 第${a.round}轮 -> ${a.terminal}(${a.floor})  id=${a.id} 状态=${a.status}`);
  }
  for (const b of plan.batches) {
    line(`  批次: ${b.relay} 第${b.round}轮 -> ${b.terminal} 路径 ${b.pathNodes.join('->')} 时隙R=${JSON.stringify(b.slots)} 计费=${b.chargeTo} 配置=${b.configState} id=${b.id}`);
    line(`        依赖: ${b.dependency}`);
  }
  for (const sp of plan.scheduleProposals) {
    line(`  排程建议: 工单 ${sp.ticketId}(${sp.relay}) 第${sp.proposedPowerOffRound}轮下电 -> 第${sp.proposedBatteryReplacedRound}轮回装 ${sp.newBoot} -> 第${sp.proposedBatteryReplacedRound + 1}轮新段验证`);
  }

  line('\n【7】待确认配置 / 依赖');
  for (const c of plan.pendingConfigs) {
    line(`  - [${c.type}] ${c.title || c.note || c.issue || c.recommendation || ''}`);
    if (c.dependsOn) for (const d of c.dependsOn) line(`      · ${d}`);
    if (c.steps) for (const s of c.steps) line(`      · ${s.label}`);
  }

  line('\n【8】关键结论');
  for (const n of plan.notes) line(`  * ${n}`);
  line('='.repeat(72));
}

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  let asOf;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') continue;
    if (args[i] === '--as-of') {
      asOf = Number(args[++i]);
      continue;
    }
    positional.push(args[i]);
  }
  const file = resolve(positional[0] || new URL('../inputs.json', import.meta.url).pathname);
  const input = JSON.parse(await readFile(file, 'utf8'));
  const service = new MaintenanceService(input);
  const report = service.report({ asOf });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  printText(report);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.stack || err.message);
    process.exitCode = 1;
  });
}
