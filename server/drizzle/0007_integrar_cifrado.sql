-- Delta posterior a develop 0006. Las sesiones sin K_tx se invalidan una vez.
DELETE FROM "sessions";--> statement-breakpoint
ALTER TABLE "files" ALTER COLUMN "path" SET DATA TYPE bytea USING convert_to("path", 'UTF8');--> statement-breakpoint
ALTER TABLE "mutation_audit" ALTER COLUMN "before_snapshot" SET DATA TYPE bytea USING convert_to("before_snapshot"::text, 'UTF8');--> statement-breakpoint
ALTER TABLE "mutation_audit" ALTER COLUMN "after_snapshot" SET DATA TYPE bytea USING convert_to("after_snapshot"::text, 'UTF8');--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "name" SET DATA TYPE bytea USING convert_to("name", 'UTF8');--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "main_file" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "main_file" SET DATA TYPE bytea USING convert_to("main_file", 'UTF8');--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "key_version" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "key_version" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "mutation_audit" ADD COLUMN "key_version" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "key_version" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "last_seen_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "tx_key_enc" "bytea" NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "key_version" smallint NOT NULL;