# latexweb

Editor LaTeX web, al estilo de Overleaf: proyectos con imágenes, compilación a PDF en un sandbox,
colaboración en tiempo real con cursores y SyncTeX (del código al PDF y del PDF al código).

![Editor con el PDF compilado](docs/img/editor.png)

| Mis proyectos | Entrar |
| --- | --- |
| ![Lista de proyectos](docs/img/proyectos.png) | ![Inicio de sesión](docs/img/entrar.png) |

## Arquitectura

```mermaid
flowchart LR
    B((Navegador)) -->|"HTTP /api"| S["server<br/>Fastify · API REST"]
    B <-->|"WebSocket /collab<br/>Yjs"| S
    S -->|"TLS 1.3"| PG[("PostgreSQL<br/>Drizzle")]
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
  `shared/src/crypto/`, sin librerías de cifrado. Login, registro y la recogida única posterior a Google
  entregan K_tx mediante TLS. Las rutas privadas de `/api` usan sobres con anti-replay; los
  avisos/proveedores públicos, OAuth, health y documentación son excepciones explícitas. Cada trama del
  WebSocket va sellada. En reposo, el nombre y las rutas de los proyectos, el texto, los binarios, los PDF
  y los jobs se guardan cifrados con una clave versionada que se puede rotar.
- **TLS con PostgreSQL:** la base exige TLS 1.3 y SCRAM-SHA-256; el backend verifica la CA propia del
  despliegue (ver [TLS entre backend y PostgreSQL](#tls-entre-backend-y-postgresql)).

## Requisitos

- Docker (Docker Desktop o Engine 28 o posterior).
- `sh` y `openssl` para preparar el entorno. En Windows vienen con Git for Windows (Git Bash).
- Para desarrollar fuera de los contenedores: Node 22 (`.nvmrc`) y pnpm por corepack (`corepack enable pnpm`).

## Levantar todo con Docker

Con Docker iniciado, desde la raíz del repo (en Windows, desde Git Bash):

```sh
sh ops/setup.sh
```

Desde PowerShell: `& "$env:ProgramFiles\Git\bin\bash.exe" ops/setup.sh`. En un servidor Linux sin
permisos sobre Docker, con `sudo`.

El script se puede repetir siempre:

- **La primera vez** crea `.env` desde `.env.example` con contraseñas y claves de cifrado aleatorias, y
  los certificados TLS de PostgreSQL en `secrets/postgres-tls/`. Ninguno se sube a git.
- **Las siguientes** los conserva tal cual y solo ejecuta `docker compose up -d --build`.
- **Si falta `.env` pero ya hay volúmenes con datos**, se detiene: los datos están cifrados con las claves
  del `.env` original y con claves nuevas no se pueden leer.

> Guarda una copia privada de `.env` y `secrets/postgres-tls/`. Perder las claves `AT_REST_*` es perder
> los datos. Nunca publiques `.env`, `ca.key` ni `server.key`.

La primera vez tarda: construye la imagen de TeX Live completa (~5 GB). Después:

| Servicio | URL en el equipo |
| --- | --- |
| Web | <http://127.0.0.1:55173> |
| API (Swagger en `/api/docs`) | <http://127.0.0.1:53000/api> |
| Consola de MinIO | <http://127.0.0.1:59001> |
| Postgres / Redis | `127.0.0.1:55432` / `127.0.0.1:56379` |

Los puertos son poco comunes a propósito, para no chocar con otros proyectos. La web publica el
puerto `55173` en `0.0.0.0`; la API y la infraestructura solo se publican en `127.0.0.1`.
El servicio `texlive-image` solo construye la imagen de las compilaciones y termina: es normal verlo
detenido.

> El worker de compilación monta el socket de Docker (equivale a root sobre el host): este compose es
> para uso local, no para producción.

## Desarrollo con recarga en caliente

Requiere haber corrido `sh ops/setup.sh` una vez (crea `.env` y los certificados). Para que `pnpm dev`
llegue a PostgreSQL por TLS, descomenta en `.env` la línea
`DATABASE_TLS_CA_FILE=../secrets/postgres-tls/ca.crt`. Después:

```sh
docker compose up -d postgres redis minio texlive-image
pnpm install
pnpm dev                    # server, compiler y web (Vite en http://127.0.0.1:55173)
```

Si el stack completo está corriendo, detén antes `server`, `compiler` y `web`
(`docker compose stop server compiler web`): usan los mismos puertos.

## Comandos

| Comando | Qué hace |
| --- | --- |
| `sh ops/setup.sh` | Prepara `.env` y TLS si faltan y levanta todo con Docker |
| `pnpm test` | Tests de todas las apps (con postgres, redis y minio levantados) |
| `pnpm test:compile` | Compilaciones reales con Docker y TeX Live (lentas) |
| `pnpm lint` / `pnpm typecheck` | ESLint y TypeScript |
| `pnpm db:generate` | Genera la migración después de cambiar `server/src/schema.ts` |
| `pnpm crypto:demo` | Demostración de AES-256-GCM, CMAC, la fuerza bruta de DES y OTP |
| `pnpm crypto:rotate` | Vuelve a cifrar Postgres y MinIO con la versión actual de la clave de reposo |

## Desplegar y actualizar un servidor

En un checkout git del servidor, con un respaldo previo de la base, los objetos de MinIO, `.env` y
`secrets/`:

```sh
git fetch origin
git switch develop
git pull --ff-only origin develop
sh ops/setup.sh
```

- `.env` es propio de cada servidor y no está en git; el script nunca lo sobrescribe. Si la carpeta del
  servidor se copió sin `.git`, clona el repositorio en otra carpeta y copia allí `.env` y `secrets/`
  antes de ejecutarlo.
- El proyecto Compose se llama `latexweb`, por lo que conserva los volúmenes existentes. No uses
  `docker compose down -v` al actualizar.
- Las migraciones se aplican solas al arrancar el server.
- Para acceder por IP pública o dominio, agrégalo a `ALLOWED_HOSTS` en `.env`. Con HTTPS, además
  `ALLOWED_ORIGINS=https://tu-dominio` y `COOKIE_SECURE=true`. Después, `docker compose up -d` para
  recrear los servicios.
- Las correcciones y la configuración de HSTS de Nginx Proxy Manager están en
  [`docs/revision-zap-2026-11-27.md`](docs/revision-zap-2026-11-27.md).

### Al actualizar desde una versión anterior

- **Sin cifrado → con cifrado** (migración `0007_integrar_cifrado.sql`): `setup.sh` no toca un `.env`
  existente, así que agrega a mano `AT_REST_KEYS`, `AT_REST_KEY_VERSION` y `AT_REST_INDEX_KEY` (ver
  `.env.example`; son secretos distintos de `GOOGLE_CLIENT_SECRET` y `SESSION_SECRET`). Deja terminar la
  cola de compilaciones antes: los jobs antiguos no se convierten. Server, compiler y web se reconstruyen
  juntos y deben usar el mismo anillo de claves. El primer arranque cifra los datos existentes y todos
  vuelven a iniciar sesión una vez. Detalles: [revisión de integración](docs/revision-integracion-cifrado.md).
- **Sin TLS → con TLS hacia PostgreSQL:** `setup.sh` genera los certificados si faltan. Implica una breve
  reconexión; no hay migraciones SQL ni cambian las claves `AT_REST`.
- **Aviso de privacidad y bitácora** (migraciones `0005` y `0006`): piden una nueva aceptación del aviso.

## Rotar la clave de reposo

1. Generar una clave nueva y agregarla: `AT_REST_KEYS=1:<vieja>,2:<nueva>`, `AT_REST_KEY_VERSION=2`.
2. Reiniciar server y compiler (`docker compose up -d server compiler`): lo nuevo ya se cifra con la 2.
3. `pnpm crypto:rotate` (con `DATABASE_URL` y `S3_ENDPOINT` del despliegue): informa cuántas filas y
   objetos hay por versión antes y después.
4. Con la versión 1 en 0, quitarla (`AT_REST_KEYS=2:<nueva>`) y reiniciar.

`AT_REST_INDEX_KEY` (índice ciego de las rutas) no rota.

## TLS entre backend y PostgreSQL

En Docker, PostgreSQL exige **TLS 1.3 por TCP** y SCRAM-SHA-256. El backend verifica la CA y el
nombre `postgres` con `rejectUnauthorized: true`; el certificado también permite localhost y sus
IPs para herramientas locales. El socket Unix de mantenimiento conserva su política anterior.
No se abren puertos nuevos. Esto complementa AES-GCM en los campos guardados.

`ops/postgres/generate-tls.sh` (lo llama `setup.sh`) genera una CA privada (10 años) y un certificado de
servidor (1 año) en `secrets/postgres-tls/`, y se niega a sobrescribir ese directorio. Solo PostgreSQL
recibe la clave del servidor, copiada a tmpfs con modo 600; el backend recibe únicamente `ca.crt`.

- Server y `crypto:rotate` leen `DATABASE_TLS_CA_FILE`; Docker lo fija a `/certs/ca.crt`. No añadas
  `sslmode`/`sslrootcert`/`sslkey` a `DATABASE_URL` cuando uses esta variable: node-postgres podría
  reemplazar la configuración SSL y el código lo rechaza.
- Los tests locales detectan la CA generada y conectan por TLS a la base de pruebas; con credenciales o
  puerto distintos usa `TEST_ADMIN_DATABASE_URL` con `sslmode=verify-full` y `sslrootcert`. Nunca apuntes
  los tests a la base de producción: el setup recrea `latexweb_test`.
- La suite `postgres-tls.test.ts` requiere `TEST_TLS_DATABASE_URL` (sin parámetros SSL),
  `TEST_TLS_CA_FILE` y `TEST_TLS_WRONG_CA_FILE` de infraestructura desechable; el nombre `postgres-wrong`
  debe resolver al mismo servidor TLS sin estar incluido en su certificado. Prueba conexión válida, TCP
  plano, CA incorrecta, DNS incorrecto, TLS 1.2 y anulación de opciones mediante URL.
- Renueva el certificado de servidor **antes de un año**, conservando la CA que el backend confía:
  sustituye certificado y clave de forma privada y recrea postgres para copiarlos a tmpfs. Si cambias la
  CA, actualiza también el certificado del servidor.

Ver [revisión TLS](docs/revision-tls-postgres.md) y la
[documentación de PostgreSQL](https://www.postgresql.org/docs/17/ssl-tcp.html).

## Google e invitaciones por correo

En el `.env` del servidor configura `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `SESSION_SECRET`
(aleatorio, mínimo 32 bytes; `setup.sh` ya lo genera), `PUBLIC_URL=https://pliego.duckdns.org` y
`COOKIE_SECURE=true`. Los secretos nunca van a git ni a variables `VITE_`. En Google Cloud usa un
cliente OAuth de aplicación web:

- Origen autorizado: `https://pliego.duckdns.org`.
- URI de redirección autorizada exacta: `https://pliego.duckdns.org/api/auth/google/callback`.
- Configura la pantalla de consentimiento; si está en pruebas, añade los usuarios de prueba.

El callback se deriva de `PUBLIC_URL`; no hace falta `GOOGLE_REDIRECT_URI`. Mantén el dominio en
`ALLOWED_HOSTS` y `ALLOWED_ORIGINS`, sin comodines. El navegador solo se redirige a Google; no requiere
debilitar CSP ni instalar un SDK externo. Referencia:
[Google OIDC](https://developers.google.com/identity/openid-connect/openid-connect).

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
obligatorio; 465 requiere `SMTP_SSL=true`. Consulta [SMTP de Nodemailer](https://nodemailer.com/smtp).
No hay que abrir un puerto entrante de correo: es una conexión saliente al proveedor SMTP.
Sin credenciales de Google no aparece su botón; sin SMTP no se permite enviar invitaciones.
La configuración parcial se rechaza al arrancar, sin imprimir los secretos.

Desde Compartir, el dueño indica correo, rol y vencimiento. El correo contiene un enlace de un solo
uso: abrirlo no añade miembros. Solo lo acepta una cuenta con ese mismo correo verificado por Google;
funciona en otro navegador después de iniciar sesión. Una cuenta local existente debe entrar primero
con su contraseña y elegir «Vincular Google» en su menú. No se fusionan cuentas solo por email.
Otra cuenta recibe 403, sin ver datos del proyecto. Las invitaciones vencidas, revocadas o aceptadas
no sirven. Los enlaces libres anteriores se identifican como tales y conservan su comportamiento;
puedes revocarlos desde Compartir. La UI crea únicamente invitaciones vinculadas al destinatario.
El envío aceptado por SMTP no garantiza entrega en bandeja de entrada: revisa spam y el proveedor.

## Privacidad y aceptación

El aviso público está en `/privacidad`, con ARCM Solutions como responsable y
<jona16lozada@gmail.com> como contacto, según la configuración indicada para esta instancia.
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
no acredita por sí sola cumplimiento integral de la normativa. Referencia:
[SPDP, consentimiento](https://www.spdp.gob.ec/docs/proteccion-de-datos-personales/general/consentimiento/).

El logo del botón procede del
[recurso oficial de Google](https://developers.google.com/static/identity/images/g-logo.png) y se sirve
localmente, sin SDK externo ni cambios que relajen CSP. Referencia:
[guía de marca](https://developers.google.com/identity/branding-guidelines).

## Permisos y bitácora de cambios

El rol de colaboración se vuelve a consultar en PostgreSQL en cada mensaje. Los campos adicionales
no pueden cambiar identidad ni privilegios; las operaciones permitidas al dueño siguen funcionando.
La bitácora HTTP/WebSocket guarda actor de sesión, recurso, resultado y metadatos antes/después, sin
copiar texto ni tokens; sus snapshots van cifrados con AES-256-GCM y `crypto:rotate` también los
incluye. El dueño consulta los últimos eventos en `GET /api/projects/:id/audit-events?limit=50`
(máximo 100).

El aviso `2026-11-27.2` explica el historial y requiere nueva aceptación. La bitácora se conserva al
borrar proyectos; los registros pendientes exigen comprobar el estado real antes de repetir la
operación. Detalles, pruebas y límites en
[revisión de peticiones manipuladas](docs/revision-peticiones-manipuladas.md).

## Estructura

Monorepo con pnpm workspaces: las apps comparten los contratos de la API y la validación de rutas
(`shared/`), así que hay un solo lockfile y un `node_modules/` en la raíz.

```text
server/     API REST (Fastify) y colaboración (Hocuspocus/Yjs), con Postgres y MinIO
compiler/   worker que compila en contenedores sin red; texlive/ es la imagen de TeX Live
web/        React + Vite: editor (CodeMirror), visor PDF (PDF.js)
shared/     tipos de la API, códigos de error y utilidades puras comunes
ops/        setup.sh y la configuración TLS de PostgreSQL
docs/       roadmap, backlog y specs de cada funcionalidad
```

Cada app tiene su `Dockerfile`, su `vitest.config.ts` y sus tests en `test/`. Plan y estado:
[`docs/roadmap.md`](docs/roadmap.md). Convenciones de trabajo: [`CLAUDE.md`](CLAUDE.md).
