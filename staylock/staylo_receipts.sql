-- =====================================================================
-- Payment receipts by email: after every payment (online or at the desk) the guest gets an
-- acknowledgement receipt by email (receipt no., amount, method, balance).
-- Supabase > SQL Editor > paste ALL > Run. Safe to run again.
-- =====================================================================
grant select on payments to service_role;

create or replace function public.staylo_receipt_email() returns trigger
language plpgsql security definer set search_path = public as $$
declare sec text;
begin
  if coalesce(new.amount, 0) = 0 or coalesce(new.method, '') = 'ota' then return new; end if;
  select v into sec from staylock_private where k = 'cron_secret';
  if sec is null then return new; end if;
  perform net.http_post(
    url := 'https://lerjwmbhxqnmzfqndqwq.supabase.co/functions/v1/send-email',
    body := jsonb_build_object('type', 'receipt', 'payment_id', new.id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-sync-secret', sec),
    timeout_milliseconds := 30000);
  return new;
exception when others then return new;   -- never block saving a payment because of email
end $$;
revoke all on function public.staylo_receipt_email() from public, anon, authenticated;

drop trigger if exists staylo_receipt_email on payments;
create trigger staylo_receipt_email after insert on payments for each row execute function public.staylo_receipt_email();

select 'ok' as staylo_receipts;
