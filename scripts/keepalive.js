// 무료 슈파베이스 프로젝트가 멈추지 않도록 실제 요청을 보낸다.
// 방을 하나 만들고, 상태를 읽고, 나간다. 나가면 방은 지워진다.
import { SUPABASE_URL, SUPABASE_KEY } from '../public/config.js';

async function ct(m) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/ct`, {
    method: 'POST',
    headers: { apikey: SUPABASE_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ m }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 200)}`);
  const data = JSON.parse(text);
  if (data.error) throw new Error(data.error);
  return data;
}

const { code, token } = await ct({ t: 'create', name: '점검' });
for (let i = 0; i < 3; i++) await ct({ t: 'sync', code, token });
await ct({ t: 'leave', code, token });
console.log('슈파베이스가 정상으로 응답했습니다.');
