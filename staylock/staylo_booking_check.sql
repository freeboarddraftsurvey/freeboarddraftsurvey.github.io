-- Check one booking: payment, door keys, emails. Put the booking number on the first line, then Run.
-- Only reads, changes nothing.
with b as (select * from bookings where booking_no = 6460)   -- <== your booking number here
select 'booking' as what, b.booking_no::text as a, b.status as b, 'total ' || b.total || ' / paid ' || b.paid as c, coalesce(b.emails_sent::text, '') as d from b
union all
select 'room', u.name, to_char(br.check_in at time zone 'Asia/Manila', 'Mon DD HH24:MI'), to_char(br.check_out at time zone 'Asia/Manila', 'Mon DD HH24:MI'), '' from b join booking_rooms br on br.booking_id = b.id left join units u on u.id = br.unit_id
union all
select 'key', coalesce(d.name, '?'), ga.status, coalesce(ga.last_error, ''), case when ga.needs_sync then 'waiting' else 'sent to lock' end from b join guest_access ga on ga.booking_id = b.id left join doors d on d.id = ga.door_id
union all
select 'xendit', xi.status, xi.amount::text, coalesce(xi.channel, ''), to_char(xi.paid_at at time zone 'Asia/Manila', 'Mon DD HH24:MI') from b join xendit_invoices xi on xi.booking_id = b.id;
