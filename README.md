# latexweb

Editor LaTeX web, al estilo de Overleaf: proyectos con imágenes, compilación a PDF en un sandbox,
colaboración en tiempo real con cursores y SyncTeX (del código al PDF y del PDF al código).

![Editor con el PDF compilado](docs/img/editor.png)

| Mis proyectos | Entrar |
|---|---|
| ![Lista de proyectos](docs/img/proyectos.png) | ![Inicio de sesión](docs/img/entrar.png) |

## Arquitectura
```mermaid
flowchart LR
    B((Navegador)) -->|"HTTP /api"| S["server<br/>Fastify · API REST"]
    B <-->|"WebSocket /collab<br/>Yjs"| S
    S --> PG[("PostgreSQL<br/>Drizzle")]
    S --> M[("MinIO<br/>archivos y PDF")]
    S -->|"cola BullMQ"| R[("Redis")]
    R --> C["compiler<br/>worker"]
    C -->|"contenedor efímero<br/>sin red · CPU/RAM/tiempo limitados"| T["TeX Live + latexmk"]
    C --> M
```

- **Colaboración:** cada documento es un Yjs compartido por Hocuspocus; los cambios y cursores viajan por
  WebSocket y se guardan en Postgres.
- **Compilación aislada:** el worker toma el trabajo de la cola, baja los archivos de MinIO, compila en un
  contenedor de TeX Live sin red y con límites, y sube el PDF, el log y el SyncTeX.
- **Permisos:** toda acción sobre un proyecto, también en el WebSocket, pasa por la misma verificación de
  acceso.
- **Cifrado propio** ([`docs/specs/cifrado.md`](docs/specs/cifrado.md)): AES-256-GCM implementado a mano en
  `shared/src/crypto/`, sin librerías de cifrado. Login, registro y la recogida única posterior a Google entregan K_tx mediante TLS.
  Las rutas privadas de `/api` usan sobres con anti-replay; los avisos/proveedores públicos, OAuth,
  health y documentación son excepciones explícitas. Cada trama del WebSocket va sellada. En reposo, el nombre y las rutas de los proyectos, el texto, los binarios, los PDF y los
  jobs se guardan cifrados con una clave versionada que se puede rotar.

## Requisitos
- Docker (Docker Desktop o Engine 28 o posterior).
- Para desarrollar fuera de los contenedores: Node 22 (`.nvmrc`) y pnpm por corepack (`corepack enable pnpm`).

## Levantar todo con Docker
Con Docker iniciado, en Linux, macOS o Git Bash (Windows):
```sh
sh ops/setup.sh
```
La primera vez crea `.env` con claves aleatorias y los certificados TLS de PostgreSQL en `secrets/` (ninguno
se sube a git); las siguientes los conserva y solo hace `docker compose up -d --build`. Desde PowerShell:
`& "$env:ProgramFiles\Git\bin\bash.exe" ops/setup.sh`.

Guarda una copia privada de `.env` y `secrets/postgres-tls`: los datos están cifrados con las claves de
`.env`, y perderlo es perder los datos. Si falta `.env` pero ya hay volúmenes, el script se detiene.

La primera vez tarda: construye la imagen de TeX Live completa (~5 GB). Después:

| Servicio | URL en el equipo |
|---|---|
| Web | http://127.0.0.1:55173 |
| API (Swagger en `/api/docs`) | http://127.0.0.1:53000/api |
| Consola de MinIO | http://127.0.0.1:59001 |
| Postgres / Redis | `127.0.0.1:55432` / `127.0.0.1:56379` |

Los puertos son poco comunes a propósito, para no chocar con otros proyectos. La web publica el
puerto `55173` en `0.0.0.0`; la API y la infraestructura solo se publican en `127.0.0.1`.
Para acceder por IP pública o dominio, agrégalo a `ALLOWED_HOSTS` en `.env` y recrea los servicios.
El servicio `texlive-image` solo construye la imagen de las compilaciones y termina:
es normal verlo detenido.

> El worker de compilación monta el socket de Docker (equivale a root sobre el host): este compose es
> para uso local, no para producción.

## Desarrollo con recarga en caliente
```sh
docker compose up -d postgres redis minio texlive-image
pnpm install
pnpm dev                    # server, compiler y web (Vite en http://127.0.0.1:55173)
```

## Comandos
Para descargar los cambios en una copia clonada desde GitHub:

```sh
git switch develop
git pull --ff-only origin develop
docker compose up -d --build
```

El archivo `.env` es propio de cada servidor y no se publica en Git. Para HTTPS, configura
`ALLOWED_HOSTS` con tu dominio, `ALLOWED_ORIGINS=https://tu-dominio` y `COOKIE_SECURE=true`.
Si la carpeta del servidor se copió manualmente y no contiene `.git`, clona el repositorio en otra
carpeta y copia allí tu `.env` antes de levantar Compose. El proyecto Compose se llama `latexweb`,
por lo que conserva los volúmenes existentes; no uses `down -v` al actualizar.

Las correcciones y la configuración de HSTS de Nginx Proxy Manager están documentadas en
[`docs/revision-zap-2026-11-27.md`](docs/revision-zap-2026-11-27.md).

| Comando | Qué hace |
|---|---|
| `pnpm test` | Tests de todas las apps (con postgres, redis y minio levantados) |
| `pnpm test:compile` | Compilaciones reales con Docker y TeX Live (lentas) |
| `pnpm lint` / `pnpm typecheck` | ESLint y TypeScript |
| `pnpm db:generate` | Genera la migración después de cambiar `server/src/schema.ts` |
| `pnpm crypto:demo` | Demostración de AES-256-GCM, CMAC, la fuerza bruta de DES y OTP |
| `pnpm crypto:rotate` | Vuelve a cifrar Postgres y MinIO con la versión actual de la clave de reposo |

### Rotar la clave de reposo
1. Generar una clave nueva y agregarla: `AT_REST_KEYS=1:<vieja>,2:<nueva>`, `AT_REST_KEY_VERSION=2`.
2. Reiniciar server y compiler (`docker compose up -d server compiler`): lo nuevo ya se cifra con la 2.
3. `pnpm crypto:rotate` (con `DATABASE_URL` y `S3_ENDPOINT` del despliegue): informa cuántas filas y
   objetos hay por versión antes y después.
4. Con la versión 1 en 0, quitarla (`AT_REST_KEYS=2:<nueva>`) y reiniciar.

Las claves no se guardan en el repositorio y necesitan respaldo: sin ellas los datos no se recuperan.
Al actualizar desde una versión sin cifrado, el server cifra solo los datos existentes al arrancar, y
todos tienen que volver a iniciar sesión una vez.

## Estructura
Monorepo con pnpm workspaces: las apps comparten los contratos de la API y la validación de rutas
(`shared/`), así que hay un solo lockfile y un `node_modules/` en la raíz.

```
server/     API REST (Fastify) y colaboración (Hocuspocus/Yjs), con Postgres y MinIO
compiler/   worker que compila en contenedores sin red; texlive/ es la imagen de TeX Live
web/        React + Vite: editor (CodeMirror), visor PDF (PDF.js)
shared/     tipos de la API, códigos de error y utilidades puras comunes
docs/       roadmap, backlog y specs de cada funcionalidad
```
Cada app tiene su `Dockerfile`, su `vitest.config.ts` y sus tests en `test/`. Plan y estado:
[`docs/roadmap.md`](docs/roadmap.md). Convenciones de trabajo: [`CLAUDE.md`](CLAUDE.md).


## Google e invitaciones por correo (develop)

En el `.env` del servidor configura `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
`SESSION_SECRET` (aleatorio, mínimo 32 bytes; por ejemplo `openssl rand -hex 32`),
`PUBLIC_URL=https://pliego.duckdns.org` y `COOKIE_SECURE=true`. Los secretos nunca van a Git
ni a variables `VITE_`. En Google Cloud usa un cliente OAuth de aplicación web:

- Origen autorizado: `https://pliego.duckdns.org`.
- URI de redirección autorizada exacta: `https://pliego.duckdns.org/api/auth/google/callback`.
- Configura la pantalla de consentimiento; si está en pruebas, añade los usuarios de prueba.

El callback se deriva de PUBLIC_URL; no hace falta GOOGLE_REDIRECT_URI. Mantén el dominio en
ALLOWED_HOSTS y ALLOWED_ORIGINS. No uses comodines. El navegador solo se redirige a Google;
no requiere debilitar CSP ni instalar un SDK externo. Referencia: [Google OIDC](https://developers.google.com/identity/openid-connect/openid-connect).

Para enviar invitaciones configura también:

```dotenv
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SSL=false
SMTP_USER=tu-cuenta@gmail.com
SMTP_FROM=tu-cuenta@gmail.com
SMTP_PASSWORD=tu-contraseña-de-aplicación
```

En Gmail usa una contraseña de aplicación permitida por tu cuenta. El puerto 587 usa STARTTLS
obligatorio; 465 requiere SMTP_SSL=true. Consulta [SMTP de Nodemailer](https://nodemailer.com/smtp).
No hay que abrir un puerto entrante de correo: es una conexión saliente al proveedor SMTP.
Sin credenciales Google no aparece su botón; sin SMTP no se permite enviar invitaciones.
La configuración parcial se rechaza al arrancar, sin imprimir los secretos.

Desde Compartir, el dueño indica correo, rol y vencimiento. El correo contiene un enlace de un solo
uso: abrirlo no añade miembros. Solo lo acepta una cuenta con ese mismo correo verificado por Google;
funciona en otro navegador después de iniciar sesión. Una cuenta local existente debe entrar primero
con su contraseña y elegir «Vincular Google» en su menú. No se fusionan cuentas solo por email.
Otra cuenta recibe 403, sin ver datos del proyecto. Las invitaciones vencidas, revocadas o aceptadas
no sirven. Los enlaces libres anteriores se identifican como tales y conservan su comportamiento;
puedes revocarlos desde Compartir. La UI crea únicamente invitaciones vinculadas al destinatario.
El envío aceptado por SMTP no garantiza entrega en bandeja de entrada: revisa spam y el proveedor.

En un checkout Git del servidor, con cambios locales guardados:

```bash
git fetch origin
git switch develop
git pull --ff-only origin develop
docker compose up -d --build server web
```

Las migraciones aditivas se aplican al iniciar el backend; conserva tus respaldos habituales. No borres
volúmenes. Si tu carpeta del servidor fue copiada sin `.git`, usa el procedimiento de clonación descrito
arriba y conserva `.env`, el nombre Compose y los volúmenes existentes. Las actualizaciones futuras
se descargan con el mismo `git pull --ff-only origin develop` y reconstrucción.

## Privacidad y aceptación

El aviso público está en `/privacidad`, con ARCM Solutions como responsable y
jona16lozada@gmail.com como contacto, según la configuración indicada para esta instancia.
Después de autenticar con Google o contraseña, `/privacidad/aceptar` exige una casilla explícita
antes de usar proyectos o aceptar invitaciones. Se puede cerrar sesión sin aceptar. También se
aplica a las cuentas y sesiones existentes: la migración no registra aceptación retroactiva.
La API de proyectos y el WebSocket comprueban el registro en el servidor.

`privacy_acceptances` conserva usuario, versión y fecha del servidor; no añade IP ni agente del
navegador. La aceptación es idempotente y persiste en nuevas sesiones. El texto y su versión están
en `shared/src/privacy.ts`: al modificarlo se debe cambiar la versión para pedir nueva aceptación.
Los registros históricos se eliminan en cascada al eliminar la cuenta. El consentimiento de Google
solo autentica; no reemplaza esta aceptación del aviso de Pliego.

El texto describe el tratamiento implementado y el canal de solicitudes. ARCM Solutions debe
completar y revisar los detalles operativos y legales que correspondan (plazos efectivos de registros
y respaldos, ubicación/proveedores, transferencias y demás información de su operación). La casilla
no acredita por sí sola cumplimiento integral de la normativa. Referencia: [SPDP, consentimiento](https://www.spdp.gob.ec/docs/proteccion-de-datos-personales/general/consentimiento/).

El logo del botón procede del [recurso oficial de Google](https://developers.google.com/static/identity/images/g-logo.png)
y se sirve localmente, sin SDK externo ni cambios que relajen CSP. Referencia: [guía de marca](https://developers.google.com/identity/branding-guidelines).

Descarga `develop` y reconstruye `server` y `web` como se indica arriba. La migración
`0005_aceptaciones_privacidad.sql` se aplica al arrancar; conserva los respaldos habituales.

## Permisos y bitácora de cambios

El rol de colaboración se vuelve a consultar en PostgreSQL en cada mensaje. Los campos adicionales
no pueden cambiar identidad ni privilegios; las operaciones permitidas al dueño siguen funcionando.
La migración `0006_bitacora_mutaciones.sql` añade una bitácora HTTP/WebSocket con actor de sesión,
recurso, resultado y metadatos antes/después, sin copiar texto ni tokens. El dueño consulta los
últimos eventos en `GET /api/projects/:id/audit-events?limit=50` (máximo 100).

El aviso `2026-11-27.2` explica el historial, requiere nueva aceptación y debe desplegarse
reconstruyendo **server y web**. La bitácora se conserva al borrar proyectos; los registros pendientes
exigen comprobar el estado real antes de repetir la operación. Detalles, pruebas y límites en
[revisión de peticiones manipuladas](docs/revision-peticiones-manipuladas.md).

## Integración de cifrado en develop

La migración nueva es `0007_integrar_cifrado.sql`; se conservan sin cambios las migraciones 0000–0006
que ya tenía develop. Además de proyectos/archivos/documentos, los snapshots de `mutation_audit`
se cifran con AES-256-GCM, versión de clave y AAD de fila/columna. `crypto:rotate` también los incluye.
Las sesiones anteriores se invalidan una vez; Google conserva su flujo y recoge K_tx en un POST de
un solo uso ligado a cookie HttpOnly firmada y sesión, sin claves en la URL.

Antes de actualizar, respalda BD, objetos y `.env`, deja terminar las compilaciones en curso y añade
a `.env` las claves `AT_REST_KEYS`, `AT_REST_KEY_VERSION` y `AT_REST_INDEX_KEY` descritas arriba.
Son secretos distintos de GOOGLE_CLIENT_SECRET y SESSION_SECRET. No regeneres claves existentes.
Server y compiler deben usar el mismo anillo. No cambian puertos ni el dominio permitido.

```sh
git fetch origin
git switch develop
git pull --ff-only origin develop
sudo docker compose up -d --build server compiler web
```

Se reconstruyen juntos los tres servicios: el frontend necesita el nuevo protocolo y el worker,
las claves y el formato de trabajos cifrados. No borrar volúmenes. El primer arranque cifra los datos
legados; los artefactos temporales de compilaciones previas se descartan y pueden recompilarse.
Los jobs antiguos no se convierten en jobs cifrados: termina la cola antes de cambiar de versión.
Conservar las claves y el índice permite leer los datos y mantener sus rutas en futuras actualizaciones.
Detalles y límites: [revisión de integración](docs/revision-integracion-cifrado.md).

## TLS obligatorio entre backend y PostgreSQL

En Docker, PostgreSQL exige **TLS 1.3 por TCP** y SCRAM-SHA-256. El backend verifica la CA y el
nombre `postgres` con `rejectUnauthorized: true`; el certificado también permite localhost y sus
IPs para herramientas locales. El socket Unix de mantenimiento conserva su política anterior.
No se abren puertos nuevos. Esto complementa AES-GCM en los campos guardados.

Primera configuración, desde la raíz del repo:

```bash
sh ops/postgres/generate-tls.sh
```

Genera una CA privada (10 años) y un certificado de servidor (1 año) en `secrets/postgres-tls/`.
El script se niega a sobrescribir ese directorio. Respalda sus claves con permisos privados; Git y
los contextos Docker las excluyen. Nunca publiques `ca.key` ni `server.key`. Solo PostgreSQL recibe
la clave del servidor, copiada a tmpfs y modo 600; el backend recibe únicamente `ca.crt`.

Para actualizar una instalación existente: respaldo habitual de BD/objetos/.env, descargar `cifrado`,
generar los certificados si aún no existen y ejecutar:

```bash
sudo docker compose build server
sudo docker compose up -d --no-deps postgres
sudo docker compose up -d --no-deps server
```

El cambio requiere una breve reconexión de la aplicación. No uses `down -v` ni regeneres las claves
AT_REST: no cambian. No se requieren migraciones SQL nuevas. Server y `crypto:rotate` leen
`DATABASE_TLS_CA_FILE` desde config.ts; Docker lo fija a `/certs/ca.crt`. Para `pnpm dev` o rotación
fuera de Docker, define `DATABASE_TLS_CA_FILE=../secrets/postgres-tls/ca.crt` en `.env` (cwd server).
No añadas sslmode/sslrootcert/sslkey a DATABASE_URL cuando uses esta variable: node-postgres podría
reemplazar la configuración SSL y el código lo rechaza explícitamente.

Los tests locales detectan la CA generada y conectan por TLS a la BD de pruebas; con credenciales o
puerto distintos usa TEST_ADMIN_DATABASE_URL y parámetros `sslmode=verify-full` y `sslrootcert`.
Nunca apuntes los tests a la base de producción: el setup recrea `latexweb_test`.
La suite `postgres-tls.test.ts` requiere TEST_TLS_DATABASE_URL (sin parámetros SSL), TEST_TLS_CA_FILE
y TEST_TLS_WRONG_CA_FILE de infraestructura desechable; el nombre `postgres-wrong` debe resolver al
mismo servidor TLS sin estar incluido en su certificado. Prueba conexión válida, TCP plano, CA
incorrecta, DNS incorrecto, TLS 1.2 y anulación de opciones mediante URL.

Renueva el certificado de servidor **antes de un año**, conservando la CA que el backend confía;
sustituye certificado/clave de forma privada y recrea postgres para copiar los nuevos a tmpfs.
Si cambias la CA, actualiza también el certificado del servidor y la CA montada en el backend.
Ver [revisión TLS](docs/revision-tls-postgres.md) y
[documentación de PostgreSQL](https://www.postgresql.org/docs/17/ssl-tcp.html).
