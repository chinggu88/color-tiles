import { COLS, ROWS, MAX_PLAYERS, MIN_PLAYERS } from './rules.js';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

const $ = id => document.getElementById(id);
const INKS = ['', '#e23b3b', '#f58b1e', '#f4cb16', '#93d334', '#1d9150', '#4cc3ee', '#2f62d9', '#8a45c4', '#f795c4', '#86573a'];
const MARKS = ['', '●', '▲', '■', '◆', '★', '+', '×', '▼', '○', '='];
const WHY = { clear: '모두 지움', time: '시간 끝', stuck: '더 지울 수 없음' };
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

let me = null, code = '';
let room = { players: [], host: null, mode: 'shared', state: 'lobby' };
let game = null, screen = '', effects = [];
let marks = localStorage.ctMarks === '1', sound = localStorage.ctSound !== '0';

// ── 연결 ──
// 탭마다 따로 기억해서 새로고침하면 같은 자리로 돌아간다.
// 탭을 닫았다 링크로 다시 열어도 돌아가도록 브라우저에도 남기되, 다른 탭이 쓰는 자리는 가로채지 않는다.
let freeSeat = null;
function holdSeat(token) {
  freeSeat?.();
  navigator.locks?.request(`ct-${token}`, { ifAvailable: true }, () => new Promise(done => (freeSeat = done)));
}
async function reopened(invited) {
  try {
    const old = JSON.parse(localStorage.ctSeat);
    if (!navigator.locks || old.code !== invited) return null;
    const { held } = await navigator.locks.query();
    return held.some(l => l.name === `ct-${old.token}`) ? null : old;
  } catch { return null; }
}
const saved = () => { try { return JSON.parse(sessionStorage.ctSeat); } catch { return null; } };
const { createNet } = await import(SUPABASE_URL ? './net-supabase.js' : './net-local.js');
const net = createNet({
  url: SUPABASE_URL, key: SUPABASE_KEY, seat: saved, view: () => ({ room, game }),
  toast: text => toast(text), goHome: () => goHome(),
  on: new Proxy({}, { get: (_, t) => on[t] }),
});
const send = m => net.send(m);
function enter(m) {
  m.name = $('name').value.trim();
  if (!m.name) { toast('이름을 먼저 적어 주세요.'); $('name').focus(); return; }
  localStorage.ctName = m.name;
  net.enter(m);
}
function goHome() {
  if (localStorage.ctSeat === sessionStorage.ctSeat) delete localStorage.ctSeat;
  delete sessionStorage.ctSeat;
  freeSeat?.();
  if (code) $('code').value = code; // 다시 들어가기 쉽게 남겨 둔다
  me = null; game = null;
  $('result').close();
  history.replaceState(null, '', location.pathname);
  show('home');
}

const on = {
  joined(m) {
    me = m.id; code = m.code;
    sessionStorage.ctSeat = localStorage.ctSeat = JSON.stringify({ code: m.code, token: m.token });
    holdSeat(m.token);
    history.replaceState(null, '', `?room=${code}`);
    toast('');
  },
  room(m) {
    room = m;
    if (m.state === 'lobby') { game = null; show('lobby'); } else drawScores();
    drawLobby();
  },
  start(m) {
    const now = performance.now();
    $('result').close();
    effects = [];
    game = { mode: m.mode, boards: m.boards, goAt: now + m.goIn, endAt: now + m.left, total: m.total, stunUntil: now + m.stun, count: null };
    show('game');
    drawScores(); layout();
  },
  hit(m) {
    if (!game) return;
    const board = game.boards.all ?? game.boards[m.p], p = player(m.p);
    if (!board || !p) return;
    if (game.mode === 'shared' || m.p === me) {
      effects.push({ at: performance.now(), i: m.i, cells: m.cells.map(c => [c, board[c]]), mine: m.p === me, text: m.p === me ? `+${m.cells.length}` : `${p.name} +${m.cells.length}` });
    }
    for (const c of m.cells) board[c] = 0;
    p.score = m.score;
    if (m.p === me) beep(420 + m.cells.length * 110, .07);
    drawScores();
  },
  miss(m) {
    if (!game || m.p !== me) return;
    const now = performance.now();
    effects.push({ at: now, i: m.i, cells: [], miss: true, mine: true, text: m.stun ? '3초 멈춤' : '-10초' });
    if (m.stun) game.stunUntil = now + m.stun;
    else { game.endAt = now + m.left; $('time').parentElement.classList.add('hurt'); setTimeout(() => $('time').parentElement.classList.remove('hurt'), 400); }
    beep(130, .22, 'square');
  },
  late(m) { effects.push({ at: performance.now(), i: m.i, cells: [], mine: true, text: '한발 늦음' }); },
  done(m) { const p = player(m.p); if (p) { p.done = m.why; drawScores(); } },
  end(m) {
    $('ranks').replaceChildren(...m.ranks.map((r, i) => row('li', r.id === me ? 'me' : '', [['span', '', i + 1], ['span', 'name', r.name], ['span', 'pts', `${r.score}점`]])));
    const mine = m.ranks.findIndex(r => r.id === me);
    $('resultTitle').textContent = mine === 0 ? '이겼습니다!' : `${m.ranks[0].name} 승리`;
    if (mine === 0) [523, 659, 784].forEach((f, i) => setTimeout(beep, i * 110, f, .12));
    if (!$('result').open) $('result').showModal();
  },
  left() { goHome(); },
  error(m) {
    toast(m.text);
    if (m.gone || me === null) goHome();
  },
};

// ── 화면 ──
const player = id => room.players.find(p => p.id === id);
function row(tag, cls, kids) {
  const el = document.createElement(tag);
  el.className = cls;
  for (const [t, c, text] of kids) { const k = document.createElement(t); k.className = c; k.textContent = text; el.append(k); }
  return el;
}
function show(id) {
  if (screen === id) return;
  screen = id;
  for (const s of ['home', 'lobby', 'game']) $(s).hidden = s !== id;
  $('leave').hidden = id === 'home';
  if (id === 'home') drawDemo();
}
let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  clearTimeout(toastTimer);
  if (text) toastTimer = setTimeout(() => ($('toast').textContent = ''), 3500);
}

function drawLobby() {
  const host = room.host === me, n = room.players.length;
  $('roomCode').textContent = code;
  $('count').textContent = `${room.players.length} / ${MAX_PLAYERS}`;
  $('members').replaceChildren(
    ...room.players.map(p => {
      const li = row('li', '', [['span', 'name', p.name], ['span', 'tag', [p.id === me && '나', p.id === room.host && '방장', p.bot, !p.online && '자리 비움'].filter(Boolean).join(', ')]]);
      if (host && (p.bot || !p.online)) {
        const x = row('button', 'x', []);
        x.textContent = p.bot ? '빼기' : '강퇴';
        x.setAttribute('aria-label', `${p.name} ${x.textContent}`);
        x.onclick = () => send({ t: p.bot ? 'removeBot' : 'kick', id: p.id });
        li.append(x);
      }
      return li;
    }),
    ...Array.from({ length: MAX_PLAYERS - room.players.length }, () => row('li', 'open', [['span', '', '빈자리']])),
  );
  $('bots').hidden = !host;
  $('addBot').disabled = room.players.length >= MAX_PLAYERS;
  $('modes').disabled = !host;
  document.querySelector(`[name=mode][value=${room.mode}]`).checked = true;
  $('start').disabled = !host || n < MIN_PLAYERS;
  $('start').textContent = n < MIN_PLAYERS ? host ? '친구나 컴퓨터가 한 명 더 필요해요' : '한 명 더 오면 시작할 수 있어요' : host ? '게임 시작' : '방장이 시작하기를 기다리는 중';
  $('again').hidden = !host;
  $('again').disabled = n < MIN_PLAYERS;
}

// 게임 중 강퇴: 잘못 누르지 않게 두 번 눌러야 한다. 점수판은 자주 다시 그려지므로 누르는 순간 처리한다.
let kickAsk = { id: 0, until: 0 };
function kickButton(p) {
  const x = row('button', 'x', []), asked = kickAsk.id === p.id && Date.now() < kickAsk.until;
  x.textContent = asked ? '한 번 더' : '강퇴';
  x.setAttribute('aria-label', `${p.name} 강퇴${asked ? ' 확인' : ''}`);
  const press = () => {
    if (kickAsk.id === p.id && Date.now() < kickAsk.until) { kickAsk.id = 0; send({ t: 'kick', id: p.id }); return; }
    kickAsk = { id: p.id, until: Date.now() + 3000 };
    drawScores();
    setTimeout(drawScores, 3050);
  };
  x.onpointerdown = press;
  x.onclick = e => { if (!e.detail) press(); }; // 키보드
  return x;
}

function drawScores() {
  if (!game) return;
  const list = [...room.players].sort((a, b) => b.score - a.score);
  $('scores').replaceChildren(...list.map(p => {
    const el = row('li', `${p.id === me ? 'me' : ''} ${p.online ? '' : 'off'}`, []);
    el.append(row('div', 'top', [['span', 'name', p.name], ['span', 'pts', p.score]]));
    const tag = !p.online ? '자리 비움' : game.mode === 'race' && p.done ? WHY[p.done] : '';
    el.append(row('span', p.online ? 'tag' : 'tag away', [['span', '', tag]]));
    if (!tag) el.lastChild.remove();
    else if (!p.online && room.host === me) el.lastChild.append(kickButton(p));
    if (game.mode === 'race' && p.id !== me && game.boards[p.id]) {
      const c = document.createElement('canvas');
      c.width = COLS * 8; c.height = ROWS * 8;
      paintTiles(c.getContext('2d'), game.boards[p.id], 8, false, false);
      el.append(c);
    }
    return el;
  }));
}

// ── 보드 ──
const canvas = $('board'), ctx = canvas.getContext('2d');
let cell = 20, turned = false;
// 세로 화면에서는 보드를 눕혀 칸을 크게 쓴다. 규칙은 상하좌우 대칭이라 그대로다.
const pos = i => { const x = i % COLS, y = Math.floor(i / COLS); return turned ? [y, x] : [x, y]; };

function layout() {
  if (!game) return;
  // 판 도중에 사람이 줄어도 보드가 움직이지 않게 점수판 높이를 잡아 둔다
  $('scores').style.minHeight = '';
  $('scores').style.minHeight = `${$('scores').scrollHeight}px`;
  const wide = canvas.closest('.field').clientWidth;
  turned = wide < 560 && innerHeight > innerWidth;
  const [w, h] = turned ? [ROWS, COLS] : [COLS, ROWS];
  const top = $('stage').getBoundingClientRect().top + scrollY;
  cell = Math.max(14, Math.floor(Math.min(wide / w, (innerHeight - top - 16) / h)));
  const dpr = devicePixelRatio || 1;
  canvas.width = w * cell * dpr; canvas.height = h * cell * dpr;
  canvas.style.width = $('stage').style.width = $('time').parentElement.style.width = `${w * cell}px`;
  canvas.style.height = `${h * cell}px`;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function paintTile(c, x, y, s, color, withMark) {
  const g = Math.max(.5, s * .04);
  c.fillStyle = INKS[color];
  c.fillRect(x * s + g, y * s + g, s - g * 2, s - g * 2);
  c.fillStyle = '#ffffff40';
  c.fillRect(x * s + g, y * s + g, s - g * 2, s * .1);
  c.fillStyle = '#00000030';
  c.fillRect(x * s + g, (y + 1) * s - g - s * .1, s - g * 2, s * .1);
  if (withMark) {
    c.fillStyle = [3, 4, 6, 9, 2].includes(color) ? '#1b242e' : '#fff';
    c.font = `700 ${s * .56}px sans-serif`; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText(MARKS[color], (x + .5) * s, (y + .54) * s);
  }
}
function paintTiles(c, board, s, turn, withMark, cols = COLS) {
  board.forEach((v, i) => {
    let x = i % cols, y = Math.floor(i / cols);
    if (turn) [x, y] = [y, x];
    c.fillStyle = (x + y) % 2 ? '#e9edf0' : '#f8fafb';
    c.fillRect(x * s, y * s, s, s);
    if (v) paintTile(c, x, y, s, v, withMark);
  });
}

function drawEffects(now) {
  effects = effects.filter(e => now - e.at < 750);
  for (const e of effects) {
    const t = (now - e.at) / 750, [cx, cy] = pos(e.i).map(v => (v + .5) * cell);
    ctx.globalAlpha = Math.max(0, 1 - t * 2);
    for (const [c, color] of e.cells) {
      const [x, y] = pos(c);
      ctx.strokeStyle = INKS[color]; ctx.lineWidth = cell * .22;
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo((x + .5) * cell, (y + .5) * cell); ctx.stroke();
      ctx.save();
      ctx.translate((x + .5) * cell, (y + .5) * cell);
      if (!calm) ctx.scale(1 + t * .7, 1 + t * .7);
      ctx.translate(-cell / 2, -cell / 2);
      paintTile(ctx, 0, 0, cell, color, false);
      ctx.restore();
    }
    ctx.globalAlpha = Math.min(1, 2 - t * 2);
    ctx.font = `800 ${Math.max(13, cell * (e.mine ? .62 : .46))}px "Apple SD Gothic Neo", "Malgun Gothic", sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const half = ctx.measureText(e.text).width / 2 + 4, w = canvas.clientWidth;
    const x = Math.min(w - half, Math.max(half, cx)), y = Math.max(12, cy - (calm ? 0 : t * cell * .6));
    ctx.lineWidth = 4; ctx.lineJoin = 'round'; ctx.strokeStyle = '#fff';
    ctx.strokeText(e.text, x, y);
    ctx.fillStyle = e.miss ? '#d42f2f' : '#1b242e';
    ctx.fillText(e.text, x, y);
    ctx.globalAlpha = 1;
  }
}

function tick(now) {
  requestAnimationFrame(tick);
  if (!game) return;
  paintTiles(ctx, game.boards.all ?? game.boards[me], cell, turned, marks);
  drawEffects(now);

  const wait = game.goAt - now, left = Math.max(0, wait > 0 ? game.total : game.endAt - now);
  const sec = Math.ceil(left / 1000);
  $('time').textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  $('bar').style.transform = `scaleX(${Math.min(1, left / game.total)})`;
  $('time').parentElement.classList.toggle('low', left < 15_000);

  let text = '', stun = false;
  const done = player(me)?.done;
  if (wait > 0) {
    text = String(Math.ceil(wait / 1000));
    if (game.count !== text) { game.count = text; beep(440, .08); }
  } else if (done) text = `${WHY[done]}. 다른 사람을 기다리는 중`;
  else if (now < game.stunUntil) { text = String(Math.ceil((game.stunUntil - now) / 1000)); stun = true; }
  if ($('veil').textContent !== text) $('veil').textContent = text;
  $('veil').classList.toggle('stun', stun);
}

canvas.addEventListener('pointerdown', e => {
  if (!game || e.button) return;
  const now = performance.now();
  if (now < game.goAt || now < game.stunUntil) return;
  let x = Math.floor(e.offsetX / cell), y = Math.floor(e.offsetY / cell);
  if (turned) [x, y] = [y, x];
  if (x < 0 || y < 0 || x >= COLS || y >= ROWS) return;
  const i = y * COLS + x;
  if ((game.boards.all ?? game.boards[me])[i] === 0) send({ t: 'click', i });
});

function drawDemo() {
  const c = $('demo'), s = 40, cols = 11;
  c.width = cols * s; c.height = 5 * s;
  const b = Array(55).fill(0);
  [[5, 0, 7], [2, 2, 1], [8, 2, 1], [5, 4, 3], [0, 0, 5], [1, 0, 9], [9, 0, 2], [10, 1, 6], [0, 3, 8], [1, 4, 2], [3, 4, 6], [8, 4, 5], [10, 4, 4], [3, 0, 4], [10, 3, 10]].forEach(([x, y, v]) => (b[y * cols + x] = v));
  const g = c.getContext('2d');
  paintTiles(g, b, s, false, marks, cols);
  g.strokeStyle = INKS[1]; g.lineWidth = 6;
  g.beginPath(); g.moveTo(3 * s, 2.5 * s); g.lineTo(8 * s, 2.5 * s); g.stroke();
  g.fillStyle = '#fff'; g.strokeStyle = '#1b242e'; g.lineWidth = 4;
  g.beginPath(); g.arc(5.5 * s, 2.5 * s, 11, 0, 7); g.fill(); g.stroke();
}

// ── 소리 ──
let audio;
function beep(freq, len, type = 'triangle') {
  if (!sound || !audio) return;
  const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime;
  o.type = type; o.frequency.value = freq;
  g.gain.setValueAtTime(.12, t); g.gain.exponentialRampToValueAtTime(.001, t + len);
  o.connect(g).connect(audio.destination); o.start(t); o.stop(t + len);
}
addEventListener('pointerdown', () => { audio ??= new AudioContext(); audio.resume(); });

// ── 버튼 ──
$('create').onclick = () => enter({ t: 'create' });
$('joinForm').onsubmit = e => {
  e.preventDefault();
  const c = $('code').value.trim().toUpperCase();
  if (c.length !== 5) { toast('방 코드는 5글자예요.'); $('code').focus(); return; }
  enter({ t: 'join', code: c });
};
$('start').onclick = $('again').onclick = () => send({ t: 'start' });
$('toLobby').onclick = () => $('result').close();
$('leave').onclick = () => send({ t: 'leave' });
$('addBot').onclick = () => send({ t: 'addBot', level: $('level').value });
$('modes').onchange = e => send({ t: 'mode', mode: e.target.value });
$('copy').onclick = async () => {
  const link = net.link(code);
  try { await navigator.clipboard.writeText(link); toast('초대 링크를 복사했어요.'); }
  catch { prompt('이 링크를 복사해서 보내 주세요.', link); } // http로 열면 자동 복사가 막힌다
};
function toggles() {
  $('marks').setAttribute('aria-pressed', marks);
  $('sound').setAttribute('aria-pressed', sound);
}
$('marks').onclick = () => { marks = !marks; localStorage.ctMarks = marks ? '1' : '0'; toggles(); if (screen === 'home') drawDemo(); };
$('sound').onclick = () => { sound = !sound; localStorage.ctSound = sound ? '1' : '0'; toggles(); };
addEventListener('resize', layout);

// ── 시작 ──
toggles();
$('name').value = localStorage.ctName ?? '';
const invited = new URLSearchParams(location.search).get('room')?.toUpperCase();
$('code').value = invited ?? '';
const mine = saved();
const seat = mine && (!invited || invited === mine.code) ? mine : await reopened(invited);
if (seat) net.enter({ t: 'join', resume: true, ...seat });
else show('home');
requestAnimationFrame(tick);
