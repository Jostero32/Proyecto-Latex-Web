#!/bin/sh
# El entrypoint oficial inicia como root y luego baja a postgres. La clave solo vive en tmpfs.
set -eu
mkdir -p /run/postgres-tls
cp /tls-source/server.crt /run/postgres-tls/server.crt
cp /tls-source/server.key /run/postgres-tls/server.key
chown -R postgres:postgres /run/postgres-tls
chmod 700 /run/postgres-tls
chmod 600 /run/postgres-tls/server.key
chmod 644 /run/postgres-tls/server.crt
exec docker-entrypoint.sh "$@"
