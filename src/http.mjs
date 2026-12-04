// 维护接入服务 HTTP 层。
// 入站协议沿用本地联调约定：POST /packets 收 {stream, record}（tools/device-feed.mjs send 可直接送达）。
// 业务 API 供值班室、维护员与手持机替身办理和查询。
import { createServer } from 'node:http';

const JSON_LIMIT = 4 * 1024 * 1024;

function sendJson(res, status, value, headers = {}) {
  const body = JSON.stringify(value, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', ...headers });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > JSON_LIMIT) throw Object.assign(new Error('请求体过大'), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('请求体须为 JSON'), { status: 400 });
  }
}

const CATALOG = {
  ingestion: [
    'POST /packets            接收 {stream, record} 来件（兼容 /ingest、/api/ingest）',
    'POST /api/peers          注册 TCP 设备替身 {id,role,worker|relay,host,port}',
    'POST /api/peers/:id/sync {stream} 经既有 poll 协议拉取设备流并入账',
  ],
  dispatch: [
    'POST /api/tickets                          开立换电安排 {id?,relay,rounds:[lo,hi]}',
    'POST /api/tickets/:id/power-off            办理下电 {round}',
    'POST /api/tickets/:id/battery-replaced     办理回装 {round,boot?}',
    'POST /api/round-checks                     收取现场确认 {kind:visit|radio,...}',
    'POST /api/inspections/reopen                重开巡检 {terminal,rounds,reason?}',
    'POST /api/allocations                      登记配额来件 {kind,relay,round,mode,slots?}',
    'POST /api/assignments/:id/dispatch          把巡检派发给对应手持机（TCP command）',
    'POST /api/assignments/:id/confirm          手持机/现场确认某条巡检完成',
  ],
  query: [
    'GET /api/analysis        路径时隙可行性、电量、配额采纳、证据核对',
    'GET /api/ledger?asOf=N   每个测点每轮的逐点台账',
    'GET /api/plan            推荐往返批次与到场安排（含待确认配置依赖）',
    'POST /api/plan/generate  重新生成计划',
    'GET /api/terminals       每测点下一次可核实状态',
    'GET /api/opportunities?from=N  中心手上可兑现的下一轮机会',
    'GET /api/handheld/:worker      手持机只显示实际接到的巡检',
    'GET /api/relays/:id/config     每个中继实际采用的配置',
    'GET /api/tickets /api/inspections /api/allocations /api/events /api/report',
  ],
};

function terminalView(service, id, asOf) {
  const ledger = service.ledger(asOf).filter((l) => l.terminal === id);
  const opps = service.opportunities(asOf ?? 0).items.filter((i) => i.terminal === id);
  const next = opps.find((i) => !['confirmed', 'verified'].includes(i.readiness)) || null;
  const facts = service.analysis().radioEvidence.filter((r) => r.terminal === id && r.validAtMeasurement);
  const latestVerify = facts.sort((a, b) => b.round - a.round)[0] || null;
  return {
    terminal: id,
    awake: service.db.terminals.get(id)?.awake || null,
    ledger,
    nextVerifiable: next
      ? { round: next.round, mode: next.kind, observer: next.observer, readiness: next.readiness, ref: next.id }
      : latestVerify
        ? { round: latestVerify.round, mode: 'radio-verified', observer: latestVerify.relay, readiness: 'verified', boot: latestVerify.boot }
        : null,
    latestValidRadio: latestVerify,
  };
}

function renderDashboard(service) {
  const report = service.report();
  const rows = report.ledger
    .map((l) => {
      const color = {
        'visit-confirmed': '#1a7f37',
        'radio-verified': '#1a7f37',
        'radio-window-active': '#9a6700',
        'patrol-delivered': '#0969da',
        'arranged-pending': '#0969da',
        gap: '#cf222e',
      }[l.status] || '#57606a';
      return `<tr><td>${l.terminal}</td><td>${l.floor || ''}</td><td>${l.round}</td>
        <td style="color:${color};font-weight:600">${l.status}${l.evidenceGap ? ' <span title="该轮尚无设备证据，时段保留">⚠证据缺口</span>' : ''}</td>
        <td>${l.visitFacts.map((v) => `巡检@${v.round}${v.worker ? '(' + v.worker + ')' : ''}`).join('；') || '—'}</td>
        <td>${l.radioFact ? `radio ${l.radioFact.relay}/${l.radioFact.boot} r${l.radioFact.round}${l.radioFact.staleOldGenerationArrival ? '（旧段迟到）' : ''}` : '—'}</td></tr>`;
    })
    .join('');
  const planItems = [
    ...service.plan.assignments.map((a) => `<li>到场安排：<b>${a.worker}</b> 第 ${a.round} 轮 → ${a.terminal}（${a.floor}）[${a.status}]</li>`),
    ...service.plan.batches.map((b) => `<li>往返批次：<b>${b.relay}</b> 第 ${b.round} 轮 → ${b.terminal}，时隙 [${(b.slots || []).join(',')}]，${b.configState}${b.kind === 'continuation-verification' ? '（新段验证）' : ''}</li>`),
  ].join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>病区中继换电维护接入</title>
<style>body{font:14px/1.6 system-ui,"Microsoft YaHei",sans-serif;margin:24px;color:#1f2328}h1{font-size:20px}table{border-collapse:collapse;margin:12px 0}td,th{border:1px solid #d0d7de;padding:4px 10px;text-align:left}code{background:#f6f8fa;padding:1px 5px;border-radius:4px}ul{max-width:980px}a{color:#0969da}</style></head>
<body><h1>病房无线中继换电 · 维护接入服务</h1>
<p>Node.js 维护接入服务（中心侧）。API 目录见 <a href="/api/catalog">/api/catalog</a>，完整报告 <a href="/api/report">/api/report</a>，计划 <a href="/api/plan">/api/plan</a>。</p>
<p>台账：${report.summary.observed}/${report.summary.needSlots} 个测点轮次已有该轮事实；证据缺口时段 ${report.summary.evidenceGaps}（保留不回填）；无安排缺口 ${report.summary.gaps}；巡检安排 ${report.summary.assignments}（已送达手持机 ${report.summary.deliveredAssignments}）。</p>
<table><thead><tr><th>测点</th><th>楼层</th><th>轮次</th><th>状态</th><th>人工巡检事实</th><th>无线电事实</th></tr></thead><tbody>${rows}</tbody></table>
<h2>推荐安排</h2><ul>${planItems || '<li>无</li>'}</ul>
<h2>待确认配置与约束</h2><ul>${service.plan.pendingConfigs.slice(0, 14).map((c) => `<li><code>${c.type}</code> ${c.title || c.note || c.issue || c.recommendation || c.label || JSON.stringify(c).slice(0, 160)}</li>`).join('')}</ul>
</body></html>`;
}

export function createApp(service, bus) {
  return async function app(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const query = url.searchParams;
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' });
        return res.end();
      }
      if (req.method === 'GET' && pathname === '/') return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }) && res.end(renderDashboard(service));
      if (req.method === 'GET' && pathname === '/health') return sendJson(res, 200, { ok: true, service: 'ward-relay-maintenance-access', clockRound: service.clockRound });
      if (req.method === 'GET' && pathname === '/api/catalog') return sendJson(res, 200, CATALOG);

      // ---- 来件接入（device-feed 协议） ----
      if (req.method === 'POST' && ['/packets', '/ingest', '/api/ingest'].includes(pathname)) {
        const body = await readBody(req);
        const packets = Array.isArray(body?.packets) ? body.packets : [body];
        const results = [];
        for (const packet of packets) results.push(service.ingestPacket(packet, { source: 'http' }));
        service.regeneratePlan({ persist: true });
        return sendJson(res, 200, { ok: true, results });
      }

      // ---- 查询 ----
      if (req.method === 'GET' && pathname === '/api/report') {
        const asOf = query.has('asOf') ? Number(query.get('asOf')) : undefined;
        return sendJson(res, 200, service.report({ asOf }));
      }
      if (req.method === 'GET' && pathname === '/api/analysis') return sendJson(res, 200, service.analysis());
      if (req.method === 'GET' && pathname === '/api/ledger') {
        const asOf = query.has('asOf') ? Number(query.get('asOf')) : service.clockRound;
        return sendJson(res, 200, { ledger: service.ledger(asOf) });
      }
      if (req.method === 'GET' && pathname === '/api/plan') return sendJson(res, 200, service.plan);
      if (req.method === 'POST' && pathname === '/api/plan/generate') {
        await readBody(req).catch(() => ({}));
        return sendJson(res, 200, service.regeneratePlan({ persist: true }));
      }
      if (req.method === 'GET' && pathname === '/api/terminals') {
        const asOf = query.has('asOf') ? Number(query.get('asOf')) : service.clockRound;
        return sendJson(res, 200, { terminals: [...service.db.terminals.keys()].map((id) => terminalView(service, id, asOf)) });
      }
      let m = pathname.match(/^\/api\/terminals\/([^/]+)$/);
      if (req.method === 'GET' && m) return sendJson(res, 200, terminalView(service, decodeURIComponent(m[1]), query.has('asOf') ? Number(query.get('asOf')) : service.clockRound));
      if (req.method === 'GET' && pathname === '/api/opportunities') {
        const from = Number(query.get('from') || 0);
        return sendJson(res, 200, service.opportunities(from));
      }
      m = pathname.match(/^\/api\/handheld\/([^/]+)$/);
      if (req.method === 'GET' && m) return sendJson(res, 200, service.handheldView(decodeURIComponent(m[1])));
      if (req.method === 'GET' && pathname === '/api/tickets') return sendJson(res, 200, { tickets: service.analysis().tickets.map((t) => service.ticketView(t.id)) });
      m = pathname.match(/^\/api\/tickets\/([^/]+)$/);
      if (req.method === 'GET' && m) return sendJson(res, 200, service.ticketView(decodeURIComponent(m[1])));
      if (req.method === 'GET' && pathname === '/api/inspections') {
        return sendJson(res, 200, {
          orders: [...service.db.inspectionOrders.values()],
          visits: service.analysis().visits,
          assignments: [...service.db.assignments.values()].filter((a) => a.kind === 'visit'),
        });
      }
      if (req.method === 'GET' && pathname === '/api/relays') return sendJson(res, 200, { relays: Object.values(service.analysis().capacity).map((c) => service.relayConfigView(c.id)) });
      m = pathname.match(/^\/api\/relays\/([^/]+)\/config$/);
      if (req.method === 'GET' && m) return sendJson(res, 200, service.relayConfigView(decodeURIComponent(m[1])));
      if (req.method === 'GET' && pathname === '/api/allocations') return sendJson(res, 200, { allocations: service.analysis().allocations });
      if (req.method === 'GET' && pathname === '/api/peers') {
        return sendJson(res, 200, { peers: [...service.db.peers.values()] });
      }
      if (req.method === 'GET' && pathname === '/api/events') return sendJson(res, 200, { events: service.db.ingested, commands: service.db.commands });

      // ---- 办理动作 ----
      if (req.method === 'POST' && pathname === '/api/tickets') {
        const body = await readBody(req);
        return sendJson(res, 201, service.createTicket(body));
      }
      m = pathname.match(/^\/api\/tickets\/([^/]+)\/(power-off|battery-replaced|event)$/);
      if (req.method === 'POST' && m) {
        const body = await readBody(req);
        const kind = m[2] === 'power-off' ? 'power-off' : m[2] === 'battery-replaced' ? 'battery-replaced' : body.kind;
        if (!['power-off', 'battery-replaced'].includes(kind)) throw Object.assign(new Error('event.kind 须为 power-off 或 battery-replaced'), { status: 400 });
        return sendJson(res, 201, service.appendMaintenanceEvent(decodeURIComponent(m[1]), kind, body));
      }
      if (req.method === 'POST' && pathname === '/api/round-checks') {
        const body = await readBody(req);
        return sendJson(res, 201, service.submitRoundCheck(body));
      }
      if (req.method === 'POST' && pathname === '/api/inspections/reopen') {
        const body = await readBody(req);
        return sendJson(res, 201, service.reopenInspection(body));
      }
      if (req.method === 'POST' && pathname === '/api/allocations') {
        const body = await readBody(req);
        return sendJson(res, 201, service.createAllocation(body));
      }
      m = pathname.match(/^\/api\/assignments\/([^/]+)\/dispatch$/);
      if (req.method === 'POST' && m) {
        await readBody(req).catch(() => ({}));
        return sendJson(res, 200, await service.dispatchAssignment(decodeURIComponent(m[1])));
      }
      m = pathname.match(/^\/api\/assignments\/([^/]+)\/confirm$/);
      if (req.method === 'POST' && m) {
        const body = await readBody(req);
        const a = service.db.assignments.get(decodeURIComponent(m[1]));
        if (!a) throw Object.assign(new Error('未知安排'), { status: 404 });
        const result = service.submitRoundCheck({ kind: 'visit', terminal: a.terminal, round: a.round, worker: a.worker, relay: body.relay });
        return sendJson(res, 200, { ok: true, assignment: service.db.assignments.get(a.id), check: result.check });
      }
      if (req.method === 'POST' && pathname === '/api/peers') {
        const body = await readBody(req);
        if (!bus) throw Object.assign(new Error('设备总线未启用'), { status: 500 });
        const info = await bus.register(body);
        service.bus = bus;
        return sendJson(res, 201, info);
      }
      m = pathname.match(/^\/api\/peers\/([^/]+)\/sync$/);
      if (req.method === 'POST' && m) {
        const body = await readBody(req);
        if (!bus) throw Object.assign(new Error('设备总线未启用'), { status: 500 });
        return sendJson(res, 200, await bus.syncStream(decodeURIComponent(m[1]), body.stream || 'roundChecks'));
      }

      return sendJson(res, 404, { error: 'not-found', path: pathname, hint: '见 GET /api/catalog' });
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) console.error('[service-error]', err);
      return sendJson(res, status, { error: err.message || String(err) });
    }
  };
}

export function createHttpServer(service, bus) {
  return createServer(createApp(service, bus));
}
