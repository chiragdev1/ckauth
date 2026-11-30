-- which consent each code and refresh token was issued under (docs/OIDC.md, rule 19). rows that exist already get a
-- random grant id that no consent has, so they stop working (fail closed: at most a 60-second code or a refresh family
-- that has to sign in again, and production has none while OIDC_ENABLED is off); then the default goes, so every new
-- row must name its consent
ALTER TABLE "oauth_codes" ADD COLUMN "grant_id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_codes" ALTER COLUMN "grant_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "oauth_consents" ADD COLUMN "grant_id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_refresh_tokens" ADD COLUMN "grant_id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_refresh_tokens" ALTER COLUMN "grant_id" DROP DEFAULT;
