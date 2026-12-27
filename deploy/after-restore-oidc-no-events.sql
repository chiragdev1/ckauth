-- after restoring a backup when the activity-log events since it are LOST, so nobody can tell which permissions were
-- withdrawn or which apps were changed (docs/specs/08-launch.md, B9). every permission goes and every app is switched
-- off: people are asked once more, which is better than sharing against their wishes.
-- with the events saved, use after-restore-oidc.sql instead, which takes back only what it has to.
--
-- run by a person as the database's owner, with the api stopped (docs/DEPLOYMENT.md, "Restoring a backup"):
--   \i /tmp/after-restore-oidc-no-events.sql
-- it opens one transaction and doesn't close it. read the counts, then type commit; (or rollback;)
-- tested by test/after-restore.test.ts. it doesn't touch audit_events

begin;

create temporary table repair (step int, what text, n bigint) on commit drop;

-- how each app stood in the backup, before this file switches them off
create temporary table apps_before on commit drop as select id, status from oauth_clients;

with gone as (delete from oauth_requests returning 1)
  insert into repair select 1, 'waiting sign-ins deleted', count(*) from gone;
with gone as (delete from oauth_codes returning 1)
  insert into repair select 2, 'sign-in codes deleted', count(*) from gone;
with gone as (delete from oauth_refresh_tokens returning 1)
  insert into repair select 3, 'refresh tokens deleted', count(*) from gone;
with gone as (delete from oauth_consents returning 1)
  insert into repair select 4, 'permissions withdrawn', count(*) from gone;
with off as (update oauth_clients set status = 'disabled', updated_at = now() where status = 'active' returning 1)
  insert into repair select 5, 'apps switched off', count(*) from off;

select what, n from repair order by step;

-- check each of these on /admin/apps before switching it on. apps registered after the backup aren't here at all.
-- a secret replaced after the backup works again, a leaked one included, and nothing here can tell which: give every
-- app that has one a new secret. 'was' is how it stood in the backup: leave a disabled one off
select c.name as app, c.id as client_id, b.status::text as was, c.status::text as now,
  case when c.type = 'confidential' then 'renew the secret with "Not at all" first' else 'it has no secret' end as before_switching_on
from oauth_clients c join apps_before b on b.id = c.id
order by c.name;
