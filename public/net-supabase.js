// 슈파베이스와 이야기한다. 요청은 public.ct 함수로 보내고, 남의 소식은 실시간 채널로 받는다.
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.121.0/+esm';
import { BOTS, matchAt } from './rules.js';

const TICK = 4000;

export function createNet({ url, key, on, seat, toast, goHome, view }) {
  const supa = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  let me = null; // { code, token, id }
  let channel, topic, ticker, gapTimer, endTimer, hiddenAt = 0;
  let version = 0, waiting = new Map(), offset = 0, bestTrip = Infinity;
  let queue = Promise.resolve();
  const busy = new Set(); // 응답을 기다리는 칸. 두 번 눌러 벌칙을 받지 않게 한다
  const bots = new Map();

  const left = at => at - Date.now() - offset;

  async function call(m) {
    const sent = Date.now();
    const { data, error } = await supa.rpc('ct', { m: { ...me, ...m } }).abortSignal(AbortSignal.timeout(8000));
    if (error) throw error;
    const trip = Date.now() - sent;
    if (trip < bestTrip) { bestTrip = trip; offset = data.now + trip / 2 - Date.now(); }
    return data;
  }

  async function ask(m) {
    const who = me;
    let r;
    try { r = await call(m); } catch (e) {
      console.warn(e);
      if (who !== me) return;
      if (!me) toast('서버에 연결하지 못했어요. 잠시 뒤 다시 눌러 주세요.');
      else if (!document.hidden) toast('다시 연결하는 중이에요.'); // 자리는 지키고 4초마다 다시 시도한다
      return;
    }
    if (who !== me) return; // 그사이 방을 나갔다
    if (r.error) { if (r.gone) reset(); on.error({ text: r.error, gone: r.gone }); return; }
    if (r.state) seated(r);
    else {
      r.events.forEach(receive);
      if (r.v > version) watchGap();
    }
  }

  // ── 소식을 번호 순서대로 적용 ──
  function receive(e) {
    if (!e.v) { on[e.t]?.(e); return; } // 나에게만 온 답
    if (e.v <= version) return;
    waiting.set(e.v, e);
    while (waiting.has(version + 1)) {
      const next = waiting.get(version + 1);
      waiting.delete(++version);
      apply(next);
    }
    if (waiting.size) watchGap();
  }
  function watchGap() {
    const at = version;
    clearTimeout(gapTimer);
    gapTimer = setTimeout(() => { if (me && version === at) ask({ t: 'sync' }); }, 700);
  }
  function apply(e) {
    if (e.t === 'start') {
      const boards = e.boards ?? (e.mode === 'shared' ? { all: e.board } : Object.fromEntries(view().room.players.map(p => [p.id, e.board.slice()])));
      on.start({ mode: e.mode, boards, total: e.total, goIn: left(e.goAt), left: left(e.endAt), stun: Math.max(0, left(e.until)) });
      armEnd(e.endAt);
    } else if (e.t === 'miss') {
      on.miss({ ...e, stun: e.until && Math.max(0, left(e.until)), left: e.endAt && Math.max(0, left(e.endAt)) });
      if (e.endAt && e.p === me.id) armEnd(e.endAt);
    } else on[e.t]?.(e);
    driveBots();
  }
  function armEnd(at) {
    clearTimeout(endTimer);
    endTimer = setTimeout(() => ask({ t: 'tick' }), Math.max(0, left(at)) + 150);
  }

  function listen() {
    channel = supa.channel(topic)
      .on('broadcast', { event: 'm' }, ({ payload }) => receive(payload))
      .subscribe(status => { if (status === 'SUBSCRIBED') ask({ t: 'sync' }); });
  }

  // 휴대폰은 다른 앱으로 가면 연결을 끊는다. 돌아오면 바로 알리고 채널을 새로 연다.
  async function comeBack() {
    if (!me) return;
    const who = me, away = Date.now() - hiddenAt;
    ask({ t: 'sync' });
    if (away < 5000 && channel?.state === 'joined') return;
    const old = channel;
    channel = null;
    if (old) await supa.removeChannel(old).catch(() => {});
    if (who === me && !channel) listen();
  }

  function seated(r) {
    if (!me) {
      me = { code: r.code, token: r.token, id: r.id };
      on.joined({ id: r.id, code: r.code, token: r.token });
      // 채널이 붙기 전의 소식은 놓치므로, 붙은 뒤에 상태를 다시 받는다
      topic = r.topic;
      listen();
      ticker = setInterval(() => ask({ t: 'tick' }), TICK);
    }
    const s = r.state, playing = !!view().game;
    if (s.v < version || (s.v === version && version)) return;
    version = s.v;
    for (const v of waiting.keys()) if (v <= version) waiting.delete(v);
    if (playing && !s.start && s.end) on.end(s.end);
    on.room(s.room);
    if (s.start) apply(s.start);
    driveBots();
  }

  function reset() {
    if (channel) supa.removeChannel(channel);
    clearInterval(ticker); clearTimeout(gapTimer); clearTimeout(endTimer);
    bots.forEach(clearTimeout); bots.clear(); busy.clear(); waiting.clear();
    me = channel = null; version = 0; queue = Promise.resolve();
  }

  // ── 컴퓨터 상대: 접속 중인 사람 중 번호가 가장 앞선 쪽이 대신 눌러 준다 ──
  function driveBots() {
    const { room, game } = view();
    const driver = room.players.find(p => !p.bot && p.online)?.id;
    for (const p of room.players) if (p.bot && game && driver === me?.id && !bots.has(p.id)) planBot(p.id);
  }
  function planBot(id) {
    const bot = view().room.players.find(p => p.id === id), game = view().game;
    const { gap, miss } = BOTS[bot.level];
    const wait = Math.max(0, game.goAt - performance.now()) + gap * (.6 + Math.random() * .8);
    bots.set(id, setTimeout(() => {
      bots.delete(id);
      const now = view(), board = now.game && (now.game.boards.all ?? now.game.boards[id]);
      const p = now.room.players.find(q => q.id === id);
      if (!me || !board || !p || p.done) return;
      const wantMiss = Math.random() < miss, picks = [];
      board.forEach((v, i) => { if (v === 0 && !matchAt(board, i).length === wantMiss) picks.push(i); });
      if (picks.length) ask({ t: 'bot', id, i: picks[Math.floor(Math.random() * picks.length)] });
      driveBots();
    }, wait));
  }

  document.addEventListener('visibilitychange', () => { if (document.hidden) hiddenAt = Date.now(); else comeBack(); });
  addEventListener('online', comeBack);

  return {
    link: code => `${location.origin}${location.pathname}?room=${code}`,
    enter: ask,
    send(m) {
      if (!me) return;
      if (m.t === 'leave') { call(m).catch(() => {}); reset(); goHome(); return; }
      if (m.t !== 'click') { ask(m); return; }
      if (busy.has(m.i)) return;
      busy.add(m.i);
      queue = queue.then(() => ask(m)).finally(() => busy.delete(m.i)); // 누른 순서를 지킨다
    },
  };
}
