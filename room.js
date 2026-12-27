// 방 하나의 상태와 판정. 모든 판정은 서버가 한다.
import { randomUUID } from 'node:crypto';
import {
  makeBoard, matchAt, hasMove, MIN_PLAYERS, MAX_PLAYERS, TILES,
  DURATION, COUNTDOWN, MISS_TIME, MISS_STUN, BOTS,
} from './public/rules.js';

const LATE_GRACE = 500;    // 한 보드에서 간발의 차로 빼앗긴 클릭은 벌점 없음
const LOBBY_GRACE = 600_000; // 대기실에서 자리를 비워도 되는 시간

const DUMMY = { send() {}, close() {} };

export class Room {
  constructor(code, { duration = DURATION, countdown = COUNTDOWN, board = makeBoard, botSpeed = 1, hostGrace = 60_000, onEmpty = () => {} } = {}) {
    Object.assign(this, { code, duration, countdown, newBoard: board, botSpeed, hostGrace, onEmpty });
    this.players = [];
    this.host = null;
    this.mode = 'shared'; // shared: 한 보드 쟁탈, race: 같은 배치를 각자
    this.state = 'lobby';
    this.nextId = 1;
  }

  // ── 입장과 퇴장 ──
  add(name, conn) {
    if (this.state === 'play') return { error: '이미 게임이 진행 중인 방이에요. 끝난 뒤에 다시 들어와 주세요.' };
    if (this.players.length >= MAX_PLAYERS) return { error: `방이 가득 찼어요. 최대 ${MAX_PLAYERS}명까지예요.` };
    const p = { id: this.nextId++, token: randomUUID(), name, conn, score: 0, lastAt: 0, done: null };
    this.players.push(p);
    this.host ??= p.id;
    this.welcome(p);
    return { player: p };
  }

  addBot(p, level) {
    if (p.id !== this.host || this.state !== 'lobby' || !Object.hasOwn(BOTS, level) || this.players.length >= MAX_PLAYERS) return;
    let n = 1;
    while (this.players.some(q => q.name === `컴퓨터 ${n}`)) n++;
    this.players.push({ id: this.nextId++, token: randomUUID(), name: `컴퓨터 ${n}`, bot: level, conn: DUMMY, score: 0, lastAt: 0, done: null });
    this.sync();
  }

  removeBot(p, id) {
    const bot = this.players.find(q => q.bot && q.id === id);
    if (bot && p.id === this.host && this.state === 'lobby') this.remove(bot);
  }

  // 자리를 비운 사람은 게임 중에도 방장이 내보낼 수 있다. 접속 중인 사람은 내보낼 수 없다.
  kick(p, id) {
    const gone = this.players.find(q => q.id === id && !q.conn);
    if (gone && p.id === this.host) this.remove(gone);
  }

  // 사람이 누르는 것과 같은 click()을 거치므로 벌칙도 똑같이 받는다
  playBot(p) {
    clearTimeout(p.botTimer);
    if (this.state !== 'play' || p.done || !this.players.includes(p)) return;
    const { gap, miss } = BOTS[p.bot];
    const wait = Math.max(0, this.goAt - Date.now()) + gap * this.botSpeed * (.6 + Math.random() * .8);
    p.botTimer = setTimeout(() => {
      const wantMiss = Math.random() < miss, picks = [];
      p.board.forEach((v, i) => { if (v === 0 && !matchAt(p.board, i).length === wantMiss) picks.push(i); });
      if (picks.length) this.click(p, picks[Math.floor(Math.random() * picks.length)]);
      this.playBot(p);
    }, wait).unref();
  }

  rejoin(token, conn) {
    const p = this.players.find(q => q.token === token);
    if (!p) return null;
    clearTimeout(p.dropTimer);
    const old = p.conn;
    p.conn = conn;
    old?.close();
    this.welcome(p);
    if (this.state === 'play') p.conn.send(this.snapshot(p));
    return p;
  }

  welcome(p) {
    p.conn.send({ t: 'joined', id: p.id, code: this.code, token: p.token });
    this.sync();
  }

  disconnect(p, conn) {
    if (p.conn !== conn) return; // 이미 새 연결로 돌아옴
    p.conn = null;
    if (this.state === 'lobby') this.dropLater(p);
    setTimeout(() => { // 방장이 안 돌아오면 접속 중인 사람에게 방장을 넘긴다
      const heir = this.players.find(q => !q.bot && q.conn);
      if (!p.conn && this.host === p.id && heir) { this.host = heir.id; this.sync(); }
    }, this.hostGrace).unref();
    this.sync();
  }

  dropLater(p) {
    clearTimeout(p.dropTimer);
    p.dropTimer = setTimeout(() => this.remove(p), LOBBY_GRACE).unref();
  }

  remove(p) {
    clearTimeout(p.dropTimer);
    this.players = this.players.filter(q => q !== p);
    if (this.host === p.id) {
      const people = this.players.filter(q => !q.bot);
      this.host = (people.find(q => q.conn) ?? people[0])?.id ?? null;
    }
    if (this.host === null) { // 사람이 모두 나가면 컴퓨터만 남기지 않는다
      clearTimeout(this.timer);
      this.players = [];
      this.onEmpty();
      return;
    }
    this.sync();
    if (this.state === 'play') this.check();
  }

  // ── 방장 조작 ──
  setMode(p, mode) {
    if (p.id !== this.host || this.state !== 'lobby' || !['shared', 'race'].includes(mode)) return;
    this.mode = mode;
    this.sync();
  }

  start(p) {
    if (p.id !== this.host || this.state !== 'lobby') return;
    if (this.players.length < MIN_PLAYERS) {
      p.conn.send({ t: 'error', text: `${MIN_PLAYERS}명 이상 모여야 시작할 수 있어요.` });
      return;
    }
    for (const q of this.players) clearTimeout(q.dropTimer); // 자리를 비운 사람도 돌아오면 이어서 한다
    const board = this.newBoard();
    this.state = 'play';
    this.goAt = Date.now() + this.countdown;
    this.removed = []; // 최근에 지워진 타일 [시각, 위치, 색]
    this.board = board;
    for (const q of this.players) {
      Object.assign(q, { score: 0, lastAt: 0, done: null, stunUntil: 0, endAt: this.goAt + this.duration });
      q.board = this.mode === 'shared' ? board : board.slice();
    }
    this.sync();
    for (const q of this.players) q.conn?.send(this.snapshot(q));
    this.arm();
    for (const q of this.players) if (q.bot) this.playBot(q);
  }

  // ── 진행 ──
  snapshot(p) {
    const now = Date.now();
    return {
      t: 'start', mode: this.mode,
      goIn: this.goAt - now, left: p.endAt - now, total: this.duration, stun: Math.max(0, p.stunUntil - now),
      boards: this.mode === 'shared' ? { all: this.board } : Object.fromEntries(this.players.map(q => [q.id, q.board])),
    };
  }

  click(p, i) {
    const now = Date.now();
    if (this.state !== 'play' || now < this.goAt || p.done || now >= p.endAt || now < p.stunUntil) return;
    if (!Number.isInteger(i) || i < 0 || i >= p.board.length || p.board[i] !== 0) return;

    const cells = matchAt(p.board, i);
    if (cells.length) {
      for (const c of cells) {
        if (this.mode === 'shared') this.removed.push([now, c, p.board[c]]);
        p.board[c] = 0;
      }
      p.score += cells.length;
      p.lastAt = now;
      this.cast({ t: 'hit', p: p.id, i, cells, score: p.score });
      this.check();
      return;
    }

    if (this.mode === 'shared') {
      this.removed = this.removed.filter(r => now - r[0] < LATE_GRACE);
      if (this.removed.length) {
        const before = this.board.slice();
        for (const [, c, color] of this.removed) before[c] = color;
        if (before[i] !== 0 || matchAt(before, i).length) { p.conn?.send({ t: 'late', i }); return; }
      }
      p.stunUntil = now + MISS_STUN;
      this.cast({ t: 'miss', p: p.id, i, stun: MISS_STUN });
    } else {
      p.endAt -= MISS_TIME;
      this.cast({ t: 'miss', p: p.id, i, left: Math.max(0, p.endAt - now) });
      this.check();
    }
  }

  // 끝난 사람과 끝난 판을 가려낸다
  check() {
    if (this.state !== 'play') return;
    const now = Date.now();
    for (const p of this.players) {
      if (p.done) continue;
      if (p.board.every(v => v === 0)) p.done = 'clear';
      else if (now >= p.endAt) p.done = 'time';
      else if (!hasMove(p.board)) p.done = 'stuck';
      if (p.done) this.cast({ t: 'done', p: p.id, why: p.done });
    }
    const perfect = this.mode === 'race' && this.players.some(p => p.score === TILES);
    if (perfect || this.players.every(p => p.done)) this.finish();
    else this.arm();
  }

  arm() {
    clearTimeout(this.timer);
    const next = Math.min(...this.players.filter(p => !p.done).map(p => p.endAt));
    this.timer = setTimeout(() => this.check(), Math.max(0, next - Date.now()) + 5).unref();
  }

  finish() {
    clearTimeout(this.timer);
    this.state = 'lobby';
    // 점수가 같으면 그 점수에 먼저 도달한 사람이 앞선다
    const sorted = [...this.players].sort((a, b) => b.score - a.score || a.lastAt - b.lastAt);
    this.cast({ t: 'end', mode: this.mode, ranks: sorted.map(p => ({ id: p.id, name: p.name, score: p.score, why: p.done })) });
    for (const p of this.players) if (!p.conn) this.dropLater(p);
    this.sync();
  }

  // ── 전송 ──
  cast(msg) { for (const p of this.players) p.conn?.send(msg); }

  sync() {
    this.cast({
      t: 'room', host: this.host, mode: this.mode, state: this.state,
      players: this.players.map(p => ({ id: p.id, name: p.name, score: p.score, online: !!p.conn, done: p.done, bot: p.bot && BOTS[p.bot].label })),
    });
  }
}
