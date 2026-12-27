import http from 'node:http';
import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import { acceptWebSocket } from './ws.js';
import { Room } from './room.js';

const PUBLIC = new URL('./public/', import.meta.url);
const FILES = {
  '/': ['index.html', 'text/html'],
  '/style.css': ['style.css', 'text/css'],
  '/client.js': ['client.js', 'text/javascript'],
  '/rules.js': ['rules.js', 'text/javascript'],
  '/config.js': ['config.js', 'text/javascript'],
  '/net-local.js': ['net-local.js', 'text/javascript'],
  '/net-supabase.js': ['net-supabase.js', 'text/javascript'],
};
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 헷갈리는 글자 제외
const MAX_ROOMS = 1000;

function lanAddress() {
  return Object.values(networkInterfaces()).flat().find(a => a.family === 'IPv4' && !a.internal)?.address ?? null;
}

export function createGameServer(options = {}) {
  const rooms = new Map();

  function openRoom() {
    let code;
    do code = Array.from({ length: 5 }, () => LETTERS[randomInt(LETTERS.length)]).join(''); while (rooms.has(code));
    const room = new Room(code, { ...options, onEmpty: () => rooms.delete(code) });
    rooms.set(code, room);
    return room;
  }

  const server = http.createServer(async (req, res) => {
    const file = FILES[req.url.split('?')[0]];
    if (!file) { res.writeHead(404).end(); return; }
    try {
      const body = await readFile(new URL(file[0], PUBLIC));
      res.writeHead(200, { 'content-type': `${file[1]}; charset=utf-8`, 'cache-control': 'no-cache' }).end(body);
    } catch { res.writeHead(500).end(); }
  });

  server.on('upgrade', (req, socket) => {
    let room = null, me = null;
    const leave = () => { if (me) { const r = room, p = me; room = me = null; p.conn = null; r.remove(p); } };

    const conn = acceptWebSocket(req, socket, {
      onClose() { if (me) room.disconnect(me, conn); },
      onMessage(text) {
        let m;
        try { m = JSON.parse(text); } catch { return; }
        if (!m || typeof m !== 'object') return;
        if (m.t === 'create' || m.t === 'join') {
          if (me) return;
          const code = String(m.code ?? '').trim().toUpperCase();
          const found = m.t === 'create' ? (rooms.size < MAX_ROOMS ? openRoom() : null) : rooms.get(code);
          if (!found) {
            conn.send({ t: 'error', gone: true, text: m.t === 'create' ? '지금은 방을 더 만들 수 없어요.' : '그런 방이 없어요. 코드를 확인해 주세요.' });
            return;
          }
          const back = m.token ? found.rejoin(m.token, conn) : null;
          if (back) { room = found; me = back; return; }
          if (m.resume) { conn.send({ t: 'error', gone: true, text: '방 연결이 끝났어요. 다시 들어와 주세요.' }); return; }
          const name = [...String(m.name ?? '').replace(/\s+/g, ' ').trim()].slice(0, 10).join('') || '이름 없음';
          const { player, error } = found.add(name, conn);
          if (error) { conn.send({ t: 'error', text: error }); return; }
          room = found; me = player;
        } else if (!me) return;
        else if (m.t === 'mode') room.setMode(me, m.mode);
        else if (m.t === 'addBot') room.addBot(me, m.level);
        else if (m.t === 'removeBot') room.removeBot(me, m.id);
        else if (m.t === 'kick') room.kick(me, m.id);
        else if (m.t === 'start') room.start(me);
        else if (m.t === 'click') room.click(me, m.i);
        else if (m.t === 'leave') { leave(); conn.send({ t: 'left' }); }
      },
    });
    if (!conn) return;
    // localhost로 연 사람의 초대 링크도 다른 기기에서 열리도록 내부망 주소를 알려준다
    const [host, port] = (req.headers.host ?? '').split(':');
    const lan = ['localhost', '127.0.0.1'].includes(host) ? lanAddress() : null;
    conn.send({ t: 'hello', origin: lan ? `http://${lan}:${port}` : null });
  });

  server.rooms = rooms;
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3210;
  createGameServer().listen(port, () => {
    console.log(`컬러타일 서버가 켜졌습니다: http://localhost:${port}`);
    const lan = lanAddress();
    if (lan) console.log(`같은 와이파이의 다른 기기: http://${lan}:${port}`);
  });
}
