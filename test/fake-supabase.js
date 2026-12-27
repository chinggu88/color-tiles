// 진짜 슈파베이스 없이 화면까지 시험하는 서버. node test/fake-supabase.js 로 켜고 http://localhost:3211 을 연다.
// 판정은 진짜 schema.sql이 하고, 실시간 채널만 흉내 낸다.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { acceptWebSocket } from '../ws.js';
import { openDb } from './db.js';

const PORT = 3211, LAG = Number(process.env.LAG ?? 60); // 편도 지연(ms)
const { db, call } = await openDb();
const conns = new Set();
let sent = 0, chain = Promise.resolve();
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function flush() {
  const { rows } = await db.query('select * from realtime.log where n > $1 order by n', [sent]);
  for (const { n, payload, topic } of rows) {
    sent = n;
    setTimeout(() => {
      for (const c of conns) if (c.topics.has(topic)) {
        const full = `realtime:${topic}`, body = { type: 'broadcast', event: 'm', payload };
        c.ws.send(c.v2 ? [null, null, full, 'broadcast', body] : { topic: full, event: 'broadcast', payload: body, ref: null });
      }
    }, LAG);
  }
}

const server = http.createServer(async (req, res) => {
  const path = req.url.split('?')[0];
  if (path === '/rest/v1/rpc/ct') {
    let body = '';
    for await (const x of req) body += x;
    await sleep(LAG);
    const job = chain.then(async () => { const r = await call(JSON.parse(body).m); await flush(); return r; });
    chain = job.catch(() => {});
    try { const r = await job; await sleep(LAG); res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(r)); }
    catch (e) { console.error(e); res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ message: e.message })); }
    return;
  }
  if (path === '/config.js') {
    res.writeHead(200, { 'content-type': 'text/javascript' }).end("export const SUPABASE_URL = location.origin; export const SUPABASE_KEY = 'sb_publishable_test';");
    return;
  }
  const name = path === '/' ? 'index.html' : path.slice(1);
  if (!/^[\w-]+\.(html|js|css)$/.test(name)) { res.writeHead(404).end(); return; }
  try {
    const type = { html: 'text/html', js: 'text/javascript', css: 'text/css' }[name.split('.').pop()];
    res.writeHead(200, { 'content-type': `${type}; charset=utf-8` }).end(await readFile(new URL(`../public/${name}`, import.meta.url)));
  } catch { res.writeHead(404).end(); }
});
server.on('upgrade', (req, socket) => {
  const c = { topics: new Set(), v2: /vsn=2/.test(req.url) };
  c.ws = acceptWebSocket(req, socket, {
    onClose() { conns.delete(c); },
    onMessage(text) {
      const m = JSON.parse(text);
      const [join, ref, topic, event] = Array.isArray(m) ? m : [m.join_ref, m.ref, m.topic, m.event];
      if (event === 'phx_join') c.topics.add(topic.replace('realtime:', ''));
      if (event === 'phx_leave') c.topics.delete(topic.replace('realtime:', ''));
      const payload = { status: 'ok', response: { postgres_changes: [] } };
      c.ws.send(Array.isArray(m) ? [join, ref, topic, 'phx_reply', payload] : { topic, event: 'phx_reply', payload, ref });
    },
  });
  if (c.ws) conns.add(c);
});
server.listen(PORT, '127.0.0.1', () => console.log(`http://localhost:${PORT}`));
