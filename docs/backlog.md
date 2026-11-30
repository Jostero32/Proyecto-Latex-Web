# Backlog

Hallazgos medios y bajos, y cosas fuera de alcance de cada spec. Lo crítico y alto se corrige en el
momento (CLAUDE.md, "Forma de trabajo"). Ordenado por prioridad dentro de cada sección.

## Seguridad y robustez
| Prioridad | Origen | Ítem |
|---|---|---|
| media | auth | **Rate limit por IP detrás de un proxy:** en compose todas las peticiones llegan con la IP del gateway de Docker, así que el límite "por IP" es global (10 fallos bloquean el login de todos durante 15 min). En producción configurar `trustProxy` con la IP del proxy (spec `despliegue`). |
| media | compilación | **Socket de Docker en el worker** (= root sobre el host): para producción, Docker sin root o gVisor (spec `despliegue`). |
| media | auth | **El rate limit falla abierto** (`skipOnError: true`): con Redis caído, login y registro quedan sin límite. Opción: fallar cerrado o usar un limitador en memoria como respaldo. |
| media | auth | **Bloqueo dirigido:** con el límite por email, 10 intentos fallidos dejan a la víctima sin login 15 min. Opción: contar por email solo los fallos y con un tope más alto. |
| baja | auth | Cookie `sid` sin prefijo `__Host-` (cookie tossing desde un subdominio): usar `__Host-sid` cuando `COOKIE_SECURE=true`. |
| baja | auth | `web` comparte la red `default` con `postgres`, y `server` usa el mismo usuario de base (con DDL) que `migrate`: red propia para postgres y un rol solo DML para el server. |
| baja | compilación | biber usa 49 de sus 83 bibliotecas nativas precalentadas; una función rara que necesite otra falla con "Read-only file system". |
| media | proyectos | **Subidas en memoria:** `POST /files` y la importación de zip leen todo en memoria (hasta `PROJECT_MAX_BYTES` por petición). Con varias a la vez el server puede quedarse sin RAM: limitar las subidas concurrentes o pasar a archivos temporales. |
| media | compilación | **Sin límite de compilaciones por usuario:** solo hay un tope global de la cola (`COMPILE_MAX_QUEUED`); un usuario puede llenarla. Rate limit por usuario (cuotas, spec `cierre`). |
| media | auditoría | **Volumen y retención de la bitácora:** cada update Yjs nuevo genera intención y resultado en PostgreSQL. Definir cuota de mutaciones por usuario, monitorizar espacio y acordar retención/particionado con el responsable antes de ampliar usuarios; la tabla no tiene purga automática. No borrar eventos pendientes sin comprobar su estado. |
| media | colaboración | **Sin tope de conexiones WebSocket por usuario:** cada una puede abrir documentos de sus proyectos y ocupar memoria. Limitar por usuario e IP. |
| baja | TLS PostgreSQL | Automatizar aviso/renovación del certificado interno antes de su caducidad anual; conservar CA y respaldos privados. El despliegue inicial deja el vencimiento documentado, sin renovación automática. |
| baja | api | Swagger UI está encendido por defecto (`API_DOCS`): en despliegue, apagarlo o dejarlo detrás de auth (spec `cierre`). |
| baja | proyectos | Un zip exportado de otro editor trae lo que dejó su compilación (`.aux`, `.bbl`, `.log`, `.synctex.gz`, `*-SAVE-ERROR`…): ocupa cuota y ensucia el árbol. Ignorarlo al importar, como `.git`. |
| baja | web | El visor del PDF no tiene capa de texto ni enlaces: no se puede seleccionar texto ni seguir `\ref` o `\href` dentro del PDF. |
| baja | web | Falta el minimapa opcional del editor que pide el diseño (CodeMirror no lo trae; hay un paquete aparte). |
| baja | web | El color de cada persona sale de su id (igual en todos los navegadores); dos personas pueden coincidir en el color. El nombre siempre acompaña. |
| baja | web | Los mensajes de `diagnostics` y los nombres de archivos vienen del usuario: la web los muestra como texto, nunca como HTML. |
| baja | compilación | El worker usa las credenciales raíz de MinIO: un usuario propio con permiso solo sobre `compilations/`. |
| baja | colaboración | **Cerrar sesión no corta los WebSockets abiertos** de esa sesión: siguen hasta que se cierran solos. Cerrarlos en logout (por usuario, como al quitar permisos). |
| baja | colaboración | El tope de documento estima el tamaño sumando todos los mensajes, también los de presencia (awareness): cerca del tope recalcula el tamaño exacto más seguido de lo necesario. |
| baja | proyectos | **Topes con carreras:** dos subidas simultáneas al mismo proyecto pueden pasar juntas el tope de bytes o de archivos (se calcula antes de escribir, sin bloqueo). |
| baja | proyectos | **Objetos huérfanos en MinIO** si falla la base después de subir un binario (orden deliberado: nunca filas sin objeto). Falta un barrido. |
| baja | auth | El rate limit guarda claves con el prefijo `latexweb-ratelimit-undefinedundefined-…` (cosmético, del plugin con `app.rateLimit()`). |
| media | cifrado | **Login y registro entregan K_tx solo con TLS**, que termina en Nginx Proxy Manager: quien controle el proxy ve esa respuesta. Opción: un intercambio de claves (ECDH hecho a mano) en el login. |
| media | cifrado | **`users.email` y `users.name` en claro** (el email es la clave del login y la del rate limit en Redis). Opción: el mismo índice ciego con AES-CMAC que `files.path_key`. |
| media | cifrado | **Mensajes grandes en memoria:** se cifra el mensaje entero; exportar un proyecto de 200 MB usa ~600 MB en el server y 50 MB bloquean el hilo del navegador ~1,5 s. Opción: fragmentos de 64 KB en streaming y cifrar en un Web Worker. |
| baja | cifrado | **Metadatos en claro:** método, ruta (también `/api/share/<token>`, que queda en los logs del proxy), estado, tamaños e ids; la ruta va autenticada como AAD. Opción: mandar el token del enlace dentro del sobre. |
| baja | cifrado | **Tablas indexadas con secretos** (S-box, tablas T, GHASH): canales de caché en teoría; JavaScript no garantiza tiempo constante. La comparación de etiquetas sí lo es. |
| baja | cifrado | **Rollback:** GCM no impide reponer un sellado viejo de la misma fila u objeto (mismo AAD). |
| baja | cifrado | La clave del índice ciego (`AT_REST_INDEX_KEY`) no rota: rotarla exige recalcular todos los `path_key`. |
| baja | cifrado | Swagger UI "Try it out" solo funciona en login y registro: el resto exige el canal cifrado. |

## Fuera de alcance (pendiente de spec)
- **proyectos:** renombrar o mover una carpeta entera en una sola operación (hoy, un PATCH por archivo);
  carpetas vacías; transferir la propiedad; salir de un proyecto compartido.
- **auth:** verificación de email, recuperación de contraseña, OAuth, 2FA, "cerrar todas las sesiones",
  borrar la cuenta.
- **compilación:** publicar `output.blg` (errores de biber) → `errores-del-log`.
