-- a second factor for admins (docs/specs/06-admin-mfa.md): one new table and one nullable column, so the previous api image
-- keeps working beside it and after a rollback. ckauth_api gets its rights on the table from ensure_api_role's default
-- privileges (20261107081824_api_database_role). nobody has a row until manage-users mfa runs on the server
CREATE TABLE "user_totp" (
	"user_id" uuid PRIMARY KEY,
	"secret" varchar(120) NOT NULL,
	"last_used_step" integer NOT NULL,
	"failed_attempts" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_totp_attempts_check" CHECK ("failed_attempts" between 0 and 5),
	CONSTRAINT "user_totp_locked_check" CHECK (("failed_attempts" = 5) = ("locked_until" is not null))
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "mfa_verified_at" timestamp;--> statement-breakpoint
ALTER TABLE "user_totp" ADD CONSTRAINT "user_totp_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;