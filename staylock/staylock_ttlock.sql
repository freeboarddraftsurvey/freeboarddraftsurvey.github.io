-- StayLock + TTLock: extra lock columns (safe to run again)
alter table locks add column if not exists name text;
alter table locks add column if not exists has_gateway boolean not null default false;
alter table locks add column if not exists synced_at timestamptz;
