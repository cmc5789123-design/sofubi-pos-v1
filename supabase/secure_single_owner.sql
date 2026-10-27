-- SOFUBI POS：改成單一授權帳號，封鎖匿名使用者與其他帳號。
-- 使用前：先在 Supabase Dashboard → Authentication → Users 建立 POS 使用者。
-- 然後將下方 PASTE_OWNER_USER_UUID_HERE 替換成該使用者的 UID（不是 Email）。
-- 此腳本會移除這四張表既有的寬鬆 RLS policies，請確認這些表只供 SOFUBI POS 使用。

create schema if not exists sofubi_pos_private;
revoke all on schema sofubi_pos_private from public, anon, authenticated;

grant usage on schema public to authenticated;

create table if not exists sofubi_pos_private.access_control (
  singleton boolean primary key default true check (singleton = true),
  owner_user_id uuid not null references auth.users(id) on delete cascade
);
revoke all on table sofubi_pos_private.access_control from public, anon, authenticated;

create or replace function public.is_sofubi_pos_owner()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from sofubi_pos_private.access_control
    where owner_user_id = auth.uid()
  );
$$;
revoke all on function public.is_sofubi_pos_owner() from public, anon;
grant execute on function public.is_sofubi_pos_owner() to authenticated;

-- 清除這四張表上可能存在的舊政策，包括先前允許所有 authenticated 使用者操作的政策。
do $$
declare pol record;
begin
  for pol in
    select policyname, tablename
    from pg_policies
    where schemaname = 'public'
      and tablename = any (array['events', 'products', 'orders', 'stock_movements'])
  loop
    execute format('drop policy if exists %I on public.%I', pol.policyname, pol.tablename);
  end loop;
end $$;

alter table public.events enable row level security;
alter table public.products enable row level security;
alter table public.orders enable row level security;
alter table public.stock_movements enable row level security;

revoke all on table public.events, public.products, public.orders, public.stock_movements from public, anon;
grant select, insert, update, delete on table public.events, public.products, public.orders, public.stock_movements to authenticated;

create policy "sofubi_pos_owner_only" on public.events
  for all to authenticated
  using (public.is_sofubi_pos_owner())
  with check (public.is_sofubi_pos_owner());
create policy "sofubi_pos_owner_only" on public.products
  for all to authenticated
  using (public.is_sofubi_pos_owner())
  with check (public.is_sofubi_pos_owner());
create policy "sofubi_pos_owner_only" on public.orders
  for all to authenticated
  using (public.is_sofubi_pos_owner())
  with check (public.is_sofubi_pos_owner());
create policy "sofubi_pos_owner_only" on public.stock_movements
  for all to authenticated
  using (public.is_sofubi_pos_owner())
  with check (public.is_sofubi_pos_owner());

-- 必須：請將 UUID 換成你剛建立之 Supabase 使用者的 UID，再執行本檔。
insert into sofubi_pos_private.access_control (singleton, owner_user_id)
values (true, 'PASTE_OWNER_USER_UUID_HERE'::5d4eb14c-d969-446a-a7ff-fb0ce918e219)
on conflict (singleton) do update
set owner_user_id = excluded.owner_user_id;
