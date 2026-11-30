# TLS entre backend y PostgreSQL

Objetivo: en Docker, PostgreSQL exige TLS 1.3 por TCP y el backend verifica CA y nombre DNS.
Conservar cifrado de campos, claves AT_REST, datos y flujos actuales. Rama cifrado.

1. Añadir CA privada y certificado interno para postgres mediante script OpenSSL idempotente
   (se niega a sobrescribir certificados). Secretos ignorados por Git; CA privada nunca montada.
   Entry point copia la clave a tmpfs, propiedad de postgres y modo 600. HBA rechaza TCP sin TLS,
   conserva mantenimiento por socket local y exige SCRAM por TCP. Compose monta solo CA en backend.
2. Configurar DATABASE_TLS_CA_FILE en config.ts; createDb aplica TLS 1.3, rejectUnauthorized y
   comprobación DNS, también en rotación. Rechazar parámetros ssl de DATABASE_URL que sobrescribirían
   la configuración de node-postgres. Desarrollo/tests aislados pueden seguir sin TLS explícito.
3. Probar conexión válida, CA incorrecta, DNS incorrecto, TCP plano rechazado y TLS antiguo rechazado
   en PostgreSQL desechable, más suites existentes, tipos/lint/build. Respaldar servidor, probar
   cambios antes de recrear solo postgres/server y comprobar pg_stat_ssl y funcionamiento HTTPS.
   Commit español y push cifrado; no merge automático a develop.

No generar nuevas claves de datos ni borrar volúmenes. Certificado renovable anualmente con la CA;
respaldo privado fuera de Git, sin imprimir claves. Una breve reconexión es necesaria al recrear BD.
No confundir TLS con algoritmo adicional de cifrado de datos. Redis/MinIO quedan fuera de alcance.
