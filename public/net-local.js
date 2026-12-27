// server.js와 WebSocket으로 이야기한다.
export function createNet({ on, seat, toast, goHome }) {
  let ws, retry = 0, lostAt = 0, base = location.origin;

  function connect(first) {
    const sock = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
    sock.onopen = () => { retry = 0; sock.send(JSON.stringify(first)); };
    sock.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.t === 'hello') { if (m.origin) base = m.origin; } else on[m.t]?.(m);
    };
    sock.onclose = () => {
      if (sock !== ws) return;
      ws = null;
      if (!seat()) { toast('서버에 연결하지 못했어요. 잠시 뒤 다시 눌러 주세요.'); return; }
      if (!retry) lostAt = Date.now();
      if (Date.now() - lostAt > 60_000) { goHome(); toast('연결이 끊겼어요.'); return; }
      toast('다시 연결하는 중이에요.');
      setTimeout(() => connect({ t: 'join', resume: true, ...seat() }), Math.min(3000, 300 * 2 ** retry++));
    };
  }

  return {
    link: code => `${base}/?room=${code}`,
    enter(m) { if (ws?.readyState === 1) ws.send(JSON.stringify(m)); else connect(m); },
    send(m) { if (ws?.readyState === 1) ws.send(JSON.stringify(m)); else if (m.t === 'leave') goHome(); },
  };
}
