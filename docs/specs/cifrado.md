# Spec: cifrado de extremo a extremo del sistema

## 1. Objetivo
Requisito de la materia Seguridad del Software: los datos viajan y se guardan cifrados en todo el
sistema (cliente → servidor, servidor → cliente, servidor ↔ Postgres, MinIO y Redis), con algoritmos
implementados a mano. El servidor ve el texto plano, porque compila el LaTeX: no es conocimiento cero.

## 2. Alcance
**Incluye**
- Núcleo criptográfico propio en `shared/src/crypto/`, portado de `cifrado/`: AES-256, AES-256-GCM,
  AES-CMAC (nuevo, para el índice ciego), DES y OTP (solo demostración).
- Clave de sesión `K_tx`: canal REST y canal WebSocket cifrados con AES-256-GCM.
- Cifrado en reposo con clave versionada: columnas de Postgres, objetos de MinIO y jobs de Redis. Incluye
  un script de rotación.
- Sesión de 30 min de inactividad y 12 h absolutas (hoy son 30 días).

**Reglas**: ningún algoritmo de cifrado viene de una librería (ni `node:crypto`, ni `crypto.subtle`, ni
CryptoJS, sjcl o forge). Usos permitidos, que quedan anotados:

| Uso | Dónde | Por qué se permite |
|---|---|---|
| argon2id (`@node-rs/argon2`) | `auth/passwords.ts` | hash de contraseña, permitido con librería |
| `createHash('sha256')` | `auth/service.ts` (token de sesión), `sharing/service.ts` (token de enlace) | **uso de hash, no de cifrado** |
| `randomBytes`, `randomUUID`, `crypto.getRandomValues` | auth, sharing, files, projects, compile, `crypto/random.ts` | fuente aleatoria del sistema operativo; no cifra nada |
| `createCipheriv` | solo `shared/test/crypto.test.ts` | oráculo de comparación |

**No incluye** (va a `docs/backlog.md`): `users.email` y `users.name` quedan en claro (el email es la
clave del login y la del rate limit en Redis), igual que los metadatos (ids, tamaños, fechas, roles) y
`compilations`. Tampoco se rota la clave del índice ciego ni se cifra en un Web Worker.

## 3. Diseño
Formato GCM de todo el sistema: `AesGcm.seal(key, plano, aad)` = `iv(12) ‖ cifrado ‖ tag(16)`, con un IV
aleatorio de 96 bits en cada mensaje y nunca un contador. Los AAD son texto UTF-8 con prefijo `lw1|`.

### 3.0 Rendimiento (medido en esta máquina con Node 24)
`cifrado/` cifra a 4,2 MB/s: GHASH bit a bit va a 9,9 MB/s y se lleva ~60 % del tiempo; AES por bloque
va a 24 MB/s. Hay dos prototipos desechables que dan el mismo resultado que el original: GHASH con tabla
de 4 bits (Shoup) a 154 MB/s y AES con tablas T de 32 bits generadas desde la S-box a 48 MB/s. **Decisión:**
las dos optimizaciones van en el Paso 1, para llegar a unos 35 MB/s (50 MB en ≈1,5 s), y cada mensaje se
cifra entero. Se mantienen los topes actuales (archivo de 50 MB, proyecto de 200 MB).

### 3.1 Clave de sesión `K_tx`
- Login y registro generan 32 bytes aleatorios y responden `{ user, txKey (base64url), serverTime }`
  junto con la cookie. **Es la única respuesta sin cifrado de aplicación, solo TLS. Limitación aceptada.**
- En `sessions` se guardan `tx_key_enc` (sellada con la clave de reposo, AAD
  `lw1|sessions|tx_key_enc|<id>|<v>`), `key_version` y `last_seen_at`. La migración borra las sesiones
  que ya existen: todos vuelven a iniciar sesión.
- La sesión vence a los 30 min sin actividad o a las 12 h. `last_seen_at` se actualiza como mucho una vez
  por minuto y cuentan tanto las peticiones REST como los mensajes del WebSocket. El logout o el
  vencimiento borran la fila, y con ella `K_tx`.
- **Navegador** (`web/src/lib/session-key.ts`): `K_tx` y el desfase de reloj (de `serverTime`) van en
  `sessionStorage`. Una pestaña nueva sin clave la pide a las abiertas por `BroadcastChannel`
  (`latexweb-session`) y espera ~300 ms; si nadie responde, va al login. El logout, un 401 o un
  `invalid_seal` borran la clave y avisan a las demás pestañas. Sin clave no hay sesión: `useMe` devuelve
  null.

### 3.2 Canal REST
Van cifradas todas las rutas bajo `/api` salvo `POST /auth/login`, `POST /auth/register`, `/api/health`
y `/api/docs*`. Las excluidas se marcan con `config: { channel: 'plain' }`; Swagger y health quedan fuera
del ámbito de los hooks.

- **Petición.** Cabecera `X-Lw-Request-Id` con 16 bytes aleatorios en hex. Con cuerpo (POST, PUT,
  PATCH), el cuerpo es el sellado con `Content-Type: application/vnd.latexweb.sealed`; sin cuerpo (GET,
  DELETE), el sellado va en base64url en `X-Lw-Sealed`. AAD = `lw1|req|<MÉTODO>|<url con query>|<id>`.
  En claro: `u32 largo ‖ JSON {id, ts, type} ‖ cuerpo`.
- **Anti-replay.** El `id` interno tiene que coincidir con la cabecera y `ts` tiene que estar dentro de
  ±60 s. Después, `SET lw:replay:<id> 1 NX PX 120000` en Redis: si la clave ya existe, es una petición
  repetida. Si Redis falla, se responde 503; el anti-replay nunca falla abierto.
- **Respuesta.** Se conserva el estado. `Content-Type` y `Content-Disposition` (que llevan nombres de
  proyecto y rutas) pasan al sobre; el cuerpo es el sellado, con AAD = `lw1|res|<id>|<estado>`. Un 204 va
  sin cuerpo. Los errores anteriores a validar el sello (sin sesión 401, errores del canal) van en claro
  como `{ error, message }`: no llevan datos del usuario.
- **Códigos nuevos** (`shared`): `sealed_required` 400 (cuerpo en claro a una ruta protegida),
  `invalid_seal` 400 (etiqueta, formato o clave), `stale_request` 400 y `replayed_request` 409.
- **Servidor** (`server/src/channel.ts`). Un hook `preParsing` carga la sesión y `K_tx`, deja
  `request.user` (así `requireUser` no vuelve a consultar la base), lee el cuerpo crudo con tope (el
  `bodyLimit` de la ruta más el sobre), descifra y valida. Después devuelve un stream con el cuerpo
  interno y fija `content-type` y `content-length` con `request.headers = …`. Está verificado en Fastify
  5.12.8: `handle-request.js` lee `request.headers`, y el getter mezcla `additionalHeaders`. Un hook
  `onSend` junta el payload (string, Buffer o stream) y lo sella. Las rutas JSON y sus esquemas no cambian.
- **Supuesto que resultó falso: multipart.** `@fastify/multipart` 10.1.8 lee `request.raw` (`this.raw`
  más `pipe` a busboy), no el payload de `preParsing`. Las dos rutas multipart (subir archivos, importar
  zip) pasan a un "formulario sellado": una lista binaria de partes `{name, filename?, data}`, codificada
  en `shared`. En esas dos rutas, `readParts(request)` reemplaza a `request.parts()` y aplica los mismos
  topes (archivos, tamaño, campos). `@fastify/multipart` queda sin uso y **se quita**.
- **Cliente** (`web/src/lib/api.ts`). `api()` y `fetchApi()` sellan y abren; `fetchApi` devuelve un
  `Response` armado con el texto plano, así los que lo llaman no cambian. `download()` pasa a `fetchApi`
  más `Blob` y `URL.createObjectURL`, con el nombre que trae el sobre. Las vistas previas `<img src>`
  (`EditorPage`, `FileTree`) usan un `useObjectUrl` y el enlace de exportar de `ProjectsPage` pasa a ser
  un botón. Swagger "Try it out" solo sirve para login y registro.

### 3.3 Canal WebSocket `/collab`
- Se mantiene todo lo que ya existe: Host y Origin, la cookie en el upgrade, `assertProjectAccess` en
  `onConnect`, la revalidación de sesión en `beforeHandleMessage` (ahora también marca actividad), el
  solo lectura y `disconnect`. Además, el upgrade deja `K_tx` en el contexto del peer.
- En `open`, el servidor genera un ID de conexión de 16 bytes y manda primero una trama de saludo:
  `seal(K_tx, connId, "lw1|ws|hello")`. Después llama a `handleConnection` con un `WebSocketLike` cuyo
  `send` sella `seq(u64) ‖ trama` con AAD `lw1|ws|<connId>|s2c`. Está verificado en
  `@hocuspocus/server` 4.8.0: `Connection` y `ClientConnection` mandan todo por `websocket.send`.
- En el hook `message` de crossws se abre la trama con AAD `…|c2s` y el `seq` tiene que ser
  estrictamente mayor que el último. Si algo falla, se cierra con 4400 `invalid-frame` y la trama nunca
  llega a `handleMessage`. Al reconectar es una conexión nueva, con ID y `seq` nuevos.
- **Cliente.** `web/src/features/editor/sealed-socket.ts` se pasa como `WebSocketPolyfill`. Está
  verificado en `@hocuspocus/provider` 4.8.0: `HocuspocusProvider` lo reenvía a
  `HocuspocusProviderWebsocket`, que hace `new WebSocketPolyfill(url)`, fija `binaryType` e `identifier`
  y usa `addEventListener` (open, message, close, error), `send`, `readyState` y `close`. La clase queda
  en CONNECTING hasta recibir el saludo, y entonces emite `open`.
- El codificador de tramas está en `shared/src/channel.ts` y lo usan el servidor, la web y los tests.

### 3.4 Cifrado en reposo
- **Claves.** `AT_REST_KEYS=1:<base64 32 B>,2:<…>`, `AT_REST_KEY_VERSION=2` y `AT_REST_INDEX_KEY=<base64 32 B>`.
  Las parsea un helper de `shared/src/env.ts` y solo se leen en el `config.ts` de server (las tres) y de
  compiler (las dos primeras). No tienen valor por defecto: sin ellas, la app no arranca (`ConfigError`).
  Compose las pasa como obligatorias (`${AT_REST_KEYS:?…}`) y `.env.example` explica cómo generarlas. Los
  tests generan claves aleatorias en cada corrida.
- **Postgres.** `bytea` = sellado, y una `key_version smallint` por tabla. AAD =
  `lw1|<tabla>|<columna>|<id de fila>|<versión>`.

  | Tabla | Columnas cifradas |
  |---|---|
  | `sessions` | `tx_key_enc` |
  | `projects` | `name`, `main_file` (es una ruta) |
  | `files` | `path`; `path_key` pasa a ser el índice ciego |
  | `documents` | `state` (estado Yjs de todo el proyecto) |

- **Índice ciego.** `path_key` = hex(AES-CMAC(`AT_REST_INDEX_KEY`, `projectId | pathKey(ruta)`)). Mantiene
  el índice único y la búsqueda por ruta. Filtra solo cuántos archivos tiene un proyecto: sin la clave no
  se puede probar `main.tex`. Los `orderBy(files.path)` y el `eq(files.path, …)` de `projects/service`
  pasan a ordenar en memoria y a comparar por `path_key` (un proyecto tiene como mucho 500 archivos).
- **MinIO.** Cada objeto es `"LWE1" ‖ versión(u16) ‖ sellado`, con metadato `x-amz-meta-lw-key-version`
  (sirve para listar en la rotación). AAD = `lw1|s3|<clave de origen>|<versión>`. Hoy la instantánea de
  compilación usa claves `compilations/<id>/input/<ruta>`, que filtran rutas, y `CopyObject`, que rompe un
  AAD atado a la clave. Pasa a `input/<fileId>` más un `manifest` sellado con `[{path, kind, key,
  aadKey}]`. Un binario copiado conserva su AAD de origen (`projects/<p>/files/<f>`), que el compiler lee
  del manifiesto. PDF, log y SyncTeX los sella el compiler.
- **Redis.** `CompileJobData` pasa a `{ compilationId, sealed }` con `{mainFile, engine}`, y el resultado
  a `{ sealed }`, porque los diagnósticos traen fragmentos del documento. Se descifran en
  `server/…/compile/queue.ts` y en el compiler. `JobSnapshot` mantiene su forma, así que la cola falsa de
  los tests no cambia.
- **Datos legados.** La migración convierte `text` en `bytea` (`USING convert_to(…, 'UTF8')`) con
  `key_version = 0`, que significa texto plano legado. Al arrancar, después de migrar, el server sella las
  filas v0 y los objetos sin metadato hacia la versión actual. Usa el mismo código que la rotación. En
  ejecución nunca se acepta v0.
- **Rotación.** `pnpm crypto:rotate` (`server/src/rotate-keys.ts`) procesa cada tabla por lotes de 100
  (`WHERE key_version <> actual FOR UPDATE SKIP LOCKED`): descifra con la versión de la fila, vuelve a
  cifrar y actualiza, con una transacción por lote. Vuelve a cifrar `projects/` y borra los objetos de
  `compilations/` con versión vieja (son temporales, vencen al día). Al final informa cuántas filas y
  objetos quedan por versión. Con 0, la versión vieja se puede quitar de `AT_REST_KEYS`. El README trae
  la demostración paso a paso.

### 3.5 DES y OTP en el sistema (cambio del 30 de noviembre, pedido del curso)
El curso exige que DES y OTP se usen sobre datos reales, no solo en la demo. Se integran donde no bajan
la seguridad: AES-256-GCM sigue siendo la protección principal en todos lados.

- **OTP en la entrega de `K_tx`.** Login, registro y la entrega tras Google son las únicas respuestas
  sin AES. Ahora el cliente genera en cada intento un pad aleatorio de 32 bytes (el largo de `K_tx`) y
  lo manda en la cabecera `X-Lw-Otp-Pad` (base64url). El servidor responde `txKeyOtp = K_tx ⊕ pad` en
  lugar de `K_tx`; el cliente lo descifra con `OneTimePad.decrypt`, que destruye el pad. El pad es de
  un solo uso, del mismo largo que el mensaje y aleatorio (las tres reglas de OTP). Sin la cabecera, la
  ruta responde 400 `otp_required`.
  **Qué aporta y qué no:** `K_tx` ya no aparece en claro en el cuerpo de ninguna respuesta (por ejemplo,
  en un registro o una caché de respuestas del proxy). El pad viaja en la petición por el mismo TLS, así
  que quien vea petición y respuesta juntas recupera `K_tx`: frente a ese atacante no mejora lo anterior.
- **DES en el resultado de compilación.** El resultado del job (diagnósticos con fragmentos del log del
  documento) se guarda en Redis cifrado así: DES-CBC (IV aleatorio de 8 bytes) por dentro y AES-256-GCM
  por fuera, como antes. La clave DES (8 bytes) se deriva de la clave de reposo de la versión con
  AES-CMAC(clave, `lw1|des|job-result`): no hay clave nueva que configurar, y rota con la de reposo.
  **Por qué no debilita:** para leer el resultado hay que romper primero AES-256-GCM; la fuerza bruta
  sobre los 56 bits de DES solo sirve después de eso. Un resultado guardado antes de este cambio no se
  abre y la compilación se informa como vencida (los jobs duran un día).
- `pnpm crypto:demo` sigue mostrando AES-GCM, la fuerza bruta de DES sobre 8 a 20 bits y OTP.

## 4. Archivos
- **Nuevos:** `shared/src/crypto/` (`aes256.ts`, `gcm.ts`, `cmac.ts`, `des.ts`, `otp.ts`, `cipher.ts`,
  `random.ts`, `demo.ts`), `shared/src/channel.ts`, `shared/test/crypto.test.ts`,
  `shared/test/channel.test.ts`, `server/src/channel.ts`, `server/src/at-rest.ts`,
  `server/src/rotate-keys.ts`, `server/test/channel.test.ts`, `server/test/at-rest.test.ts`,
  `web/src/lib/session-key.ts`, `web/src/features/editor/sealed-socket.ts`, y las migraciones en
  `server/drizzle/`.
- **Cambian:** `shared/src/{index,env,compilation}.ts` y `shared/src/api/auth.ts`; en server,
  `schema.ts`, `config.ts`, `app.ts`, `index.ts`, `storage.ts`, `package.json` (se quita
  `@fastify/multipart`) y las features auth, files, projects, sharing, collab y compile, más
  `test/helpers.ts` (un cliente que sella) y `test/collab.test.ts`; en compiler, `config.ts`,
  `storage.ts`, `processor.ts` y sus tests; en web, `lib/api.ts`, `features/auth/api.ts`,
  `features/editor/{collab,EditorPage,FileTree}.ts(x)` y `features/projects/ProjectsPage.tsx`; además
  `package.json` (scripts `crypto:demo` y `crypto:rotate`), `docker-compose.yml`, `.env.example`,
  `README.md`, `docs/backlog.md` y `docs/specs/revision-seguridad.md`.
- **Se borra:** `cifrado/`, al terminar el Paso 1.

## 5. Pasos
1. **Núcleo en `shared`.** Portar `cifrado/` a `shared/src/crypto/` con el `tsconfig` estricto del
   repositorio (`noUncheckedIndexedAccess`; `shared` no tiene tipos de DOM ni de Node, así que
   `getRandomValues` y `TextEncoder` se tipan con un cast local). GHASH con tabla de 4 bits y AES con
   tablas T, ambas generadas en código; `gfMul` bit a bit queda como referencia de prueba. AES-CMAC con
   los vectores de SP 800-38B (AES-256). Exportar solo GCM, CMAC, random y utilidades desde `index.ts`.
   Pasar las pruebas a vitest con los mismos vectores, comparar GHASH con tabla contra bit a bit, y
   agregar `crypto:demo`. Borrar `cifrado/`.
2. **Sesión y canal REST.** Migración de `sessions`, `K_tx`, vencimientos, anillo de claves en config
   (para `tx_key_enc`), `server/src/channel.ts`, formulario sellado y quitar multipart. Cliente
   `api()`/`fetchApi()`/`download()`, `session-key.ts` con relevo y vistas previas por `Blob`. Los helpers
   de test sellan, así los tests existentes siguen pasando. Test nuevo de punta a punta: camino feliz,
   etiqueta alterada, petición repetida, marca de tiempo vencida, cuerpo en claro rechazado, inactividad
   y vencimiento absoluto.
3. **Canal WebSocket.** Codificador de tramas en `shared`, saludo, `seq` y envoltura de `send` en el
   server, `SealedWebSocket` en la web. En `collab.test.ts` el cliente mínimo usa el codificador. Casos:
   dos clientes editando, trama reenviada a otra conexión (falla), `seq` repetido (se cierra), y que
   lectores, revocación y sesión vencida sigan como antes.
4. **Reposo y rotación.** Migración de `projects`, `files` y `documents`, `at-rest.ts`, almacenamiento
   sellado, manifiesto de compilación, compiler, jobs sellados, sellado de datos legados al arrancar y
   `crypto:rotate`. Compose y `.env.example`. Tests: consulta directa a Postgres y MinIO sin el texto
   plano, un sellado movido a otra fila falla, y una rotación 1→2 seguida de quitar la versión 1 deja
   todo legible por la API.

**Cierre:** `/security-review`; actualizar `revision-seguridad.md`, `backlog.md` y `README.md`; `grep` de
`node:crypto`, `crypto.subtle` y librerías de cifrado fuera de los tests, e informar el resultado. Una
verificación en vivo con `docker compose up -d --build`, con el tráfico visto en las herramientas de
desarrollo.

## 6. Criterios de aceptación
- [ ] Ningún algoritmo de cifrado viene de una librería; el `grep` final solo muestra los usos de la tabla
      del §2.
- [ ] Vectores FIPS-197, NIST GCM 13–16, DES y CMAC pasan; GCM coincide con `node:crypto` en 300 casos
      aleatorios.
- [ ] En las herramientas del navegador, toda petición y respuesta de `/api` (salvo login, registro, health
      y docs) y toda trama de `/collab` es `application/vnd.latexweb.sealed` o binaria ilegible.
- [ ] Una etiqueta alterada, una petición repetida, un `ts` fuera de ±60 s o un cuerpo en claro se
      rechazan; una trama copiada a otra conexión o con `seq` repetido cierra la conexión.
- [ ] La sesión vence a los 30 min sin actividad o a las 12 h; el logout destruye `K_tx` en el servidor
      y en todas las pestañas.
- [ ] En Postgres, MinIO y Redis no aparece el texto plano de nombres, rutas, documentos ni artefactos.
- [ ] Mover un sellado a otra fila u objeto hace fallar la etiqueta.
- [ ] Una rotación real 1→2 termina con 0 filas y objetos en la versión 1, y la app funciona sin ella.
- [ ] Se mantienen Host, Origin, `assertProjectAccess` (también en el WebSocket), el solo lectura, la
      revocación y la compilación sin red ni shell-escape.
- [ ] `pnpm test`, `pnpm typecheck` y `pnpm lint` en verde en cada paso.

## 7. Riesgos y limitaciones
- **Login y registro** entregan `K_tx` solo por TLS, que termina en Nginx Proxy Manager. Quien controle
  el proxy puede ver esa respuesta.
- **XSS:** `K_tx` en `sessionStorage` es legible desde JavaScript. Lo mitigan la CSP con nonce y la vida
  corta de la sesión.
- **Tiempo constante:** JavaScript no lo garantiza. La S-box, las tablas T y la tabla de GHASH se indexan
  con datos secretos, lo que abre canales de caché, igual que la S-box original. La comparación de
  etiquetas sí es de tiempo constante. Es aceptable para el curso y queda documentado.
- **Metadatos en claro:** método, ruta (incluido `/api/share/<token>`, que queda en los logs del proxy),
  estado, tamaños e ids. La ruta va autenticada como AAD, no cifrada.
- **Memoria y bloqueo:** cifrar todo el mensaje obliga a tenerlo entero en memoria. Exportar un proyecto
  de 200 MB tiene un pico de unos 600 MB en el server, y 50 MB bloquean el hilo del navegador ~1,5 s.
- **Perder `AT_REST_KEYS` es perder los datos:** las claves necesitan respaldo fuera del servidor. El
  compiler tiene la clave de reposo, porque la necesita para compilar.
- **Rollback:** GCM no impide reponer un sellado viejo de la misma fila u objeto (mismo AAD).
- **Redis caído → la API responde 503** (anti-replay). Un reloj del cliente desfasado se corrige con
  `serverTime`.
- **Sesiones existentes:** la migración las borra, así que todos vuelven a iniciar sesión una vez.

## Integración con develop (Google, privacidad y bitácora)

Las rutas públicas `/auth/privacy`, `/auth/providers`, los GET de inicio/callback OAuth y el POST
`/auth/google/session` quedan explícitamente fuera del canal de aplicación (siguen bajo TLS).
El último entrega K_tx una sola vez después de OAuth, con cookie HttpOnly firmada, Origin y sesión
coincidentes y consumo atómico en Redis. Sin handoff responde 204 y no entrega ninguna clave.
Login local, registro y handoff son los únicos que entregan K_tx en una respuesta TLS sin sobre.

Para instalaciones de develop, las dos migraciones iniciales de cifrado se consolidan como
`0007_integrar_cifrado.sql`, después de las migraciones 0000–0006 ya publicadas en develop.
Se preservan Google/aceptaciones y se cifran también los snapshots de bitácora, incluidos en rotación.
Ver `docs/specs/integrar-cifrado-develop.md` y `docs/revision-integracion-cifrado.md`.
