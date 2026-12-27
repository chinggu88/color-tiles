import test from 'node:test';
import assert from 'node:assert/strict';
import { COLS, ROWS, TILES, makeBoard, matchAt, hasMove } from '../public/rules.js';
import { openDb } from './db.js';

const FAST = 'create or replace function ct.countdown() returns int language sql immutable as \'select 0\';';
const at = (x, y) => y * COLS + x;
const firstMove = b => b.findIndex((v, i) => v === 0 && matchAt(b, i).length);
const firstMiss = b => b.findIndex((v, i) => v === 0 && !matchAt(b, i).length);
const pick = (r, t) => r.events.find(e => e.t === t);

async function fill(call, n) {
  const list = [];
  for (let i = 1; i <= n; i++) {
    const r = await call(i === 1 ? { t: 'create', name: 'P1' } : { t: 'join', name: `P${i}`, code: list[0].code.toLowerCase() });
    list.push({ ...r, send: m => call({ code: r.code, token: r.token, ...m }) });
  }
  return list;
}

test('DB 규칙이 브라우저 규칙과 같다', async () => {
  const { db } = await openDb();
  for (let k = 0; k < 8; k++) {
    const b = makeBoard().map(v => (Math.random() < k / 8 ? 0 : v));
    const { rows } = await db.query('select ct.match_at($1::smallint[], g) m from generate_series(0, 344) g order by g', [`{${b}}`]);
    rows.forEach((r, i) => assert.deepEqual([...r.m].sort(), matchAt(b, i).sort()));
    assert.equal((await db.query('select ct.has_move($1::smallint[]) h', [`{${b}}`])).rows[0].h, hasMove(b));
  }
  const made = (await db.query('select ct.make_board() b')).rows[0].b;
  assert.equal(made.length, COLS * ROWS);
  for (let c = 1; c <= 10; c++) assert.equal(made.filter(v => v === c).length, TILES / 10);
});

test('밖에서는 public.ct만 부를 수 있다', async () => {
  const { db } = await openDb();
  await db.exec('set role anon');
  await assert.rejects(db.query('select * from ct.players'), /permission denied/);
  await assert.rejects(db.query('select ct.make_board()'), /permission denied/);
  assert.ok((await db.query(`select public.ct('{"t":"create","name":"a"}') r`)).rows[0].r.token);
});

test('6명 정원, 없는 방, 잘못된 토큰, 방장 권한', async () => {
  const { call } = await openDb();
  const all = await fill(call, 6);
  assert.equal(all[5].state.room.players.length, 6);
  assert.ok(!JSON.stringify(all[5].state).includes(all[0].token));
  assert.match((await call({ t: 'join', name: 'x', code: all[0].code })).error, /가득/);
  assert.match((await call({ t: 'join', name: 'x', code: 'ZZZZZ' })).error, /없어요/);
  assert.ok((await call({ t: 'click', i: 1, code: all[0].code, token: 'nope' })).gone);
  assert.deepEqual((await all[1].send({ t: 'start' })).events, []);
  const [solo] = await fill(call, 1);
  assert.match((await solo.send({ t: 'start' })).error, /2명/);
});

test('한 보드: 득점, 간발의 차, 빗나감, 알림 번호가 이어진다', async () => {
  const { db, call } = await openDb(FAST);
  const [a, b] = await fill(call, 2);
  const s = pick(await a.send({ t: 'start' }), 'start');
  // 지운 뒤 드러난 타일로 다시 맞는 칸은 빼고 고른다
  const i = s.board.findIndex((v, k) => {
    const cells = matchAt(s.board, k);
    return cells.length && !matchAt(s.board.map((w, c) => (cells.includes(c) ? 0 : w)), k).length;
  });
  const n = matchAt(s.board, i).length;
  assert.equal(pick(await a.send({ t: 'click', i }), 'hit').score, n);
  assert.ok(pick(await b.send({ t: 'click', i }), 'late'));
  await new Promise(r => setTimeout(r, 1050));
  const now = (await b.send({ t: 'sync' })).state.start.boards.all;
  assert.ok(pick(await b.send({ t: 'click', i: firstMiss(now) }), 'miss').until);
  assert.deepEqual((await b.send({ t: 'click', i: firstMove(now) })).events, []); // 멈춘 동안은 무시
  const vs = (await db.query('select payload from realtime.log order by n')).rows.map(r => r.payload.v);
  assert.deepEqual(vs, vs.map((_, k) => k + 1));
});

test('각자 보드: 서로 영향 없고 10초 차감', async () => {
  const { call } = await openDb(FAST);
  const [a, b] = await fill(call, 2);
  await a.send({ t: 'mode', mode: 'race' });
  const s = pick(await a.send({ t: 'start' }), 'start'), i = firstMove(s.board);
  assert.ok(pick(await a.send({ t: 'click', i }), 'hit'));
  assert.ok(pick(await b.send({ t: 'click', i }), 'hit'));
  for (const c of matchAt(s.board, i)) s.board[c] = 0; // 지운 뒤의 보드에서 빗나갈 칸을 고른다
  assert.equal(pick(await b.send({ t: 'click', i: firstMiss(s.board) }), 'miss').endAt, s.endAt - 10000);
});

test('끝까지 지우면 결과가 나오고 다시 시작된다. 컴퓨터 추가와 대리 클릭', async () => {
  const { db, call } = await openDb(FAST);
  const [a] = await fill(call, 1);
  for (let k = 0; k < 7; k++) await a.send({ t: 'addBot', level: 'hard' });
  let room = (await a.send({ t: 'sync' })).state.room;
  assert.equal(room.players.length, 6);
  for (const p of room.players.slice(2)) await a.send({ t: 'removeBot', id: p.id });
  for (let round = 0; round < 2; round++) {
    const board = pick(await a.send({ t: 'start' }), 'start').board;
    let end, k = 0, slow = 0;
    while (!end) {
      await db.exec('update ct.players set seen = 0 where bot is not null');
      const t0 = performance.now();
      const r = await a.send({ ...(k++ % 2 ? { t: 'bot', id: room.players[1].id } : { t: 'click' }), i: firstMove(board) });
      slow = Math.max(slow, performance.now() - t0);
      pick(r, 'hit').cells.forEach(c => (board[c] = 0));
      end = pick(r, 'end');
    }
    assert.equal(end.ranks.reduce((n, r) => n + r.score, 0), board.length - 145 - board.filter(Boolean).length);
    assert.ok(slow < 500, `가장 느린 클릭 ${slow}ms`);
  }
});

test('시간 종료, 끊김 표시, 복귀, 방장 넘기기, 방 삭제', async () => {
  const { db, call } = await openDb(FAST);
  const [a, b] = await fill(call, 2);
  await a.send({ t: 'start' });
  await db.exec('update ct.players set seen = 0 where id = 1');
  assert.equal(pick(await b.send({ t: 'tick' }), 'room').players[0].online, false);
  assert.equal(pick(await a.send({ t: 'join', resume: true }), 'room').players[0].online, true);
  await db.exec('update ct.players set end_at = 0');
  assert.equal(pick(await b.send({ t: 'tick' }), 'end').ranks.length, 2);
  assert.equal(pick(await a.send({ t: 'leave' }), 'room').host, b.id);
  await b.send({ t: 'leave' });
  assert.equal((await db.query('select * from ct.rooms')).rows.length, 0);
});

test('자리를 비운 사이 시작해도 빠지지 않고, 돌아오면 이어서 한다', async () => {
  const { db, call } = await openDb(FAST);
  const [a, b, c] = await fill(call, 3);
  await db.exec(`update ct.players set seen = ct.ms() - 20000 where id = 2`);
  assert.equal(pick(await a.send({ t: 'tick' }), 'room').players[1].online, false);
  const s = await a.send({ t: 'start' });
  assert.equal(pick(s, 'room').players.length, 3);
  const back = await b.send({ t: 'sync' });
  assert.equal(back.state.start.boards.all.length, 345);
  assert.ok(pick(await b.send({ t: 'click', i: firstMove(back.state.start.boards.all) }), 'hit'));
  assert.equal((await c.send({ t: 'sync' })).state.room.players[1].online, true);
});

test('강퇴: 방장만, 자리를 비운 사람만, 게임 중에도', async () => {
  const { db, call } = await openDb(FAST);
  const [a, b, c] = await fill(call, 3);
  await a.send({ t: 'start' });
  assert.deepEqual((await a.send({ t: 'kick', id: b.id })).events, []); // 접속 중이면 안 된다
  await db.exec('update ct.players set online = false where id = 2');
  assert.deepEqual((await c.send({ t: 'kick', id: b.id })).events, []); // 방장이 아니면 안 된다
  const room = pick(await a.send({ t: 'kick', id: b.id }), 'room');
  assert.deepEqual(room.players.map(p => p.name), ['P1', 'P3']);
  assert.equal(room.state, 'play');
  assert.ok((await b.send({ t: 'sync' })).gone);
});

test('방장이 1분 넘게 비우면 방장이 넘어간다', async () => {
  const { db, call } = await openDb();
  const [a, b] = await fill(call, 2);
  await db.exec('update ct.players set seen = ct.ms() - 30000 where id = 1');
  assert.equal(pick(await b.send({ t: 'tick' }), 'room').host, a.id);
  await db.exec('update ct.players set seen = ct.ms() - 61000 where id = 1');
  assert.equal(pick(await b.send({ t: 'tick' }), 'room').host, b.id);
  assert.deepEqual((await b.send({ t: 'tick' })).events, []);
});
