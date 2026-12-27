import test from 'node:test';
import assert from 'node:assert/strict';
import { COLS, ROWS, TILES, makeBoard, matchAt, hasMove } from '../public/rules.js';
import { createGameServer } from '../server.js';

const at = (x, y) => y * COLS + x;
const empty = () => Array(COLS * ROWS).fill(0);
const put = (...list) => { const b = empty(); for (const [x, y, c] of list) b[at(x, y)] = c; return b; };
const firstMove = b => b.findIndex((v, i) => v === 0 && matchAt(b, i).length);
const firstMiss = b => b.findIndex((v, i) => v === 0 && !matchAt(b, i).length);

test('보드는 200타일, 색마다 20개', () => {
  const b = makeBoard();
  assert.equal(b.filter(Boolean).length, TILES);
  for (let c = 1; c <= 10; c++) assert.equal(b.filter(v => v === c).length, 20);
  assert.ok(hasMove(b));
});

test('매칭: 2개, 3개, 두 쌍, 가로막힘, 타일 위 클릭', () => {
  assert.equal(matchAt(put([2, 5, 1], [8, 5, 1]), at(5, 5)).length, 2);
  assert.equal(matchAt(put([2, 5, 1], [8, 5, 1], [5, 1, 1], [5, 9, 2]), at(5, 5)).length, 3);
  assert.equal(matchAt(put([2, 5, 1], [8, 5, 1], [5, 1, 2], [5, 9, 2]), at(5, 5)).length, 4);
  assert.equal(matchAt(put([2, 5, 1], [4, 5, 3], [8, 5, 1]), at(5, 5)).length, 0);
  assert.equal(matchAt(put([5, 5, 1], [8, 5, 1]), at(5, 5)).length, 0);
  // 줄 끝에서 다음 줄로 넘어가지 않는다
  assert.equal(matchAt(put([0, 6, 1], [20, 5, 1]), at(22, 5)).length, 0);
});

// ── 실제 소켓으로 여러 명 접속 ──
async function setup(t, options) {
  const server = createGameServer({ countdown: 30, ...options });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const socks = [];
  t.after(() => { socks.forEach(s => s.close()); server.closeAllConnections(); server.close(); });
  return {
    server,
    async open(hello) {
      const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
      socks.push(ws);
      const log = [], waits = [];
      ws.onmessage = e => { log.push(JSON.parse(e.data)); waits.splice(0).forEach(f => f()); };
      await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
      const c = {
        ws, log,
        send: m => ws.send(JSON.stringify(m)),
        async wait(type, ok = () => true) {
          const until = Date.now() + 3000;
          for (;;) {
            const i = log.findIndex(m => m.t === type && ok(m));
            if (i >= 0) return log.splice(i, 1)[0];
            if (Date.now() > until) throw new Error(`${type} 메시지가 오지 않음`);
            await new Promise(r => { waits.push(r); setTimeout(r, 200); });
          }
        },
      };
      c.send(hello);
      return c;
    },
  };
}
async function fill(s, n) {
  const list = [await s.open({ t: 'create', name: 'P1' })];
  list[0].me = await list[0].wait('joined');
  for (let i = 2; i <= n; i++) {
    const c = await s.open({ t: 'join', name: `P${i}`, code: list[0].me.code.toLowerCase() });
    c.me = await c.wait('joined');
    list.push(c);
  }
  return list;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('6명까지 입장, 7번째와 없는 방은 거절', async t => {
  const s = await setup(t);
  const all = await fill(s, 6);
  await all[0].wait('room', m => m.players.length === 6);
  const c = await s.open({ t: 'join', name: 'P7', code: all[0].me.code });
  assert.match((await c.wait('error')).text, /가득/);
  const d = await s.open({ t: 'join', name: 'X', code: 'ZZZZZ' });
  assert.match((await d.wait('error')).text, /없어요/);
});

test('혼자서는 시작 불가, 방장만 시작 가능', async t => {
  const s = await setup(t);
  const [a] = await fill(s, 1);
  a.send({ t: 'start' });
  assert.match((await a.wait('error')).text, /2명/);
  const b = await s.open({ t: 'join', name: 'B', code: a.me.code });
  await b.wait('joined');
  b.send({ t: 'start' });
  await sleep(80);
  assert.equal(s.server.rooms.get(a.me.code).state, 'lobby');
});

test('한 보드: 지운 타일이 6명 모두에게 반영되고, 빗나가면 멈춘다', async t => {
  const s = await setup(t);
  const all = await fill(s, 6);
  all[0].send({ t: 'start' });
  const { boards } = await all[0].wait('start');
  await sleep(60);
  const board = boards.all, i = firstMove(board), n = matchAt(board, i).length;
  all[3].send({ t: 'click', i });
  for (const c of all) assert.equal((await c.wait('hit')).score, n);
  await sleep(550);
  const now = s.server.rooms.get(all[0].me.code).board.slice();
  all[1].send({ t: 'click', i: firstMiss(now) });
  assert.equal((await all[2].wait('miss')).stun, 3000);
  all[1].send({ t: 'click', i: firstMove(now) });
  await sleep(80);
  assert.ok(!all[2].log.some(m => m.t === 'hit'));
});

test('한 보드: 간발의 차로 빼앗긴 클릭은 벌점이 없다', async t => {
  const s = await setup(t, { board: () => put([2, 5, 1], [8, 5, 1], [2, 9, 2], [8, 9, 2]) });
  const [a, b] = await fill(s, 2);
  a.send({ t: 'start' });
  await b.wait('start');
  await sleep(60);
  a.send({ t: 'click', i: at(5, 5) });
  await b.wait('hit');
  b.send({ t: 'click', i: at(5, 5) });
  await b.wait('late');
  b.send({ t: 'click', i: at(5, 9) });
  assert.equal((await b.wait('hit')).score, 2);
  const end = await b.wait('end');
  assert.deepEqual(end.ranks.map(r => r.name), ['P1', 'P2']); // 동점이면 먼저 도달한 쪽
});

test('각자 보드: 같은 배치, 서로 영향 없음, 빗나가면 10초 차감', async t => {
  const s = await setup(t);
  const [a, b] = await fill(s, 2);
  a.send({ t: 'mode', mode: 'race' });
  await b.wait('room', m => m.mode === 'race');
  a.send({ t: 'start' });
  const { boards } = await a.wait('start');
  assert.deepEqual(boards[a.me.id], boards[b.me.id]);
  await sleep(60);
  const i = firstMove(boards[a.me.id]);
  a.send({ t: 'click', i }); await b.wait('hit');
  b.send({ t: 'click', i }); await b.wait('hit', m => m.p === b.me.id);
  const after = boards[b.me.id];
  for (const c of matchAt(after, i)) after[c] = 0; // 지운 뒤의 보드에서 빗나갈 칸을 고른다
  b.send({ t: 'click', i: firstMiss(after) });
  const { left } = await b.wait('miss');
  assert.ok(left > 109_000 && left < 110_000, `${left}`);
});

test('시간이 끝나면 결과가 나오고 다시 시작할 수 있다', async t => {
  const s = await setup(t, { duration: 200 });
  const [a, b] = await fill(s, 2);
  for (let round = 0; round < 2; round++) {
    a.send({ t: 'start' });
    await b.wait('start');
    assert.equal((await b.wait('end')).ranks.length, 2);
    await b.wait('room', m => m.state === 'lobby');
  }
});

test('게임 중 끊겨도 돌아올 수 있고, 방장이 나가면 넘어간다', async t => {
  const s = await setup(t);
  const [a, b, c] = await fill(s, 3);
  a.send({ t: 'start' });
  await b.wait('start');
  b.ws.close();
  await a.wait('room', m => m.players.some(p => !p.online));
  const b2 = await s.open({ t: 'join', resume: true, code: b.me.code, token: b.me.token });
  assert.equal((await b2.wait('joined')).id, b.me.id);
  await b2.wait('start');
  a.send({ t: 'leave' });
  await c.wait('room', m => m.host === b.me.id);
});

test('모두 나가면 방이 사라진다', async t => {
  const s = await setup(t);
  const all = await fill(s, 2);
  all.forEach(c => c.send({ t: 'leave' }));
  await all[1].wait('left');
  assert.equal(s.server.rooms.size, 0);
});

test('혼자서 컴퓨터와 한 판: 추가, 빼기, 정원, 득점, 방 정리', async t => {
  for (const mode of ['shared', 'race']) {
    const s = await setup(t, { duration: 1000, botSpeed: .02 });
    const [a] = await fill(s, 1);
    for (let i = 0; i < 7; i++) a.send({ t: 'addBot', level: 'hard' });
    const full = await a.wait('room', m => m.players.length === 6);
    a.send({ t: 'removeBot', id: full.players[1].id });
    await a.wait('room', m => m.players.length === 5);
    a.send({ t: 'mode', mode });
    a.send({ t: 'start' });
    const { ranks } = await a.wait('end');
    assert.equal(ranks.length, 5);
    // 짧은 판이라 첫 클릭부터 빗나간 컴퓨터는 0점일 수 있다
    assert.ok(ranks.some(r => r.name.startsWith('컴퓨터') && r.score > 0));
    a.send({ t: 'leave' });
    await a.wait('left');
    assert.equal(s.server.rooms.size, 0);
  }
});

test('자리를 비운 사이 시작해도 돌아오면 이어서 한다', async t => {
  const s = await setup(t);
  const [a, b] = await fill(s, 2);
  b.ws.close();
  await a.wait('room', m => m.players.some(p => !p.online));
  a.send({ t: 'start' });
  await a.wait('start');
  const b2 = await s.open({ t: 'join', resume: true, code: b.me.code, token: b.me.token });
  assert.equal((await b2.wait('start')).boards.all.length, 345);
});

test('게임 중 끊긴 사람 강퇴, 끊긴 방장은 넘어간다', async t => {
  const s = await setup(t, { hostGrace: 50 });
  const [a, b, c] = await fill(s, 3);
  a.send({ t: 'start' });
  await c.wait('start');
  a.send({ t: 'kick', id: b.me.id });
  await sleep(50);
  assert.equal(s.server.rooms.get(a.me.code).players.length, 3);
  b.ws.close();
  await a.wait('room', m => m.players.some(p => !p.online));
  a.send({ t: 'kick', id: b.me.id });
  await c.wait('room', m => m.state === 'play' && m.players.length === 2);
  a.ws.close();
  await c.wait('room', m => m.host === c.me.id);
});
