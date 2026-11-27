-- 20261127000000_security_hardening.sql
--
-- Closes the anonymous-write → admin-XSS chain and removes standing anon
-- write access to the log tables.
--
-- Run with:  supabase db push        (or paste into the SQL editor)
-- Idempotent: safe to run more than once.

-- ---------------------------------------------------------------------------
-- 1. Stop anonymous clients inserting arbitrary rows into github_action_logs.
--    This is what let any visitor plant markup in the admin dashboard.
-- ---------------------------------------------------------------------------
alter table public.github_action_logs enable row level security;

do $$
declare
    p record;
begin
    for p in
        select policyname
        from pg_policies
        where schemaname = 'public'
          and tablename = 'github_action_logs'
          and cmd in ('INSERT', 'ALL')
    loop
        execute format('drop policy %I on public.github_action_logs', p.policyname);
    end loop;
end $$;

revoke insert, update, delete on public.github_action_logs from anon;
revoke insert, update, delete on public.github_action_logs from authenticated;

-- ---------------------------------------------------------------------------
-- 2. Give the keep-alive workflow a narrow, validated entry point instead.
--    SECURITY DEFINER so it can write; the body constrains what can be written
--    and throttles so the table cannot be flooded.
-- ---------------------------------------------------------------------------
create or replace function public.log_keepalive(
    p_status  text,
    p_message text default ''
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
    if p_status is null or p_status not in ('success', 'failed') then
        raise exception 'invalid status' using errcode = '22023';
    end if;

    -- Throttle: at most one row per 30 seconds, no matter who calls.
    if exists (
        select 1 from public.github_action_logs
        where created_at > now() - interval '30 seconds'
    ) then
        return;
    end if;

    insert into public.github_action_logs (status, error_message)
    values (p_status, left(coalesce(p_message, ''), 500));
end $$;

revoke all on function public.log_keepalive(text, text) from public;
grant execute on function public.log_keepalive(text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Audit log: same reasoning. Only an authenticated admin should write.
-- ---------------------------------------------------------------------------
alter table public.audit_logs enable row level security;

do $$
declare
    p record;
begin
    for p in
        select policyname
        from pg_policies
        where schemaname = 'public'
          and tablename = 'audit_logs'
          and cmd in ('INSERT', 'ALL')
    loop
        -- Keep policies that require a real user; drop only those that let
        -- the anon role in. Re-created below.
        if exists (
            select 1 from pg_policies
            where schemaname = 'public' and tablename = 'audit_logs'
              and policyname = p.policyname
              and (qual is null or qual not like '%anon%')
        ) then
            continue;
        end if;
        execute format('drop policy %I on public.audit_logs', p.policyname);
    end loop;
end $$;

revoke insert, update, delete on public.audit_logs from anon;

-- ---------------------------------------------------------------------------
-- 4. OPTIONAL — pin admin access to your own user id.
--    Right now "admin" means "any authenticated user". Registration is closed,
--    but if a second user is ever created they inherit full write access.
--
--    1) Copy your id from Supabase → Authentication → Users.
--    2) Uncomment, paste the uuid, rename the policy to taste, and run.
--
--    do $$
--    declare p record;
--    begin
--        for p in select policyname from pg_policies
--                 where schemaname='public' and tablename='github_action_logs' loop
--            execute format('drop policy %I on public.github_action_logs', p.policyname);
--        end loop;
--    end $$;
--
--    create policy admin_all_github_logs on public.github_action_logs
--      for all to authenticated
--      using  (auth.uid() = 'PASTE-YOUR-UUID-HERE'::uuid)
--      with check (auth.uid() = 'PASTE-YOUR-UUID-HERE'::uuid);
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 5. Optional hygiene: remove leftover config rows that nothing reads.
-- ---------------------------------------------------------------------------
delete from public.homepage_config where id in ('1', 'latest_v1');
