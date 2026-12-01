#!/bin/sh
# Ejecutar desde la raíz: sh ops/postgres/generate-tls.sh [directorio] [DNS interno].
set -eu
umask 077
# Git Bash convertiría '/CN=...' en una ruta de Windows.
export MSYS_NO_PATHCONV=1
directory=${1:-secrets/postgres-tls}
hostname=${2:-postgres}
case "$hostname" in ''|*[!a-zA-Z0-9.-]*) echo 'DNS interno inválido' >&2; exit 1;; esac
if [ -e "$directory" ]; then
  echo 'El directorio TLS ya existe; se conservan las claves. Usa otro directorio para renovar.' >&2
  exit 1
fi
mkdir -p "$directory/server"
chmod 700 "$directory" "$directory/server"
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$directory/ca.key"
openssl req -new -x509 -sha256 -days 3650 -key "$directory/ca.key" -out "$directory/ca.crt" \
  -subj '/CN=Pliego PostgreSQL CA' -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign'
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$directory/server/server.key"
openssl req -new -sha256 -key "$directory/server/server.key" -out "$directory/server.csr" -subj "/CN=$hostname"
cat > "$directory/server.ext" <<EXT
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=DNS:$hostname,DNS:localhost,IP:127.0.0.1,IP:::1
EXT
openssl x509 -req -sha256 -days 365 -in "$directory/server.csr" -CA "$directory/ca.crt" \
  -CAkey "$directory/ca.key" -CAcreateserial -out "$directory/server/server.crt" -extfile "$directory/server.ext"
openssl verify -CAfile "$directory/ca.crt" -verify_hostname "$hostname" "$directory/server/server.crt"
chmod 600 "$directory/ca.key" "$directory/server/server.key"
chmod 644 "$directory/ca.crt" "$directory/server/server.crt"
rm "$directory/server.csr" "$directory/server.ext"
echo 'Certificados creados. Respalda el directorio en privado; no se sobrescribe al repetir el script.'
