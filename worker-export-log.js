/*
 * worker-export-log.js — 独立 Worker：刀模导出事件通知 + 每日导出日报
 *
 * 与 diecut-api 完全独立（新建 Worker + 精确路由 /api/export-log），
 * 不动原 worker.js / 不影响 /api/* -> diecut-api。
 *
 * 功能：
 *   A) 导出事件留痕（前端 assets/export.js 每次导出 navigator.sendBeacon）
 *      写入 KV（diecut-export-log）：每条导出事件一条记录 + 累计计数
 *      ⚠️ 2026-10-25 起**不再每次导出都发邮件**，只保留下面的每日汇总日报。
 *         留痕是日报的数据源，任何时候都不能关。
 *
 *   B) 每日日报（Cloudflare Cron 定时触发，UTC 00:00 = 北京时间 08:00）
 *      统计「前一天」的导出数据并汇总成日报邮件发到站长邮箱：
 *      总次数 / 独立 IP 数 / 格式分布 / 热门盒型 Top10 / 全时段分布
 *
 * 部署：node deploy-export-worker.mjs （不走 pre-push 自动部署）
 */

const TARGET_EMAIL = 'baoshenfei@qq.com';
/* 2026-12-02：QQ 把 noreply@057300.xyz 这个发件地址判成临时投递失败
   （E_DELIVERY_FAILED），换成 reports@057300.xyz 同一域名立刻投递成功。
   → 主发件人改用 reports@，noreply@ 留作重试时的备用地址。 */
const FROM_EMAIL = 'reports@057300.xyz';
const FROM_FALLBACK = 'noreply@057300.xyz';

// 是否每次导出都发实时邮件。
// 2026-10-25 起改为「只发每日汇总日报」——每次导出都发会被几十封邮件淹没。
// 改成 true 可临时恢复实时通知（数据仍照常写 KV，日报不受影响）。
const REALTIME_MAIL = false;

// 日报统计口径用的时区偏移（北京时间 UTC+8）
const TZ_OFFSET_MIN = 8 * 60;

/* ==================== 防滥用闸门 ====================
 * KV 免费额度是「**1000 写/天**」——每次导出写 2 个键时，一天只撑得住 500 次导出；
 * 一个 curl 循环几秒钟就能把它打穿，之后**静默丢数据**（catch 兜住不报错），日报变空。
 * 所以这里做三件不需要额外存储的事：
 *   1. 只接受本站页面发来的埋点（浏览器 POST 必带 Sec-Fetch-Site 或 Referer）
 *   2. 负载上限 512 字节、字段白名单（正常一次约 60 字节）
 *   3. **每事件 1 次写**（原来 2 次：事件 + 累计计数），累计数改为日报时合并一次
 * 真正的洪峰拦截放在 Cloudflare 边缘的 Rate Limiting 规则上（见 README/交付说明），
 * Worker 里不做计数器 —— 计数器本身就要写 KV，等于拿被保护的资源去记账。
 */
const MAX_BODY = 512;
const SITE_HOSTS = ['057300.xyz', 'www.057300.xyz'];
const EXPORT_TYPES = ['svg', 'dxf', 'pdf', 'png', 'jpg', 'jpeg', 'glb', 'zip', 'other'];

/**
 * 判断请求是否来自本站页面。
 * 浏览器发起的 POST 一定带 Sec-Fetch-Site（现代浏览器）或 Referer（老浏览器）；
 * 两者都没有 = 十有八九是脚本，直接静默丢弃。
 */
function fromOwnSite(request) {
  const site = request.headers.get('sec-fetch-site');
  if (site) return site === 'same-origin' || site === 'same-site' || site === 'none';
  const ref = request.headers.get('referer') || request.headers.get('origin') || '';
  if (!ref) return false;
  try {
    return SITE_HOSTS.indexOf(new URL(ref).hostname) >= 0;
  } catch (e) {
    return false;
  }
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

/* ==================== 时间工具（全部按北京时间口径） ==================== */

/** 时间戳 → 北京时间的 YYYY-MM-DD */
function bjDateKey(ts) {
  return new Date(ts + TZ_OFFSET_MIN * 60 * 1000).toISOString().slice(0, 10);
}

/** 时间戳 → 北京时间的 HH:MM */
function bjTimeHM(ts) {
  return new Date(ts + TZ_OFFSET_MIN * 60 * 1000).toISOString().slice(11, 16);
}

/** 北京日期字符串 → 该日 [00:00, 次日00:00) 的毫秒区间 */
function bjDayRange(dateKey) {
  const start = Date.parse(dateKey + 'T00:00:00Z') - TZ_OFFSET_MIN * 60 * 1000;
  return { start, end: start + 24 * 3600 * 1000 };
}

/** 北京日期字符串 → 前一天的日期字符串 */
function prevDateKey(dateKey) {
  const { start } = bjDayRange(dateKey);
  return bjDateKey(start - 24 * 3600 * 1000);
}

/* ==================== KV 取数 ==================== */

/** 解析 exp:<ts>:<boxId> 形式的键 */
function parseExpKey(key) {
  if (!key.startsWith('exp:')) return null;
  const rest = key.slice(4);
  const i = rest.indexOf(':');
  if (i < 0) return null;
  const ts = Number(rest.slice(0, i));
  if (!Number.isFinite(ts) || ts <= 0) return null;
  return { ts, boxId: rest.slice(i + 1) };
}

/** 列出全部 exp:* 键（分页游标） */
async function listExpKeys(kv) {
  const out = [];
  let cursor = null;
  do {
    const opts = { prefix: 'exp:', limit: 1000 };
    if (cursor) opts.cursor = cursor;
    const res = await kv.list(opts);
    for (const k of res.keys || []) out.push(k.name);
    cursor = res.list_complete ? null : res.cursor;
  } while (cursor);
  return out;
}

/**
 * 一次扫描 KV，按北京日期分组返回若干天的汇总。
 * 只对命中目标区间的键做 get() 取明细，避免无谓读放大。
 *
 * @param kv       KV namespace
 * @param dateKeys 需要汇总的北京日期数组（按时间先后）
 */
async function summarizeDays(kv, dateKeys) {
  const want = new Map();
  for (const dk of dateKeys) {
    const { start, end } = bjDayRange(dk);
    want.set(dk, { dateKey: dk, start, end, total: 0, byType: {}, byBox: {}, byHour: {}, ips: new Set(), items: [] });
  }

  const keys = await listExpKeys(kv);

  // 全量 key 的 {ts} 列表（用于算累计总数，不再需要每事件写 count 键）
  const allTs = [];

  // 先按时间戳把键分到各天，避免重复 get
  const buckets = new Map();
  for (const key of keys) {
    const meta = parseExpKey(key);
    if (!meta) continue;
    allTs.push({ key, ts: meta.ts });
    const dk = bjDateKey(meta.ts);
    if (!want.has(dk)) continue;
    if (!buckets.has(dk)) buckets.set(dk, []);
    buckets.get(dk).push({ key, ts: meta.ts, keyBoxId: meta.boxId });
  }

  // 逐天读明细并累加
  for (const [dk, list] of buckets) {
    const agg = want.get(dk);
    for (const it of list) {
      let rec = {};
      try {
        rec = JSON.parse((await kv.get(it.key)) || '{}');
      } catch (e) {
        rec = {};
      }
      const boxId = rec.boxId || it.keyBoxId || 'unknown';
      const type = rec.type || 'unknown';
      const ip = rec.ip || '';

      agg.total++;
      agg.byType[type] = (agg.byType[type] || 0) + 1;
      agg.byBox[boxId] = (agg.byBox[boxId] || 0) + 1;
      const h = bjTimeHM(it.ts).slice(0, 2);
      agg.byHour[h] = (agg.byHour[h] || 0) + 1;
      if (ip) agg.ips.add(ip);
      agg.items.push({ ts: it.ts, boxId, type, ip, ua: rec.ua || '' });
    }
  }

  const out = {};
  for (const dk of dateKeys) out[dk] = want.get(dk);
  return { days: out, all: allTs };
}

/**
 * 读取累计计数器。
 * 新格式：`{"n":345,"ts":1730000000000}` —— n = ts 之前的导出总数（水位线）。
 * 旧格式：纯数字（每次都 +1 的老实现），迁移时把水位线当作「此刻」，避免重复计数。
 * @returns {{n:number, ts:number}}
 */
async function readCounter(kv) {
  const raw = await kv.get('count');
  if (!raw) return { n: 0, ts: Date.now() };
  const t = String(raw).trim();
  if (t.charAt(0) === '{') {
    try {
      const j = JSON.parse(t);
      const n = parseInt(j.n, 10);
      const ts = Number(j.ts);
      return { n: Number.isFinite(n) ? n : 0, ts: Number.isFinite(ts) ? ts : Date.now() };
    } catch (e) {
      return { n: 0, ts: Date.now() };
    }
  }
  const n = parseInt(t, 10);
  // 老计数器统计的是「截至此刻」的全部事件，所以水位线只能给 now，否则会把这批 key 再数一遍
  return { n: Number.isFinite(n) ? n : 0, ts: Date.now() };
}

/** 累计总数 = 水位线之前的总数 + 水位线之后还没合并的 key 数 */
function totalFrom(counter, allKeys) {
  let extra = 0;
  for (const k of allKeys) if (k.ts > counter.ts) extra++;
  return counter.n + extra;
}

/* ==================== 发信回执（排障用） ====================
 * 2026-12-01：cron 每天触发成功、手动补发能收到，但有两天的日报没到。
 * 老 send_email(MailChannels) 的 send() 是黑盒，失败只进 console。
 * 这里把每次日报的结果（含 error.code）写进 KV 一个键，供 ?receipt=1 直接读。
 * 1 写/次，沿用现有 KV，不影响 daily=1 的统计口径。
 */
async function writeReceipt(env, r, source) {
  if (!env.EXPORT_LOG) return;
  try {
    await env.EXPORT_LOG.put('report:last', JSON.stringify({
      ts: Date.now(),
      source: source || 'manual',
      ok: !!r.ok,
      date: r.date || null,
      total: r.total || 0,
      error: r.error || null,
      code: r.code || null,
      messageId: r.messageId || null,
      attempts: r.attempts || 1,
      from: r.from || null,
    }));
  } catch (e) {
    console.error('receipt write failed:', (e && e.message) || e);
  }
}

/* ==================== 日报文本 ==================== */

/** 生成日报正文（纯文本） */
function buildDailyText(day, totalAll, prevTotal) {
  const L = [];
  const d = day.dateKey;

  L.push('刀模导出日报');
  L.push('日期：' + d + '（北京时间 00:00-24:00）');
  L.push('');
  L.push('【总览】');
  L.push('  昨日导出次数：' + day.total + ' 次');
  L.push('  独立访客 IP ：' + day.ips.size + ' 个');
  L.push('  累计导出总数：' + totalAll + ' 次');
  if (prevTotal > 0) {
    const delta = day.total - prevTotal;
    L.push('  较前一日     ：' + (delta >= 0 ? '+' : '') + delta + ' 次');
  }
  L.push('');

  // 格式分布
  const typeEntries = Object.entries(day.byType).sort((a, b) => b[1] - a[1]);
  L.push('【导出格式分布】');
  if (!typeEntries.length) {
    L.push('  （无）');
  } else {
    for (const [t, n] of typeEntries) {
      const pct = day.total ? ((n / day.total) * 100).toFixed(1) : '0.0';
      L.push('  ' + String(t).padEnd(6) + ' ' + String(n).padStart(4) + ' 次   ' + pct.padStart(5) + '%');
    }
  }
  L.push('');

  // 热门盒型
  const boxEntries = Object.entries(day.byBox).sort((a, b) => b[1] - a[1]);
  L.push('【热门盒型 Top 10】');
  if (!boxEntries.length) {
    L.push('  （无）');
  } else {
    boxEntries.slice(0, 10).forEach(([b, n], i) => {
      L.push('  ' + String(i + 1).padStart(2) + '. ' + String(b).padEnd(9) + ' ' + String(n).padStart(4) + ' 次');
    });
    if (boxEntries.length > 10) {
      L.push('  （另有 ' + (boxEntries.length - 10) + ' 个盒型各出现 1 次）');
    }
  }
  L.push('');

  // 时段分布
  L.push('【时段分布（北京时间）】');
  if (!day.total) {
    L.push('  （无）');
  } else {
    for (let h = 0; h < 24; h++) {
      const k = String(h).padStart(2, '0');
      const n = day.byHour[k] || 0;
      if (!n) continue;
      const bar = '█'.repeat(Math.max(1, Math.round((n / day.total) * 40)));
      L.push('  ' + k + ':00  ' + String(n).padStart(3) + '  ' + bar);
    }
  }
  L.push('');

  // 明细（最多 30 条）
  L.push('【导出明细（最多显示 30 条，按时间正序）】');
  if (!day.items.length) {
    L.push('  （昨日无导出记录）');
  } else {
    const show = day.items.slice().sort((a, b) => a.ts - b.ts).slice(-30);
    for (const it of show) {
      L.push('  ' + bjTimeHM(it.ts) + '  ' + String(it.boxId).padEnd(9) + ' ' + String(it.type).padEnd(5) + ' ' + (it.ip || '-'));
    }
    if (day.items.length > 30) {
      L.push('  （共 ' + day.items.length + ' 条，仅显示最近 30 条）');
    }
  }
  L.push('');
  L.push('—— 由刀模站自动生成');

  return L.join('\n');
}

/**
 * 统计并发送日报。
 * @param dateKey 要统计的北京日期；不传则默认「昨天」
 */
async function sendDailyReport(env, ctx, dateKey, source) {
  const kv = env.EXPORT_LOG;
  if (!kv) return { ok: false, error: 'no KV binding' };

  const target = dateKey || bjDateKey(Date.now() - 24 * 3600 * 1000);
  const prev = prevDateKey(target);

  // 一次扫描同时算出当天与前一天（环比）
  const { days, all } = await summarizeDays(kv, [target, prev]);
  const day = days[target];
  const prevTotal = days[prev] ? days[prev].total : 0;
  const totalAll = totalFrom(await readCounter(kv), all);

  // 顺手把累计计数器合并一次：**1 写/天**，替代原来「每导出一次就写一次 count」
  try {
    await kv.put('count', JSON.stringify({ n: totalAll, ts: Date.now() }));
  } catch (e) {
    console.error('counter merge failed:', (e && e.message) || e);
  }

  const text = buildDailyText(day, totalAll, prevTotal);
  const subject = '刀模导出日报 · ' + target + ' · ' + day.total + ' 次';

  if (!env.MAILCHANNELS) {
    const r = { ok: false, error: 'no MAILCHANNELS binding', date: target, total: day.total, text };
    await writeReceipt(env, r, source);
    return r;
  }

  /* 2026-12-01：QQ 对同一发件人偶发 4xx 灰名单（E_DELIVERY_FAILED: temporary delivery failure），
     旧代码只发一次就放弃 → 那几天的日报直接消失。这里对可重试错误做 2 次退避重试。 */
  const RETRYABLE = ['E_DELIVERY_FAILED', 'E_RATE_LIMIT_EXCEEDED', 'E_INTERNAL_SERVER_ERROR'];
  let sent = null;
  let lastErr = null;
  let attempts = 0;
  let fromUsed = FROM_EMAIL;
  for (let i = 0; i < 3; i++) {
    attempts = i + 1;
    fromUsed = i % 2 === 0 ? FROM_EMAIL : FROM_FALLBACK;
    try {
      sent = await env.MAILCHANNELS.send({ from: fromUsed, to: TARGET_EMAIL, subject, text });
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      const code = (e && e.code) || '';
      if (RETRYABLE.indexOf(code) < 0 || i === 2) break;
      await new Promise((resolve) => setTimeout(resolve, i === 0 ? 20000 : 40000));
    }
  }

  if (!lastErr) {
    const r = {
      ok: true, date: target, total: day.total, text, attempts, from: fromUsed,
      messageId: (sent && sent.messageId) || null,
    };
    /* 成功标记：cron 改成每小时检查一次，成功过就不再补发，避免重复邮件 */
    try {
      await env.EXPORT_LOG.put('report:sent:' + target, JSON.stringify({
        ts: Date.now(), messageId: r.messageId, from: fromUsed,
      }));
    } catch (e) {
      console.error('sent flag write failed:', (e && e.message) || e);
    }
    await writeReceipt(env, r, source);
    return r;
  }
  const r = {
    ok: false, error: (lastErr && lastErr.message) || String(lastErr),
    code: (lastErr && lastErr.code) || null, attempts, from: fromUsed,
    date: target, total: day.total, text,
  };
  await writeReceipt(env, r, source);
  console.error('Daily email failed after retries:', r.attempts, r.code, r.error);
  return r;
}

/* ==================== Worker 入口 ==================== */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 排障：读最近一次日报的发信回执（不触发任何统计/发信）
    if (request.method === 'GET' && url.searchParams.get('receipt')) {
      if (env.REPORT_TOKEN && url.searchParams.get('token') !== env.REPORT_TOKEN) {
        return new Response('Forbidden', { status: 403, headers: CORS });
      }
      const raw = env.EXPORT_LOG ? await env.EXPORT_LOG.get('report:last') : null;
      return new Response(raw || 'no receipt', {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
      });
    }

    // 诊断端点：指定 from/to 各发一封测试信，用来区分「发件域被拒」还是「收件箱被拒」
    if (request.method === 'GET' && url.searchParams.get('test-mail')) {
      if (env.REPORT_TOKEN && url.searchParams.get('token') !== env.REPORT_TOKEN) {
        return new Response('Forbidden', { status: 403, headers: CORS });
      }
      if (!env.MAILCHANNELS) return new Response('no MAILCHANNELS binding', { status: 500, headers: CORS });
      const from = url.searchParams.get('from') || FROM_EMAIL;
      const to = url.searchParams.get('to') || TARGET_EMAIL;
      // 只允许本站发件地址，别让这个诊断端点变成开放 relays
      if (!/^[A-Za-z0-9._%+-]+@057300\.xyz$/.test(from)) {
        return new Response('Forbidden: from must be @057300.xyz', { status: 403, headers: CORS });
      }
      try {
        const sent = await env.MAILCHANNELS.send({
          from, to, subject: '刀模日报发信测试', text: 'delivery test',
        });
        return new Response(JSON.stringify({ ok: true, from, to, messageId: (sent && sent.messageId) || null }), {
          status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
        });
      } catch (e) {
        return new Response(JSON.stringify({
          ok: false, from, to, error: (e && e.message) || String(e), code: (e && e.code) || null,
        }), {
          status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
        });
      }
    }

    // 手动预览日报（只返回文本，不发邮件）：GET /api/export-log?daily=1[&date=YYYY-MM-DD]
    // ❗必须带 token：这个接口要做**全量 KV list + 逐条 get**，公开可打 = 读放大放大器
    //   （几百次请求就能把免费额度 10 万读/天打光）。跟 daily-send 同一把锁。
    if (request.method === 'GET' && url.searchParams.get('daily')) {
      const kv = env.EXPORT_LOG;
      if (!kv) return new Response('no KV binding', { status: 500, headers: CORS });
      if (env.REPORT_TOKEN && url.searchParams.get('token') !== env.REPORT_TOKEN) {
        return new Response('Forbidden', { status: 403, headers: CORS });
      }
      const target = url.searchParams.get('date') || bjDateKey(Date.now() - 24 * 3600 * 1000);
      const prev = prevDateKey(target);
      const { days, all } = await summarizeDays(kv, [target, prev]);
      const totalAll = totalFrom(await readCounter(kv), all);
      const text = buildDailyText(days[target], totalAll, days[prev] ? days[prev].total : 0);
      return new Response(text, {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS },
      });
    }

    // 手动补发日报（真正发邮件）：GET /api/export-log?daily-send=1&date=YYYY-MM-DD
    // 需要带 token 参数（REPORT_TOKEN），防止被他人任意触发发信
    if (request.method === 'GET' && url.searchParams.get('daily-send')) {
      const token = url.searchParams.get('token') || '';
      if (!env.REPORT_TOKEN || token !== env.REPORT_TOKEN) {
        return new Response('Forbidden', { status: 403, headers: CORS });
      }
      const target = url.searchParams.get('date') || null;
      const r = await sendDailyReport(env, ctx, target, 'manual');
      return new Response(
        JSON.stringify({ ok: r.ok, date: r.date, total: r.total, error: r.error || null, code: r.code || null }, null, 2),
        { status: r.ok ? 200 : 500, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS } }
      );
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 200, headers: CORS });
    }
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405, headers: CORS });
    }

    // 闸门 1：不是本站页面发来的，静默丢弃（204，不给脚本任何可探测的反馈）
    if (!fromOwnSite(request)) {
      return new Response(null, { status: 204, headers: CORS });
    }

    // 闸门 2：负载上限。正常埋点约 60 字节，超过 512 字节的必然不是我们的页面
    const declared = parseInt(request.headers.get('content-length') || '0', 10) || 0;
    if (declared > MAX_BODY) return new Response(null, { status: 204, headers: CORS });

    let raw = '';
    try {
      raw = await request.text();
    } catch (e) {
      raw = '';
    }
    if (raw.length > MAX_BODY) return new Response(null, { status: 204, headers: CORS });

    let data = {};
    try {
      if (raw) data = JSON.parse(raw);
    } catch (e) { /* 忽略坏负载 */ }

    // 闸门 3：字段白名单。boxId 只留字母数字下划线短横；类型只认已知格式
    const boxId = String(data.boxId || data.box || 'unknown')
      .slice(0, 24)
      .replace(/[^A-Za-z0-9_-]/g, '_') || 'unknown';
    const typeRaw = String(data.type || '').toLowerCase();
    const type = EXPORT_TYPES.indexOf(typeRaw) >= 0 ? typeRaw : 'unknown';
    const ts = Date.now();
    const when = new Date(ts).toISOString();
    const ua = request.headers.get('user-agent') || '';
    const ip = request.headers.get('cf-connecting-ip') || '';

    // 1) KV 留痕（务必成功，catch 兜底）
    //    ❗一次事件只写 1 个键。原来还要 get+put 一次 `count` 做累计，
    //    等于每导出写 2 次 KV —— 免费额度 1000 写/天只够 500 次导出。
    //    累计数改成日报时合并（1 写/天），见 readCounter / totalFrom。
    try {
      if (env.EXPORT_LOG) {
        const key = 'exp:' + ts + ':' + boxId;
        await env.EXPORT_LOG.put(key, JSON.stringify({ boxId, type, ts, when, ua, ip }));
      }
    } catch (e) {
      console.error('KV write failed:', e.message);
    }

    // 2) 实时邮件通知 —— **默认关闭**（2026-10-25 起改为只发每日汇总日报）
    //    留这段代码是为了偶尔需要「谁导出了」即时知道时，改 REALTIME_MAIL = true 即可。
    if (REALTIME_MAIL) {
      try {
        if (env.MAILCHANNELS) {
          const mailPromise = env.MAILCHANNELS.send({
            from: FROM_EMAIL,
            to: TARGET_EMAIL,
            subject: `刀模导出通知 · ${boxId} · ${type}`,
            text:
              `有人导出了刀模文件。\n` +
              `盒型: ${boxId}\n` +
              `格式: ${type}\n` +
              `时间: ${when}\n` +
              `IP:   ${ip}\n` +
              `UA:   ${ua}\n`,
          });
          if (ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(mailPromise.catch((e) => console.error('Email failed:', (e && e.message) || e)));
          } else {
            await mailPromise.catch((e) => console.error('Email failed:', (e && e.message) || e));
          }
        }
      } catch (e) {
        console.error('Email setup failed:', (e && e.message) || e);
      }
    }

    return new Response('ok', { status: 200, headers: CORS });
  },

  /**
   * Cron 定时入口：每天 UTC 00:00（北京时间 08:00）触发，
   * 统计前一天（北京时间）的导出数据并发日报邮件。
   */
  async scheduled(event, env, ctx) {
    console.log('scheduled fired at', new Date().toISOString(), 'cron=', event && event.cron);
    /* 2026-12-01：cron 每天 00:00 都触发成功（analytics 确认），但日报邮件连续没到；
       同一段统计+发信代码用 fetch 手动补发却每次都能收到。
       → 改为「cron 只当闹钟，真正发信走 fetch 路由」，让重活（全量 KV list + 逐条 get）
       在已被验证可靠的请求上下文里跑，而不是 scheduled 上下文。
       自请求经过公网回到本站 /api/export-log?daily-send=1，不会递归触发 scheduled。 */
    try {
      // 成功标记：同一天的日报只发一次，后续小时检查到就直接跳过
      const target = bjDateKey(Date.now() - 24 * 3600 * 1000);
      const flag = env.EXPORT_LOG ? await env.EXPORT_LOG.get('report:sent:' + target) : null;
      if (flag) {
        console.log('daily report already sent for', target, flag);
        return;
      }
      if (!env.REPORT_TOKEN) throw new Error('no REPORT_TOKEN for self-call');
      const u = 'https://057300.xyz/api/export-log?daily-send=1&token=' + encodeURIComponent(env.REPORT_TOKEN);
      const resp = await fetch(u);
      const body = await resp.text();
      await writeReceipt(env, {
        ok: resp.ok,
        error: resp.ok ? null : body.slice(0, 200),
      }, 'cron-selfcall');
      console.log('cron self-call result:', resp.status, body.slice(0, 200));
    } catch (e) {
      await writeReceipt(env, {
        ok: false, error: (e && e.message) || String(e), code: (e && e.code) || null,
      }, 'cron-selfcall');
      console.error('cron self-call failed:', (e && e.stack) || e);
    }
  },
};
