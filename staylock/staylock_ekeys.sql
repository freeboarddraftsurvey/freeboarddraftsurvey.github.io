-- StayLock: personal Bluetooth keys (eKeys) for guests and staff
-- Each guest booking / staff member gets their own lock-cloud user. Keys are time-limited and are never the admin key.
-- Only the edge function (service role) can read these tables. Safe to run more than once.

create table if not exists sl_tt_users (
  kind       text not null check (kind in ('g','s')),   -- g = guest booking, s = staff
  ref_id     text not null,                             -- booking id or staff id
  username   text not null unique,                      -- lock-cloud user name
  pwd_md5    text not null,                             -- random password (md5), made by the function
  token      text,
  token_exp  timestamptz,
  created_at timestamptz not null default now(),
  primary key (kind, ref_id)
);

create table if not exists sl_ekeys (
  username   text not null,
  lock_id    bigint not null,                           -- lock-cloud lock id
  door_id    uuid references doors(id) on delete cascade,
  key_id     bigint,
  start_at   timestamptz,
  end_at     timestamptz,
  updated_at timestamptz not null default now(),
  primary key (username, lock_id)
);

alter table sl_tt_users enable row level security;
alter table sl_ekeys    enable row level security;
revoke all on sl_tt_users, sl_ekeys from anon, authenticated;
grant all on sl_tt_users, sl_ekeys to service_role;

-- check: 2 rows, both OK
select t as item, case when to_regclass('public.' || t) is not null then 'OK' else 'MISSING' end as result
from unnest(array['sl_tt_users','sl_ekeys']) t;
