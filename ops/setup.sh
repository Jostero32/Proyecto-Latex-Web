#!/bin/sh
# Levanta todo con Docker Compose. La primera vez crea .env con claves aleatorias y los certificados TLS de
# PostgreSQL; después los conserva. Ejecutar desde cualquier carpeta: sh ops/setup.sh
# (en Windows, desde Git Bash). Ver docs/specs/docker-compose.md.
set -eu
# Git Bash convertiría '/CN=...' (sujeto de openssl) en una ruta de Windows.
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

fail() { echo "$1" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || fail 'Falta Docker (docker no está en el PATH).'
command -v openssl >/dev/null 2>&1 || fail 'Falta openssl (en Windows viene con Git for Windows: usar Git Bash).'
docker info >/dev/null 2>&1 || fail 'Docker no está iniciado (abrir Docker Desktop).'

if [ ! -f .env ]; then
  # Los datos de esos volúmenes están cifrados con las claves del .env original: con claves nuevas no se leen.
  for volume in latexweb_postgres-data latexweb_minio-data; do
    if docker volume inspect "$volume" >/dev/null 2>&1; then
      fail "Falta .env pero ya existe el volumen $volume. Restaurar el .env original (o borrar los datos con: docker compose down -v)."
    fi
  done
  postgres_password=$(openssl rand -hex 24)
  minio_user=$(openssl rand -hex 12)
  minio_password=$(openssl rand -hex 24)
  at_rest_key=$(openssl rand -base64 32)
  index_key=$(openssl rand -base64 32)
  session_secret=$(openssl rand -base64 32)
  (
    umask 077
    sed -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$postgres_password|" \
      -e "s|^DATABASE_URL=postgresql://latexweb:latexweb@|DATABASE_URL=postgresql://latexweb:$postgres_password@|" \
      -e "s|^MINIO_ROOT_USER=.*|MINIO_ROOT_USER=$minio_user|" \
      -e "s|^S3_ACCESS_KEY=.*|S3_ACCESS_KEY=$minio_user|" \
      -e "s|^MINIO_ROOT_PASSWORD=.*|MINIO_ROOT_PASSWORD=$minio_password|" \
      -e "s|^S3_SECRET_KEY=.*|S3_SECRET_KEY=$minio_password|" \
      -e "s|^AT_REST_KEYS=.*|AT_REST_KEYS=1:$at_rest_key|" \
      -e "s|^AT_REST_KEY_VERSION=.*|AT_REST_KEY_VERSION=1|" \
      -e "s|^AT_REST_INDEX_KEY=.*|AT_REST_INDEX_KEY=$index_key|" \
      -e "s|^SESSION_SECRET=.*|SESSION_SECRET=$session_secret|" \
      .env.example > .env.tmp
  )
  if grep -q REEMPLAZAR .env.tmp || grep -q '^POSTGRES_PASSWORD=latexweb$' .env.tmp; then
    rm -f .env.tmp
    fail '.env.example cambió y no se pudieron reemplazar todas las claves; .env no se creó.'
  fi
  mv .env.tmp .env
  echo 'Se creó .env con claves aleatorias. Guardar una copia privada: perderlo es perder los datos.'
fi

if [ ! -d secrets/postgres-tls ]; then
  sh ops/postgres/generate-tls.sh
fi

docker compose up -d --build
echo "Listo: http://127.0.0.1:$(sed -n 's/^WEB_PORT=//p' .env | tail -n 1 | grep . || echo 55173)"
