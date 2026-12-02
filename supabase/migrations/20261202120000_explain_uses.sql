-- The daily limit on /api/v1/explain, the plain-language summary (Claude Opus).
-- Same pattern as ask_question (20261123120000) and document_read
-- (20261014180000): 10 summaries per logged-in user per Israeli day.
-- Stores a count only, never the profile or the summary.

create table if not exists public.explain_uses (
  user_id uuid not null references auth.users (id) on delete cascade,
  day date not null,
  used int not null default 0 check (used >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, day)
);

alter table public.explain_uses enable row level security;

--   consume = false -> just ask how many are left
--   consume = true  -> use one, if any are left
-- Returns { user_id, allowed, left }. The insert-or-update is one statement,
-- so two requests at the same moment cannot both take the last one.
-- The day is Israel's day (Asia/Jerusalem).
create or replace function public.explain_use(consume boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := (select auth.uid());
  lim constant int := 10;
  today date := (now() at time zone 'Asia/Jerusalem')::date;
  n int;
begin
  if me is null then
    raise exception 'not logged in';
  end if;

  if consume then
    insert into public.explain_uses as e (user_id, day, used)
    values (me, today, 1)
    on conflict (user_id, day) do update
      set used = e.used + 1, updated_at = now()
      where e.used < lim
    returning used into n;
    -- No row returned: the update was refused because he is at the limit.
    if n is null then
      return jsonb_build_object('user_id', me, 'allowed', false, 'left', 0);
    end if;
    return jsonb_build_object('user_id', me, 'allowed', true, 'left', lim - n);
  end if;

  select used into n from public.explain_uses where user_id = me and day = today;
  n := coalesce(n, 0);
  return jsonb_build_object('user_id', me, 'allowed', n < lim, 'left', greatest(lim - n, 0));
end;
$$;

revoke all on function public.explain_use(boolean) from public, anon;
grant execute on function public.explain_use(boolean) to authenticated;

-- Second lock: the site's roles get no table rights on the counter at all.
revoke all on table public.explain_uses from anon, authenticated;
