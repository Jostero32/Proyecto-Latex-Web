# Integración de cifrado con develop

Se integra `origin/cifrado` (`bca67e1`) conservando Google, invitaciones vinculadas al destinatario,
privacidad, listas de campos, CSRF, permisos por mensaje y bitácora de develop (`dbb1a83`).
No se cambió la identidad Git global ni se desplegó en producción.

## Conflictos resueltos

- Historial de migraciones de develop conservado: 0000–0006. Se genera 0007 con Drizzle y se ajustan
  los USING de texto/JSON a bytea y el borrado de sesiones sin K_tx antes de añadir campos NOT NULL.
  No se reemplazan snapshots antiguos ni se reutilizan los números de las migraciones de Google.
- `getSession` cifra K_tx en reposo, limita duración/inactividad y carga la aceptación vigente.
  `requireUser` aplica privacidad aunque el canal haya precargado al usuario.
- Google mantiene PKCE, nonce, state y validación oficial del ID token. Callback entrega una cookie
  HttpOnly firmada para un handoff de un solo uso en Redis, ligado al hash de la nueva sesión.
  POST `/auth/google/session` exige Origin con cookie y entrega K_tx bajo TLS, sin claves en URL.
  El frontend recoge el handoff antes de recuperar claves de otras pestañas. Sin handoff: 204.
- Aviso público y proveedores se mantienen accesibles antes de autenticar. Aceptación de privacidad,
  invitaciones y demás datos privados usan el canal cifrado. Las invitaciones siguen exigiendo que
  la identidad verificada coincida con el destinatario; el nombre del proyecto se abre antes del mail.
- El registro de auditoría termina antes de cifrar la respuesta, por lo que conserva el UUID de los
  proyectos creados y enlaces. Sus snapshots se construyen con nombres/rutas descifrados y se
  almacenan cifrados con AAD de tabla, columna y UUID. La rotación también procesa estos registros.
- WebSocket conserva revalidación de sesión, aceptación y membresía por mensaje junto a tramas
  cifradas, vínculo a conexión, secuencia y rechazo de replay. Lector no persiste frames modificados.

## Verificación

La prueba de migración crea una base aparte dentro de PostgreSQL desechable, instala únicamente
0000–0006, carga usuario Google, aceptación, sesión antigua, proyecto, archivo, documento e historial,
y aplica 0007. Comprueba invalidación de la sesión antigua, preservación de identidad/aceptación,
cifrado de datos legados y lectura de proyecto/historial tras rotar 1→2 y retirar la clave 1.

La suite conserva pruebas de permisos, CSRF, bitácora, Google, invitaciones y privacidad; añade el
handoff único y su rechazo con otra sesión, sin Origin o con Origin ajeno. También ejecuta vectores
criptográficos, GCM contra node:crypto, rechazo de sellos/replay, frames repetidos y de otra conexión,
rotación de filas/objetos y compilaciones reales de fixtures dentro de contenedores aislados.

Las pruebas de servidor/compilación usan PostgreSQL, Redis y MinIO temporales sin puertos públicos,
separados de las bases y objetos del servidor productivo. No se rotan claves de producción.
Resultados: **395 pruebas aprobadas** (server 102, shared 215, compiler 70 y web 8), más
**19 compilaciones reales aprobadas**. Tipos de los cuatro paquetes, lint y build web aprobados.
Las herramientas locales se ejecutaron desde node_modules; el servidor usó pnpm en el runner.
El runner de compilación avisó de una ruta de store de pnpm distinta por el montaje temporal; la
suite se ejecutó y terminó con las 19 pruebas aprobadas. No se modificó el store de producción.

## Revisión y límites

`/security-review` no está disponible como skill/comando en esta sesión. Se revisó manualmente el
diff de integración, especialmente la privacidad con sesión precargada, las excepciones del canal,
la entrega de K_tx, las migraciones y los datos de auditoría que hubieran quedado en claro.
Los riesgos documentados del cifrado académico propio (JS no constante, memoria, XSS, pérdida de
claves y metadatos visibles) y la retención/volumen de auditoría siguen en specs y backlog.
El servidor descifra para compilar: no es cifrado de conocimiento cero. No se afirma auditoría
criptográfica independiente ni ausencia de vulnerabilidades.

No se ejecuta un acceso real a Google ni se envían correos a destinatarios reales; los tests usan
proveedor/SMTP simulados. La validación automatizada no sustituye una revisión visual completa del
editor, sus pestañas y PDF en un navegador. La actualización requiere las tres variables AT_REST_*
y reconstruir server, compiler y web juntos; ver README. El esquema se actualiza desde develop;
una BD que ya hubiera aplicado las migraciones divergentes de cifrado requiere revisión específica.
