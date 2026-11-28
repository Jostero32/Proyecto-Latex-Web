-- Las sesiones anteriores no tienen clave de sesión (K_tx): todos vuelven a iniciar sesión (docs/specs/cifrado.md).
DELETE FROM "sessions";--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "last_seen_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "tx_key_enc" "bytea" NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "key_version" smallint NOT NULL;