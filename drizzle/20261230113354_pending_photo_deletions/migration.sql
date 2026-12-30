CREATE TABLE "pending_photo_deletions" (
	"file_id" varchar(255) PRIMARY KEY,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_try_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "pending_photo_deletions_next_try_at_idx" ON "pending_photo_deletions" ("next_try_at");