CREATE TABLE "failed_emails" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"kind" varchar(40) NOT NULL,
	"user_id" uuid,
	"to_email" varchar(322) NOT NULL,
	"details" jsonb NOT NULL,
	"status" varchar(10) NOT NULL,
	"reason" varchar(20) NOT NULL,
	"attempts" integer DEFAULT 1 NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"first_try_at" timestamp with time zone NOT NULL,
	"next_try_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "failed_emails_status" CHECK (status in ('retrying', 'failed')),
	CONSTRAINT "failed_emails_reason" CHECK (reason in ('unreachable', 'busy', 'quota', 'settings', 'refused')),
	CONSTRAINT "failed_emails_next_try" CHECK (("status" = 'retrying') = ("next_try_at" is not null))
);
--> statement-breakpoint
CREATE INDEX "failed_emails_next_try_at_idx" ON "failed_emails" ("next_try_at") WHERE "status" = 'retrying';--> statement-breakpoint
CREATE INDEX "failed_emails_created_at_idx" ON "failed_emails" ("created_at");