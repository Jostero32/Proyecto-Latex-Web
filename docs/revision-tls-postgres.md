# TLS de PostgreSQL

Rama: cifrado. Se añade transporte TLS además del cifrado AES-GCM de datos existente.

- PostgreSQL: ssl=on, mínimo TLSv1.3 y pg_hba.conf que rechaza TCP plano en IPv4/IPv6 y exige SCRAM
  sobre TLS. Se mantiene el acceso de mantenimiento por socket local dentro del contenedor.
- Certificado interno firmado por CA privada, SAN postgres/localhost y loopback. CA privada nunca
  montada; backend solo recibe CA pública. Clave de servidor en tmpfs, propietario postgres, 600.
- node-postgres verifica cadena y nombre; rejectUnauthorized=true, mínimo TLSv1.3. DATABASE_URL no
  puede sobrescribir estas opciones. El arranque y crypto:rotate comparten la configuración.
- No cambian claves AT_REST, esquema de datos, puertos públicos, Google ni el proxy HTTPS.

## Pruebas antes del despliegue

401 pruebas aprobadas: server 108 (incluidas 6 de TLS), shared 215, compiler 70 y web 8. Las seis
pruebas TLS usan un PostgreSQL 17 desechable real; los rechazos ocurren en la conexión, no en mocks.
Además se repite la suite completa del servidor sobre TLS verificado. Tipos/lint/build comprobados.
No se repiten compilaciones reales de TeX: ni el worker ni su sandbox se modifican en este cambio.

## Operación y revisión

El script de generación se niega a sobrescribir certificados. Se requiere renovación anual de la
hoja y respaldo de la CA/claves; la automatización de renovación se registra en backlog.
Los contextos Docker son listas de inclusión y excluyen secrets/. Git también lo ignora.
No se envía la CA privada al backend, ni se imprime ninguna clave en logs o informes.

La instrucción /security-review del repo no está disponible como skill/comando en esta sesión.
Revisión manual: identidad DNS, confianza de CA, downgrade por URL/versión, HBA, permisos de claves,
montajes de secretos, conexión del rotador y datos/credenciales conservados. TLS autentica al servidor;
SCRAM autentica al usuario de BD. No se configura mTLS ni se modifica TLS de Redis/MinIO.

## Producción verificada — 30 de noviembre de 2026

Desplegado en la rama cifrado, código c0fdeab. ssl=on; la conexión del backend comprobada mediante
pg_stat_ssl negocia TLSv1.3, TLS_AES_256_GCM_SHA384, 256 bits. HBA sin errores; una conexión TCP
sin TLS con las mismas credenciales devuelve rechazo 28000. La clave de servidor tiene permisos
600, propiedad postgres:postgres. El certificado vence el 30 de noviembre de 2027 a las 17:43 UTC.
El generador repetido no modifica las claves existentes.

10 comprobaciones funcionales HTTPS aprobadas: API, registro temporal, privacidad por canal AES,
crear/leer/actualizar proyecto, consultar bitácora, borrar proyecto, logout y retirar la cuenta.
Se conserva 1 proyecto, 1 archivo y 4 cuentas existentes. La bitácora pasa de 17 a 20 eventos por
las tres mutaciones desechables de auditoría. Los servicios quedan saludables; solo se recrearon
postgres y server. Redis, MinIO, worker y frontend siguieron ejecutándose.

Se guardó respaldo privado de PostgreSQL, .env, Compose, certificados e imagen de recuperación.
.env se comprobó idéntico antes/después; las claves AT_REST no se regeneraron. Los permisos de
metadatos Git y dos carpetas con archivos de root se corrigieron para actualizar el checkout; los
cuatro archivos que no podían retirarse eran idénticos al commit y se conservaron en respaldo.
La infraestructura y las claves de pruebas aisladas se eliminaron después de la verificación.
