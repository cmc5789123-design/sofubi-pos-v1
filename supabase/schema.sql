-- SOFUBI POS 雲端資料表（在 Supabase SQL Editor 執行）
-- 注意：此版訂單資料採用 JSONB 保存商品明細，方便 v1 快速同步。

create extension if not exists pgcrypto;

create table if not exists public.events (
  id uuid primary key,
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.products (
  id uuid primary key,
  name text not null,
  variant text not null default '',
  price integer not null check (price >= 0),
  stock integer not null default 0 check (stock >= 0),
  photo_url text,
  updated_at timestamptz not null default now()
);

create table if not exists public.orders (
  id uuid primary key,
  event_id uuid not null,
  event_name text not null,
  created_at timestamptz not null,
  payment text not null check (payment in ('現金','信用卡','電子支付')),
  total integer not null check (total >= 0),
  items jsonb not null default '[]'::jsonb,
  created_by uuid references auth.users(id),
  synced_at timestamptz not null default now()
);

-- 開啟 RLS。只有登入使用者可操作；正式多工作人員版建議再加店家/團隊層級權限。
alter table public.events enable row level security;
alter table public.products enable row level security;
alter table public.orders enable row level security;

create policy "登入者可讀活動" on public.events for select to authenticated using (true);
create policy "登入者可新增活動" on public.events for insert to authenticated with check (true);
create policy "登入者可更新活動" on public.events for update to authenticated using (true) with check (true);

create policy "登入者可讀商品" on public.products for select to authenticated using (true);
create policy "登入者可新增商品" on public.products for insert to authenticated with check (true);
create policy "登入者可更新商品" on public.products for update to authenticated using (true) with check (true);

create policy "登入者可讀訂單" on public.orders for select to authenticated using (true);
create policy "登入者可新增訂單" on public.orders for insert to authenticated with check (true);
create policy "登入者可更新訂單" on public.orders for update to authenticated using (true) with check (true);


-- 庫存異動表：每次銷售都有唯一 ID，重送同一筆資料不會重複計算。
create table if not exists public.stock_movements (
  id uuid primary key,
  product_id uuid not null,
  order_id uuid not null,
  event_id uuid not null,
  quantity_delta integer not null,
  created_at timestamptz not null
);
alter table public.stock_movements enable row level security;
create policy "登入者可讀庫存異動" on public.stock_movements for select to authenticated using (true);
create policy "登入者可新增庫存異動" on public.stock_movements for insert to authenticated with check (true);
create policy "登入者可更新庫存異動" on public.stock_movements for update to authenticated using (true) with check (true);
