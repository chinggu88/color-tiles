// 외부 패키지 없이 쓰는 최소 WebSocket 서버. 짧은 텍스트 메시지만 다룬다.
import { createHash } from 'node:crypto';

const MAX = 2048;

function frame(op, data) {
  const n = data.length;
  let head;
  if (n < 126) head = Buffer.from([0x80 | op, n]);
  else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, data]);
}

export function acceptWebSocket(req, socket, { onMessage, onClose }) {
  const key = req.headers['sec-websocket-key'];
  if (!key || req.headers.upgrade?.toLowerCase() !== 'websocket') { socket.destroy(); return null; }
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);

  let buf = Buffer.alloc(0), alive = true, closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    clearInterval(beat);
    socket.destroy();
    onClose();
  };
  // 응답이 끊긴 상대는 30초 안에 정리한다
  const beat = setInterval(() => {
    if (!alive) return finish();
    alive = false;
    socket.write(frame(9, Buffer.alloc(0)));
  }, 15_000).unref();

  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (!closed && buf.length >= 2) {
      const op = buf[0] & 15;
      let len = buf[1] & 127, at = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2); at = 4;
      }
      // 조각난 메시지, 마스크 없는 메시지, 너무 긴 메시지는 받지 않는다
      if (!(buf[0] & 128) || !(buf[1] & 128) || len > MAX) return finish();
      if (buf.length < at + 4 + len) return;
      const mask = buf.subarray(at, at + 4);
      const data = Buffer.from(buf.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(at + 4 + len);
      if (op === 1) onMessage(data.toString('utf8'));
      else if (op === 8) return finish();
      else if (op === 9) socket.write(frame(10, data));
      else if (op === 10) alive = true;
    }
  });
  socket.on('close', finish);
  socket.on('end', finish);
  socket.on('error', finish);

  return {
    send(obj) { if (!closed) socket.write(frame(1, Buffer.from(JSON.stringify(obj)))); },
    close: finish,
  };
}
