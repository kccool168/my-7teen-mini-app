// Vercel serverless function: /api/pos
//
// Back end for the in-shop POS (pos/index.html). One function on purpose: the
// Hobby plan allows 12 functions per deployment and this repo already uses 11.
//
// Data lives in the same Redis as the Mini App, under pos:* keys, so nothing
// here touches the Mini App's own records except two read paths and one write:
//   - reads order:7T-* (Mini App orders) to show them in the POS queue
//   - reads/writes menu:soldout (the same list the bot's /soldout changes)
//
// Login: staff ask for a 6-digit code, the bot sends it to the staff group
// (GROUP_CHAT_ID), they type it in and get a session token (60 days).
//
// GET  /api/pos            -> Vercel Cron (Bearer CRON_SECRET): send today's summary
// POST /api/pos {op, ...}  -> everything else (see OPS below)
import crypto from 'crypto';
import getClient from './_redis.js';
import { getSoldOut, setSoldOut } from './_menu.js';
import { todayInPhnomPenh, esc, money } from './_format.js';

const SESSION_TTL = 60 * 60 * 24 * 60;
const SLOG_MAX = 5000;
const SYNC_KEYS = ['cfg', 'products', 'recipes', 'stockmeta', 'held'];

const dayKey = (ymd) => String(ymd).replace(/-/g, '');
const ppDay = () => dayKey(todayInPhnomPenh());
function addDays(ymd8, n) {
  const d = new Date(Date.UTC(+ymd8.slice(0, 4), +ymd8.slice(4, 6) - 1, +ymd8.slice(6, 8)));
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}
function ppDayOf(ts) {
  return dayKey(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Phnom_Penh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts)));
}
const parse = (raw, dflt) => { if (raw == null) return dflt; try { return JSON.parse(raw); } catch (e) { return dflt; } };

async function tg(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.ok) throw new Error('Telegram ' + method + ' failed: ' + JSON.stringify(d));
  return d;
}

async function bumpVer(c) { return c.incr('pos:ver'); }

async function readStock(c) {
  const [meta, qty] = await Promise.all([c.get('pos:stockmeta'), c.hGetAll('pos:stockqty')]);
  const items = parse(meta, null);
  if (!items) return null;
  return items.map((s) => Object.assign({}, s, { qty: qty[s.id] != null ? parseFloat(qty[s.id]) : 0 }));
}

async function ordersForDays(c, from, to) {
  const days = [];
  for (let d = from; d <= to && days.length < 400; d = addDays(d, 1)) days.push(d);
  const m = c.multi();
  days.forEach((d) => m.hVals('pos:orders:' + d));
  const res = days.length ? await m.exec() : [];
  const out = [];
  res.forEach((vals) => (vals || []).forEach((v) => { const o = parse(v, null); if (o) out.push(o); }));
  out.sort((a, b) => a.ts - b.ts);
  return out;
}

// Pull any new Mini App orders (codes are sequential: 7T-1000, 7T-1001 ...)
// into a per-day index the POS can read cheaply, then return the recent ones.
async function onlineOrders(c) {
  const seq = parseInt((await c.get('order_seq')) || '0', 10) || 0;
  let last = parseInt((await c.get('pos:online:lastseq')) || '0', 10) || 0;
  if (!last) last = Math.max(999, seq - 60);
  if (seq > last) {
    const codes = [];
    for (let n = last + 1; n <= seq && codes.length < 200; n++) codes.push('7T-' + n);
    const raws = await c.mGet(codes.map((k) => 'order:' + k));
    const m = c.multi();
    raws.forEach((raw, i) => {
      const o = parse(raw, null);
      if (!o || o.orderType === 'subscription') return;
      const d = ppDayOf(o.timestamp || Date.now());
      m.sAdd('pos:online:' + d, codes[i]);
      m.expire('pos:online:' + d, 60 * 60 * 24 * 14);
    });
    m.set('pos:online:lastseq', String(last + codes.length));
    await m.exec();
  }
  const today = ppDay(), yday = addDays(today, -1);
  const [a, b] = await Promise.all([c.sMembers('pos:online:' + today), c.sMembers('pos:online:' + yday)]);
  const known = new Set([...b, ...a]);
  // The Mini App takes its order number first and saves the order a few
  // seconds later (after the Telegram message), so a number can look empty
  // on the first pass. Re-check the most recent numbers every time.
  const recent = [];
  for (let n = Math.max(1000, seq - 19); n <= seq; n++) if (!known.has('7T-' + n)) recent.push('7T-' + n);
  if (recent.length) {
    const raws = await c.mGet(recent.map((k) => 'order:' + k));
    const m = c.multi();
    let any = false;
    raws.forEach((raw, i) => {
      const o = parse(raw, null);
      if (!o || o.orderType === 'subscription') return;
      const d = ppDayOf(o.timestamp || Date.now());
      m.sAdd('pos:online:' + d, recent[i]);
      m.expire('pos:online:' + d, 60 * 60 * 24 * 14);
      if (d === today || d === yday) known.add(recent[i]);
      any = true;
    });
    if (any) await m.exec();
  }
  const codes = [...known];
  if (!codes.length) return [];
  const resetAt = parseInt((await c.get('pos:resetAt')) || '0', 10) || 0;
  const [raws, states] = await Promise.all([c.mGet(codes.map((k) => 'order:' + k)), c.hmGet('pos:onlineq', codes)]);
  const out = [];
  raws.forEach((raw, i) => {
    const o = parse(raw, null);
    if (!o || (new Date(o.timestamp).getTime() || 0) < resetAt) return;
    const st = parse(states[i], {});
    const cu = o.customer || {};
    out.push({
      code: o.orderCode, ts: new Date(o.timestamp).getTime() || 0, slot: o.pickupSlot || '', pay: o.status || 'pending',
      name: [cu.firstName, cu.lastName].filter(Boolean).join(' ') || (cu.username ? '@' + cu.username : 'Customer'),
      remark: o.remark || '', total: Number(o.total) || 0, discount: Number(o.discount) || 0,
      items: (o.items || []).map((it) => ({ name: it.name, qty: Number(it.qty) || 0, sugar: it.sugar || '', addons: it.addons || [], unitPrice: Number(it.unitPrice) || 0 })),
      q: st.q || 'new', at: st.at || null,
    });
  });
  out.sort((x, y) => x.ts - y.ts);
  return out;
}

function summaryText(day, orders, online, cfg) {
  const paid = orders.filter((o) => o.status !== 'void');
  const voids = orders.filter((o) => o.status === 'void');
  const rev = paid.reduce((a, o) => a + (o.total || 0), 0);
  const cost = paid.reduce((a, o) => a + (o.items || []).reduce((s, l) => s + (l.cost || 0) * l.qty, 0), 0);
  const cups = paid.reduce((a, o) => a + (o.items || []).reduce((s, l) => s + l.qty, 0), 0);
  const counter = paid.filter((o) => o.channel !== 'online');
  const viaApp = paid.filter((o) => o.channel === 'online');
  const items = {};
  paid.forEach((o) => (o.items || []).forEach((l) => { items[l.name] = (items[l.name] || 0) + l.qty; }));
  const top = Object.entries(items).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const byHour = {};
  paid.forEach((o) => { const h = new Date(o.ts + 7 * 3600e3).getUTCHours(); byHour[h] = (byHour[h] || 0) + 1; });
  const busy = Object.entries(byHour).sort((a, b) => b[1] - a[1])[0];
  const pretty = new Date(Date.UTC(+day.slice(0, 4), +day.slice(4, 6) - 1, +day.slice(6, 8))).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const L = [];
  L.push(`📊 <b>${esc((cfg && cfg.name) || '7Teen Café')} — POS summary</b>`);
  L.push(`📅 ${esc(pretty)}`);
  L.push('');
  L.push(`💵 Sales: <b>$${money(rev)}</b> (${(Math.round(rev * ((cfg && cfg.rate) || 4100) / 100) * 100).toLocaleString('en-US')} KHR)`);
  if (cost > 0) L.push(`📈 Gross profit: $${money(rev - cost)} (${rev ? Math.round((rev - cost) / rev * 100) : 0}%)`);
  L.push(`🧾 Orders: ${paid.length} · ☕ Cups: ${cups}${paid.length ? ` · Avg $${money(rev / paid.length)}` : ''}`);
  L.push(`🏪 Counter: ${counter.length} ($${money(counter.reduce((a, o) => a + o.total, 0))}) · 📱 Mini App done: ${viaApp.length} ($${money(viaApp.reduce((a, o) => a + o.total, 0))})`);
  if (voids.length) L.push(`↩️ Voided: ${voids.length} ($${money(voids.reduce((a, o) => a + o.total, 0))})`);
  if (busy) L.push(`⏰ Busiest hour: ${String(busy[0]).padStart(2, '0')}:00 (${busy[1]} order${busy[1] === 1 ? '' : 's'})`);
  if (top.length) { L.push(''); L.push('<b>Best sellers</b>'); top.forEach(([n, q], i) => L.push(`${i + 1}. ${esc(n)} — ${q}`)); }
  const waiting = online.filter((o) => o.q !== 'done' && o.q !== 'cancel');
  if (waiting.length) { L.push(''); L.push(`📱 Mini App orders not marked done: ${waiting.length} (${waiting.map((o) => esc(o.code)).join(', ')})`); }
  return L;
}

async function lowStockLines(c) {
  const stock = await readStock(c);
  if (!stock) return [];
  const low = stock.filter((s) => s.tracked && s.qty <= (s.low || 0));
  if (!low.length) return [];
  return ['', '⚠️ <b>Low stock</b>', ...low.map((s) => `• ${esc(s.name)}: ${Math.round(s.qty * 100) / 100} ${esc(s.unit)}${s.qty <= 0 ? ' (OUT)' : ''}`)];
}

async function sendSummary(c, day) {
  const [orders, online, cfg] = await Promise.all([ordersForDays(c, day, day), onlineOrders(c), c.get('pos:cfg')]);
  const lines = summaryText(day, orders, online, parse(cfg, {})).concat(await lowStockLines(c));
  await tg('sendMessage', { chat_id: process.env.GROUP_CHAT_ID, text: lines.join('\n'), parse_mode: 'HTML' });
  await c.set('pos:summary:last', JSON.stringify({ day, ts: Date.now() }));
  return lines.length;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  let c;
  try { c = await getClient(); } catch (e) { console.error('POS: Redis unavailable', e); return res.status(500).json({ ok: false, error: 'Database unavailable' }); }

  // Vercel Cron: daily summary.
  if (req.method === 'GET') {
    const auth = req.headers['authorization'];
    const ua = String(req.headers['user-agent'] || '');
    const okCron = process.env.CRON_SECRET ? auth === `Bearer ${process.env.CRON_SECRET}` : /vercel-cron/i.test(ua);
    if (!okCron) return res.status(401).json({ ok: false, error: 'Unauthorized' });
    try { await sendSummary(c, ppDay()); return res.status(200).json({ ok: true }); } catch (e) { console.error('POS cron summary failed', e); return res.status(500).json({ ok: false }); }
  }
  if (req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); return res.status(405).json({ ok: false, error: 'Method not allowed' }); }

  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {}); } catch (e) { return res.status(400).json({ ok: false, error: 'Invalid JSON' }); }
  const op = body.op;

  try {
    // ---------- login (no session needed) ----------
    if (op === 'login-request') {
      if (!process.env.BOT_TOKEN || !process.env.GROUP_CHAT_ID) return res.status(500).json({ ok: false, error: 'Server not configured' });
      const n = await c.incr('pos:login:rl');
      if (n === 1) await c.expire('pos:login:rl', 600);
      if (n > 6) return res.status(429).json({ ok: false, error: 'Too many codes asked for. Wait 10 minutes.' });
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      const device = String(body.device || 'a device').slice(0, 40);
      await c.set('pos:login:' + code, device, { EX: 600 });
      await tg('sendMessage', { chat_id: process.env.GROUP_CHAT_ID, text: `🔐 POS login code: <b>${code}</b>\nFor: ${esc(device)}\nValid 10 minutes. Don't share it outside the team.`, parse_mode: 'HTML' });
      return res.status(200).json({ ok: true });
    }
    if (op === 'login') {
      const code = String(body.code || '').replace(/\D/g, '');
      const fails = await c.incr('pos:login:fail');
      if (fails === 1) await c.expire('pos:login:fail', 600);
      if (fails > 20) return res.status(429).json({ ok: false, error: 'Too many tries. Wait 10 minutes.' });
      const device = code && (await c.get('pos:login:' + code));
      if (!device) return res.status(401).json({ ok: false, error: 'Wrong or expired code' });
      await c.del('pos:login:' + code);
      const token = crypto.randomBytes(24).toString('hex');
      await c.set('pos:sess:' + token, JSON.stringify({ device, ts: Date.now() }), { EX: SESSION_TTL });
      return res.status(200).json({ ok: true, token });
    }

    // ---------- everything else needs a session ----------
    const token = String(req.headers['x-pos-token'] || body.token || '');
    const sess = token && /^[a-f0-9]{48}$/.test(token) ? await c.get('pos:sess:' + token) : null;
    if (!sess) return res.status(401).json({ ok: false, error: 'Please log in', login: true });

    if (op === 'logout') { await c.del('pos:sess:' + token); return res.status(200).json({ ok: true }); }

    if (op === 'load') {
      const today = ppDay();
      const from = body.from && /^\d{8}$/.test(body.from) ? body.from : addDays(today, -1);
      const [vals, stock, soldOut, ver, orders, slog, sum] = await Promise.all([
        c.mGet(SYNC_KEYS.filter((k) => k !== 'stockmeta').map((k) => 'pos:' + k)),
        readStock(c), getSoldOut(c), c.get('pos:ver'), ordersForDays(c, from, today),
        c.lRange('pos:slog', 0, 299), c.get('pos:summary:last'),
      ]);
      const resetAt = parseInt((await c.get('pos:resetAt')) || '0', 10) || 0;
      const out = { ok: true, ver: parseInt(ver || '0', 10), today, from, stock, soldOut, orders, slog: slog.map((x) => parse(x, null)).filter(Boolean).reverse(), lastSummary: parse(sum, null), resetAt };
      SYNC_KEYS.filter((k) => k !== 'stockmeta').forEach((k, i) => { out[k] = parse(vals[i], null); });
      return res.status(200).json(out);
    }

    if (op === 'ping') {
      const [ver, online] = await Promise.all([c.get('pos:ver'), onlineOrders(c)]);
      return res.status(200).json({ ok: true, ver: parseInt(ver || '0', 10), online, today: ppDay() });
    }

    if (op === 'orders') {
      const from = String(body.from || ''), to = String(body.to || '');
      if (!/^\d{8}$/.test(from) || !/^\d{8}$/.test(to)) return res.status(400).json({ ok: false, error: 'Bad range' });
      return res.status(200).json({ ok: true, orders: await ordersForDays(c, from, to) });
    }

    if (op === 'set') {
      const key = body.key;
      if (!SYNC_KEYS.includes(key)) return res.status(400).json({ ok: false, error: 'Bad key' });
      let value = body.value;
      if (key === 'stockmeta' && Array.isArray(value)) {
        // Quantities live in pos:stockqty (atomic); new items get theirs from `init`.
        const init = body.init || {};
        value = value.map((s) => { const x = Object.assign({}, s); delete x.qty; return x; });
        const m = c.multi();
        Object.entries(init).forEach(([id, q]) => m.hSetNX('pos:stockqty', id, String(Number(q) || 0)));
        const ids = new Set(value.map((s) => s.id));
        const existing = await c.hKeys('pos:stockqty');
        existing.filter((id) => !ids.has(id)).forEach((id) => m.hDel('pos:stockqty', id));
        m.set('pos:stockmeta', JSON.stringify(value));
        await m.exec();
      } else {
        await c.set('pos:' + key, JSON.stringify(value));
      }
      return res.status(200).json({ ok: true, ver: await bumpVer(c) });
    }

    // Stock movement(s): {deltas: {itemId: +/-qty}, logs: [{...}]}
    if (op === 'stock') {
      const qty = await applyStock(c, body.deltas || {}, body.logs || []);
      return res.status(200).json({ ok: true, qty, ver: await bumpVer(c) });
    }

    if (op === 'sale') {
      const o = body.order;
      if (!o || !o.uid || !/^[\w-]{4,60}$/.test(o.uid) || !Array.isArray(o.items)) return res.status(400).json({ ok: false, error: 'Bad order' });
      const day = /^\d{8}$/.test(o.day) ? o.day : ppDayOf(o.ts || Date.now());
      o.day = day;
      const exists = await c.hGet('pos:orders:' + day, o.uid);
      if (exists) return res.status(200).json({ ok: true, order: parse(exists, o), dup: true });
      if (!o.qno && o.channel !== 'online') {
        o.qno = await c.incr('pos:qseq:' + day);
        await c.expire('pos:qseq:' + day, 60 * 60 * 24 * 3);
      }
      if (o.channel === 'online') o.id = o.code; else if (!o.id || /^SL-\d{8}-L/.test(o.id)) o.id = 'SL-' + day + '-' + String(o.qno).padStart(4, '0');
      o.q = o.q || (o.channel === 'online' ? 'done' : 'new');
      await c.hSet('pos:orders:' + day, o.uid, JSON.stringify(o));
      const logs = (body.logs || []).map((x) => Object.assign({}, x, { ref: o.id }));
      const qty = await applyStock(c, negate(o.use || {}), logs);
      return res.status(200).json({ ok: true, order: o, qty, ver: await bumpVer(c) });
    }

    if (op === 'void') {
      const day = String(body.day || ''), id = String(body.uid || '');
      const raw = await c.hGet('pos:orders:' + day, id);
      const o = parse(raw, null);
      if (!o) return res.status(404).json({ ok: false, error: 'Order not found' });
      if (o.status === 'void') return res.status(200).json({ ok: true, order: o });
      o.status = 'void'; o.voidAt = Date.now();
      await c.hSet('pos:orders:' + day, id, JSON.stringify(o));
      if (o.channel === 'online' && o.code) await c.hDel('pos:onlineq', o.code);
      const qty = await applyStock(c, o.use || {}, body.logs || []);
      return res.status(200).json({ ok: true, order: o, qty, ver: await bumpVer(c) });
    }

    // Queue status for a counter order: new -> making -> ready -> done
    if (op === 'q') {
      const day = String(body.day || ''), id = String(body.uid || ''), q = String(body.q || '');
      if (!['new', 'making', 'ready', 'done'].includes(q)) return res.status(400).json({ ok: false, error: 'Bad status' });
      const raw = await c.hGet('pos:orders:' + day, id);
      const o = parse(raw, null);
      if (!o) return res.status(404).json({ ok: false, error: 'Order not found' });
      o.q = q; o.qAt = Date.now();
      await c.hSet('pos:orders:' + day, id, JSON.stringify(o));
      return res.status(200).json({ ok: true, ver: await bumpVer(c) });
    }

    // Queue status for a Mini App order (kept apart from the Mini App's own record).
    if (op === 'oq') {
      const code = String(body.code || ''), q = String(body.q || '');
      if (!/^7T-\d+$/.test(code) || !['new', 'making', 'ready', 'done', 'cancel'].includes(q)) return res.status(400).json({ ok: false, error: 'Bad request' });
      await c.hSet('pos:onlineq', code, JSON.stringify({ q, at: Date.now() }));
      return res.status(200).json({ ok: true });
    }

    if (op === 'soldout') {
      const id = String(body.id || ''), sold = !!body.sold;
      if (!/^[a-z0-9-]+$/.test(id)) return res.status(400).json({ ok: false, error: 'Bad id' });
      const list = await getSoldOut(c);
      const next = sold ? list.concat(id) : list.filter((x) => x !== id);
      await setSoldOut(c, next);
      return res.status(200).json({ ok: true, soldOut: await getSoldOut(c) });
    }

    // Wipe test data: all POS sales, order numbers, queue states and summaries.
    // Keeps settings, menu, recipes and the stock item list. With stock:true it
    // also sets every stock level and cost to 0 and clears the stock history.
    if (op === 'reset') {
      if (body.confirm !== 'DELETE') return res.status(400).json({ ok: false, error: 'Type DELETE to confirm' });
      const keys = [];
      for (const pat of ['pos:orders:*', 'pos:qseq:*']) for await (const k of c.scanIterator({ MATCH: pat, COUNT: 500 })) keys.push(...(Array.isArray(k) ? k : [k]));
      const m = c.multi();
      keys.forEach((k) => m.del(k));
      ['pos:onlineq', 'pos:summary:last'].forEach((k) => m.del(k));
      m.set('pos:held', '[]');
      m.set('pos:resetAt', String(Date.now()));
      if (body.stock) {
        m.del('pos:slog');
        m.del('pos:stockqty');
        const items = parse(await c.get('pos:stockmeta'), []);
        m.set('pos:stockmeta', JSON.stringify(items.map((x) => Object.assign({}, x, { cost: 0, tracked: false }))));
      }
      await m.exec();
      console.log('POS reset by', parse(sess, {}).device, 'orders days:', keys.length, 'stock:', !!body.stock);
      return res.status(200).json({ ok: true, removed: keys.length, ver: await bumpVer(c) });
    }

    if (op === 'summary') {
      const day = /^\d{8}$/.test(body.day || '') ? body.day : ppDay();
      await sendSummary(c, day);
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ ok: false, error: 'Unknown op' });
  } catch (e) {
    console.error('POS op failed', op, e);
    return res.status(500).json({ ok: false, error: 'Server error' });
  }
}

function negate(m) { const o = {}; Object.entries(m).forEach(([k, v]) => { o[k] = -Number(v); }); return o; }

async function applyStock(c, deltas, logs) {
  const ids = Object.keys(deltas).filter((id) => /^[\w-]{1,40}$/.test(id) && isFinite(Number(deltas[id])) && Number(deltas[id]) !== 0);
  const m = c.multi();
  ids.forEach((id) => m.hIncrByFloat('pos:stockqty', id, Number(deltas[id])));
  const res = ids.length ? await m.exec() : [];
  const qty = {};
  ids.forEach((id, i) => { qty[id] = Math.round(parseFloat(res[i]) * 1000) / 1000; });
  const L = (Array.isArray(logs) ? logs : []).slice(0, 200).map((x) => Object.assign({}, x, { after: qty[x.item] != null ? qty[x.item] : x.after }));
  if (L.length) {
    const m2 = c.multi();
    L.forEach((x) => m2.lPush('pos:slog', JSON.stringify(x)));
    m2.lTrim('pos:slog', 0, SLOG_MAX - 1);
    await m2.exec();
  }
  return qty;
}
