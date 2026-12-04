create table if not exists public.support_staff (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'operator' check (role in ('owner','operator')),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
alter table public.support_staff enable row level security;
revoke all on public.support_staff from anon, authenticated;
grant all on public.support_staff to service_role;

-- Seed the QBIT project owner when that account already exists.
insert into public.support_staff(user_id, role, active)
select id, 'owner', true from auth.users where email = 'thiago@qbit.uno'
on conflict (user_id) do update set role = 'owner', active = true;
