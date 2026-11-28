-- Columnas cifradas en reposo (docs/specs/cifrado.md). El texto que ya existía pasa a bytes UTF-8 con
-- key_version = 0 (texto plano legado); al arrancar, el server lo cifra con la versión actual de la clave.
-- drizzle-kit genera el cambio de tipo sin USING: el texto no se convierte solo a bytea.
ALTER TABLE "files" ALTER COLUMN "path" SET DATA TYPE bytea USING convert_to("path", 'UTF8');--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "name" SET DATA TYPE bytea USING convert_to("name", 'UTF8');--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "main_file" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "main_file" SET DATA TYPE bytea USING convert_to("main_file", 'UTF8');--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "key_version" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "key_version" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "key_version" smallint DEFAULT 0 NOT NULL;
