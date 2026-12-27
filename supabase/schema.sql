-- 컬러타일 대전: 방과 판정. Supabase 대시보드의 SQL Editor에 전체를 붙여 넣고 Run.
-- 다시 실행해도 된다. 진행 중이던 방은 지워진다.
-- 표와 내부 함수는 ct 스키마에 숨기고, 밖에서는 public.ct(m) 하나만 부를 수 있다.

drop schema if exists ct cascade;
create schema ct;

create table ct.rooms (
  code text primary key,
  topic uuid not null default gen_random_uuid(), -- 참가자에게만 알려주는 실시간 채널 이름
  host int, mode text not null default 'shared', state text not null default 'lobby',
  next_id int not null default 1, version bigint not null default 0,
  go_at bigint not null default 0, board smallint[],
  removed jsonb not null default '[]',           -- 최근에 지워진 타일 [시각, 위치, 색]
  last_end jsonb, touched bigint not null
);
create table ct.players (
  room text not null references ct.rooms on delete cascade,
  id int not null, token uuid not null default gen_random_uuid(),
  name text not null, bot text, online boolean not null default true, seen bigint not null,
  score int not null default 0, last_at bigint not null default 0, done text,
  stun_until bigint not null default 0, end_at bigint not null default 0, board smallint[],
  primary key (room, id)
);
alter table ct.rooms enable row level security;
alter table ct.players enable row level security;

-- ── 수치 (public/rules.js와 같게 유지) ──
create function ct.duration() returns int language sql immutable as 'select 120000';
create function ct.countdown() returns int language sql immutable as 'select 3000';
create function ct.ms() returns bigint language sql volatile as
  'select (extract(epoch from clock_timestamp()) * 1000)::bigint';

-- ── 규칙 ──
-- 빈 칸 i에서 상하좌우로 처음 만나는 타일의 위치. 위치는 0부터, 배열은 1부터 센다.
create function ct.look(b smallint[], i int) returns int[]
language plpgsql immutable set search_path = '' as $$
declare
  seen int[] := '{}'; c int;
  steps int[] := array[-23, 23, -1, 1];
  room int[] := array[i / 23, 14 - i / 23, i % 23, 22 - i % 23];
begin
  if b[i + 1] <> 0 then return seen; end if;
  for d in 1..4 loop
    c := i;
    for k in 1..room[d] loop
      c := c + steps[d];
      if b[c + 1] <> 0 then seen := seen || c; exit; end if;
    end loop;
  end loop;
  return seen;
end $$;

create function ct.match_at(b smallint[], i int) returns int[]
language plpgsql immutable set search_path = '' as $$
declare seen int[] := ct.look(b, i); hit int[] := '{}';
begin
  for a in 1..cardinality(seen) loop
    for o in 1..cardinality(seen) loop
      if a <> o and b[seen[a] + 1] = b[seen[o] + 1] then hit := hit || seen[a]; exit; end if;
    end loop;
  end loop;
  return hit;
end $$;

create function ct.has_move(b smallint[]) returns boolean
language plpgsql immutable set search_path = '' as $$
begin
  for i in 0..344 loop
    if b[i + 1] = 0 and cardinality(ct.match_at(b, i)) > 0 then return true; end if;
  end loop;
  return false;
end $$;

create function ct.make_board() returns smallint[]
language plpgsql volatile set search_path = '' as $$
declare b smallint[];
begin
  loop
    select array_agg(v order by random()) into b
      from (select (case when g < 200 then g % 10 + 1 else 0 end)::smallint v from generate_series(0, 344) g) q;
    exit when ct.has_move(b);
  end loop;
  return b;
end $$;

-- ── 알림 ──
-- 번호를 매겨 방 전체에 보낸다. 받는 쪽은 번호가 비면 상태를 다시 받는다.
create function ct.emit(c text, msg jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare v bigint; tp uuid;
begin
  update ct.rooms set version = version + 1 where code = c returning version, topic into v, tp;
  msg := msg || jsonb_build_object('v', v);
  perform realtime.send(msg, 'm', 'ct:' || tp, false);
  return jsonb_build_array(msg);
end $$;

create function ct.room_msg(c text) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('t', 'room', 'host', r.host, 'mode', r.mode, 'state', r.state, 'players',
    (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'score', p.score, 'online', p.online, 'done', p.done,
        'level', p.bot, 'bot', case p.bot when 'easy' then '쉬움' when 'normal' then '보통' when 'hard' then '어려움' end) order by p.id), '[]')
      from ct.players p where p.room = c))
  from ct.rooms r where r.code = c
$$;

create function ct.sync_room(c text) returns jsonb
language sql set search_path = '' as $$ select ct.emit(c, ct.room_msg(c)) $$;

create function ct.snapshot(c text, pid int) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('v', r.version, 'room', ct.room_msg(c), 'end', r.last_end, 'start',
    case when r.state = 'play' then jsonb_build_object('t', 'start', 'mode', r.mode, 'goAt', r.go_at, 'endAt', p.end_at,
      'until', p.stun_until, 'total', ct.duration(), 'boards',
      case when r.mode = 'shared' then jsonb_build_object('all', to_jsonb(r.board))
        else (select jsonb_object_agg(q.id, to_jsonb(q.board)) from ct.players q where q.room = c) end) end)
  from ct.rooms r join ct.players p on p.room = r.code and p.id = pid where r.code = c
$$;

-- ── 진행 ──
create function ct.check_game(c text) returns jsonb
language plpgsql set search_path = '' as $$
declare
  r ct.rooms; p ct.players; b smallint[]; why text; out jsonb := '[]'; now_ms bigint := ct.ms(); ranks jsonb;
begin
  select * into r from ct.rooms where code = c;
  if r.state is distinct from 'play' then return out; end if;
  for p in select * from ct.players where room = c and done is null order by id loop
    b := case when r.mode = 'shared' then r.board else p.board end;
    why := case when 0 = all(b) then 'clear' when now_ms >= p.end_at then 'time' when not ct.has_move(b) then 'stuck' end;
    if why is not null then
      update ct.players set done = why where room = c and id = p.id;
      out := out || ct.emit(c, jsonb_build_object('t', 'done', 'p', p.id, 'why', why));
    end if;
  end loop;
  if exists (select 1 from ct.players where room = c and done is null)
     and not (r.mode = 'race' and exists (select 1 from ct.players where room = c and score = 200)) then
    return out;
  end if;
  -- 점수가 같으면 그 점수에 먼저 도달한 사람이 앞선다
  select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'score', score, 'why', done) order by score desc, last_at, id)
    into ranks from ct.players where room = c;
  update ct.rooms set state = 'lobby', last_end = jsonb_build_object('t', 'end', 'mode', r.mode, 'ranks', ranks) where code = c
    returning last_end into ranks;
  return out || ct.emit(c, ranks) || ct.sync_room(c);
end $$;

create function ct.drop_player(c text, pid int) returns jsonb
language plpgsql set search_path = '' as $$
declare heir int;
begin
  delete from ct.players where room = c and id = pid;
  select id into heir from ct.players where room = c and bot is null order by online desc, id limit 1;
  if heir is null then delete from ct.rooms where code = c; return '[]'; end if; -- 컴퓨터만 남기지 않는다
  update ct.rooms set host = heir where code = c and host = pid;
  return ct.sync_room(c) || ct.check_game(c);
end $$;

create function ct.start_game(c text) returns jsonb
language plpgsql set search_path = '' as $$
declare b smallint[] := ct.make_board(); go bigint; out jsonb; r ct.rooms;
begin
  -- 자리를 비운 사람도 빼지 않는다. 돌아오면 그대로 이어서 한다.
  go := ct.ms() + ct.countdown();
  update ct.rooms set state = 'play', go_at = go, board = b, removed = '[]', last_end = null where code = c returning * into r;
  update ct.players set score = 0, last_at = 0, done = null, stun_until = 0, end_at = go + ct.duration(),
    board = case when r.mode = 'race' then b end where room = c;
  out := ct.sync_room(c);
  return out || ct.emit(c, jsonb_build_object('t', 'start', 'mode', r.mode, 'goAt', go, 'endAt', go + ct.duration(),
    'until', 0, 'total', ct.duration(), 'board', to_jsonb(b)));
end $$;

create function ct.click(c text, pid int, i int) returns jsonb
language plpgsql set search_path = '' as $$
declare
  r ct.rooms; p ct.players; b smallint[]; before smallint[]; cells int[]; x int; e jsonb; recent jsonb; now_ms bigint := ct.ms();
begin
  select * into r from ct.rooms where code = c;
  select * into p from ct.players where room = c and id = pid;
  if r.state <> 'play' or now_ms < r.go_at or p.done is not null or now_ms < p.stun_until or i is null or i not between 0 and 344 then
    return '[]';
  end if;
  if now_ms >= p.end_at then return ct.check_game(c); end if;
  b := case when r.mode = 'shared' then r.board else p.board end;
  if b[i + 1] <> 0 then return '[]'; end if;

  select coalesce(jsonb_agg(q), '[]') into recent from jsonb_array_elements(r.removed) q where now_ms - (q ->> 0)::bigint < 1000;
  cells := ct.match_at(b, i);
  if cardinality(cells) > 0 then
    foreach x in array cells loop
      recent := recent || jsonb_build_array(jsonb_build_array(now_ms, x, b[x + 1]));
      b[x + 1] := 0;
    end loop;
    if r.mode = 'shared' then update ct.rooms set board = b, removed = recent where code = c;
    else update ct.players set board = b where room = c and id = pid; end if;
    update ct.players set score = score + cardinality(cells), last_at = now_ms where room = c and id = pid returning * into p;
    return ct.emit(c, jsonb_build_object('t', 'hit', 'p', pid, 'i', i, 'cells', to_jsonb(cells), 'score', p.score)) || ct.check_game(c);
  end if;

  if r.mode = 'shared' then
    -- 1초 안에 남이 먼저 지운 자리였다면 벌칙이 없다
    before := b;
    for e in select * from jsonb_array_elements(recent) loop before[(e ->> 1)::int + 1] := (e ->> 2)::smallint; end loop;
    if before[i + 1] <> 0 or cardinality(ct.match_at(before, i)) > 0 then
      return jsonb_build_array(jsonb_build_object('t', 'late', 'i', i));
    end if;
    update ct.players set stun_until = now_ms + 3000 where room = c and id = pid;
    return ct.emit(c, jsonb_build_object('t', 'miss', 'p', pid, 'i', i, 'until', now_ms + 3000));
  end if;
  update ct.players set end_at = end_at - 10000 where room = c and id = pid returning * into p;
  return ct.emit(c, jsonb_build_object('t', 'miss', 'p', pid, 'i', i, 'endAt', p.end_at)) || ct.check_game(c);
end $$;

-- 소식이 끊긴 사람을 표시하고, 대기실에서 10분 넘게 안 돌아오면 내보낸다
create function ct.sweep(c text) returns jsonb
language plpgsql set search_path = '' as $$
declare now_ms bigint := ct.ms(); out jsonb := '[]'; pid int;
begin
  update ct.players set online = false where room = c and bot is null and online and seen < now_ms - 15000;
  if found then out := ct.sync_room(c); end if;
  -- 방장이 1분 넘게 안 돌아오면 접속 중인 사람에게 방장을 넘긴다
  select q.id into pid from ct.rooms r join ct.players h on h.room = c and h.id = r.host and not h.online and h.seen < now_ms - 60000
    join ct.players q on q.room = c and q.bot is null and q.online where r.code = c order by q.id limit 1;
  if found then
    update ct.rooms set host = pid where code = c;
    out := out || ct.sync_room(c);
  end if;
  if exists (select 1 from ct.rooms where code = c and state = 'lobby') then
    for pid in select id from ct.players where room = c and bot is null and seen < now_ms - 600000 loop
      out := out || ct.drop_player(c, pid);
    end loop;
  end if;
  return out || ct.check_game(c);
end $$;

-- ── 밖에서 부르는 유일한 함수 ──
create or replace function public.ct(m jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  t text := m ->> 't'; c text := upper(trim(coalesce(m ->> 'code', '')));
  letters text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  now_ms bigint := ct.ms(); r ct.rooms; p ct.players; ev jsonb := '[]'; nm text; n int; reply jsonb := '{}';
begin
  if t = 'create' then
    delete from ct.rooms where touched < now_ms - 3600000;
    if (select count(*) from ct.rooms) >= 300 then
      return jsonb_build_object('now', now_ms, 'error', '지금은 방을 더 만들 수 없어요.', 'gone', true);
    end if;
    loop
      select string_agg(substr(letters, 1 + floor(random() * 31)::int, 1), '') into c from generate_series(1, 5);
      insert into ct.rooms (code, touched) values (c, now_ms) on conflict do nothing;
      exit when found;
    end loop;
  end if;

  -- 같은 방의 요청은 여기서 한 줄로 선다. 먼저 누른 사람이 이긴다.
  select * into r from ct.rooms where code = c for update;
  if not found then
    return jsonb_build_object('now', now_ms, 'error', '그런 방이 없어요. 코드를 확인해 주세요.', 'gone', true);
  end if;
  now_ms := ct.ms();
  select * into p from ct.players where room = c and token::text = m ->> 'token' and bot is null;

  if p.id is null then
    if t not in ('create', 'join') or coalesce((m ->> 'resume')::boolean, false) then
      return jsonb_build_object('now', now_ms, 'error', '방 연결이 끝났어요. 다시 들어와 주세요.', 'gone', true);
    end if;
    if r.state = 'play' then
      return jsonb_build_object('now', now_ms, 'error', '이미 게임이 진행 중인 방이에요. 끝난 뒤에 다시 들어와 주세요.');
    end if;
    select count(*) into n from ct.players where room = c;
    if n >= 6 then return jsonb_build_object('now', now_ms, 'error', '방이 가득 찼어요. 최대 6명까지예요.'); end if;
    nm := coalesce(nullif(left(trim(regexp_replace(coalesce(m ->> 'name', ''), '\s+', ' ', 'g')), 10), ''), '이름 없음');
    insert into ct.players (room, id, name, seen) values (c, r.next_id, nm, now_ms) returning * into p;
    update ct.rooms set next_id = next_id + 1, host = coalesce(host, p.id) where code = c returning * into r;
    ev := ct.sync_room(c);
  elsif not p.online then
    update ct.players set online = true, seen = now_ms where room = c and id = p.id;
    ev := ct.sync_room(c);
  else
    update ct.players set seen = now_ms where room = c and id = p.id;
  end if;
  update ct.rooms set touched = now_ms where code = c;

  if t = 'click' then ev := ev || ct.click(c, p.id, (m ->> 'i')::int);
  elsif t = 'bot' then
    -- 컴퓨터 상대는 접속 중인 사람의 브라우저가 대신 눌러 준다. 너무 빠른 요청은 버린다.
    select id into n from ct.players where room = c and id = (m ->> 'id')::int and bot is not null and seen < now_ms - 400;
    if n is not null then
      update ct.players set seen = now_ms where room = c and id = n;
      ev := ev || ct.click(c, n, (m ->> 'i')::int);
    end if;
  elsif t = 'tick' then ev := ev || ct.sweep(c);
  elsif t = 'leave' then ev := ev || ct.drop_player(c, p.id);
  elsif t = 'kick' then
    -- 자리를 비운 사람은 게임 중에도 방장이 내보낼 수 있다. 접속 중인 사람은 내보낼 수 없다.
    if p.id = r.host and exists (select 1 from ct.players where room = c and id = (m ->> 'id')::int and bot is null and not online) then
      ev := ev || ct.drop_player(c, (m ->> 'id')::int);
    end if;
  elsif t in ('mode', 'addBot', 'removeBot', 'start') and p.id = r.host and r.state = 'lobby' then
    if t = 'mode' and m ->> 'mode' in ('shared', 'race') then
      update ct.rooms set mode = m ->> 'mode' where code = c;
      ev := ev || ct.sync_room(c);
    elsif t = 'addBot' and m ->> 'level' in ('easy', 'normal', 'hard') and (select count(*) from ct.players where room = c) < 6 then
      select min(g) into n from generate_series(1, 6) g where not exists (select 1 from ct.players where room = c and name = '컴퓨터 ' || g);
      insert into ct.players (room, id, name, bot, seen) values (c, r.next_id, '컴퓨터 ' || n, m ->> 'level', now_ms);
      update ct.rooms set next_id = next_id + 1 where code = c;
      ev := ev || ct.sync_room(c);
    elsif t = 'removeBot' and exists (select 1 from ct.players where room = c and id = (m ->> 'id')::int and bot is not null) then
      ev := ev || ct.drop_player(c, (m ->> 'id')::int);
    elsif t = 'start' then
      if (select count(*) from ct.players where room = c) < 2 then
        reply := jsonb_build_object('error', '2명 이상 모여야 시작할 수 있어요.');
      else ev := ev || ct.start_game(c); end if;
    end if;
  end if;

  if t in ('create', 'join', 'sync') then
    reply := reply || jsonb_build_object('id', p.id, 'code', c, 'token', p.token, 'topic', 'ct:' || r.topic, 'state', ct.snapshot(c, p.id));
  end if;
  select version into r.version from ct.rooms where code = c;
  return reply || jsonb_build_object('now', ct.ms(), 'v', r.version, 'events', ev);
end $$;

revoke all on schema ct from public;
revoke all on function public.ct(jsonb) from public;
grant execute on function public.ct(jsonb) to anon, authenticated;
notify pgrst, 'reload schema';

-- 끝까지 실행되면 결과 칸에 이 문구가 보인다
select '준비 완료' as 결과;
