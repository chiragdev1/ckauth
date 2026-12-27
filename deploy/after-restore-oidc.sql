-- after restoring a backup: take back what Sign in with CKAuth must not bring back with it. a backup also restores
-- withdrawn permissions, switched-off apps, removed addresses and old client secrets (docs/specs/08-launch.md, B9).
--
-- run by a person as the database's owner, with the api stopped, after the saved activity-log events are back
-- (docs/DEPLOYMENT.md, "Restoring a backup", steps 6 and 6b). if those events are lost, use
-- after-restore-oidc-no-events.sql instead. tested by test/after-restore.test.ts.
--
-- first give the date and time of the backup you restored (UTC), then run this file:
--   set ckauth.restored_to = '2026-12-14 02:30';
--   \i /tmp/after-restore-oidc.sql
-- it opens one transaction and doesn't close it. read the counts, then type commit; (or rollback;)
--
-- it only reads audit_events

begin;

create temporary table repair (step int, what text, n bigint) on commit drop;

-- what happened after the backup was made: the restored tables don't know about any of it.
-- without ckauth.restored_to this fails, and nothing below runs
create temporary table since_backup on commit drop as
  select action, target_id, details, created_at from audit_events
  where created_at >= current_setting('ckauth.restored_to')::timestamp;

-- sign-ins that were half way through: none of them can be trusted, and each would have run out long ago anyway
with gone as (delete from oauth_requests returning 1)
  insert into repair select 1, 'waiting sign-ins deleted', count(*) from gone;
with gone as (delete from oauth_codes returning 1)
  insert into repair select 2, 'sign-in codes deleted', count(*) from gone;
-- step 6 does this too. again here, so this file is safe on its own
with gone as (delete from oauth_refresh_tokens returning 1)
  insert into repair select 3, 'refresh tokens deleted', count(*) from gone;

-- permissions withdrawn since the backup (the person disconnected the app, or changed or reset their password)
with gone as (
  delete from oauth_consents c using since_backup e
  where e.action = 'consent_revoked' and c.user_id = e.target_id and c.client_id = (e.details->>'clientId')::uuid
  returning 1
) insert into repair select 4, 'permissions withdrawn again', count(*) from gone;

-- every access token names the permission it came from by this ID, and works for up to 10 minutes. a new ID stops
-- all of them now. people stay allowed, so nobody is asked again because of this
with renewed as (update oauth_consents set grant_id = gen_random_uuid() returning 1)
  insert into repair select 5, 'permissions kept, under a new ID', count(*) from renewed;

-- an app an admin touched after the backup may have its old secret, addresses or scopes back: off until checked
with off as (
  update oauth_clients set status = 'disabled', updated_at = now()
  where status = 'active' and id in (
    select (details->>'clientId')::uuid from since_backup
    where action in ('app_registered', 'app_updated', 'app_secret_rotated', 'app_disabled', 'app_enabled'))
  returning 1
) insert into repair select 6, 'apps switched off', count(*) from off;

select what, n from repair order by step;

-- check each of these apps on /admin/apps before switching it on, and make the changes listed here again
select coalesce(c.name, e.details->>'name') as app, e.details->>'clientId' as client_id,
  case when c.id is null then 'NOT in the backup: register it again' else c.status::text end as now,
  e.created_at, e.action, e.details - 'clientId' - 'name' as changes
from since_backup e
left join oauth_clients c on c.id = (e.details->>'clientId')::uuid
where e.action in ('app_registered', 'app_updated', 'app_secret_rotated', 'app_disabled', 'app_enabled')
order by app, client_id, e.created_at;
