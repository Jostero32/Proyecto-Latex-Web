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
  `shared/src/crypto/`, sin librerías de cifrado. Login y registro entregan una clave de sesión (K_tx) y
  todo lo demás viaja sellado con ella: cada petición y respuesta de `/api` (con anti-replay) y cada trama
  del WebSocket. En reposo, el nombre y las rutas de los proyectos, el texto, los binarios, los PDF y los
  jobs se guardan cifrados con una clave versionada que se puede rotar.

## Requisitos
- Docker (Docker Desktop o Engine 28 o posterior).
- Para desarrollar fuera de los contenedores: Node 22 (`.nvmrc`) y pnpm por corepack (`corepack enable pnpm`).

## Levantar todo con Docker
```sh
cp .env.example .env        # y generar las claves AT_REST_* (ver el comentario en el archivo)
docker compose up -d --build
```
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
git pull --ff-only origin main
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
