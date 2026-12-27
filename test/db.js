// 테스트용: 메모리 안의 Postgres에 schema.sql을 올린다. realtime.send만 흉내 낸다.
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';

export async function openDb(extra = '') {
  const db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create schema realtime;
    create table realtime.log (n serial, payload jsonb, topic text);
    create function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void
      language sql as 'insert into realtime.log (payload, topic) values ($1, $3)';`);
  await db.exec(await readFile(new URL('../supabase/schema.sql', import.meta.url), 'utf8'));
  if (extra) await db.exec(extra);
  const call = async m => (await db.query('select public.ct($1::jsonb) as r', [JSON.stringify(m)])).rows[0].r;
  return { db, call };
}
