# Revisión de SonarQube — 30 de noviembre de 2026

La ampliación posterior a más de 90 % global está registrada en `docs/revision-cobertura.md`.

Proyecto local: `proyecto-latex-web`, SonarQube 26.10.0.133078.
Inicialmente: seguridad E, fiabilidad C, mantenibilidad A, cobertura 0 %, duplicación 0,2 %.
Se consultaron 26 hallazgos abiertos mediante la API. No se cambiaron reglas ni severidades.

## Correcciones

- Contraseña PostgreSQL obligatoria por entorno, sin valor fijo en el backend ni en Compose.
- Comparación del correo mediante validación compartida con recorrido lineal y longitud acotada.
- Sustitución de regex con backtracking en base64, normalización de Origin, selección del documento
  principal, caché de assets y diagnóstico de errores. Se conservan las guardas de acceso y origen.
- Aleatoriedad criptográfica para el hash ficticio de login y las contraseñas de las pruebas.
- Caracteres bidireccionales expresados mediante escapes visibles, conservando su rechazo.
- Menú con teclado y foco, etiqueta de motor accesible y control de ancho con rol de slider.
- Foco del nombre únicamente al abrir explícitamente la edición, sin `autoFocus`.
- Imágenes del worker y TeX Live con UID 10001; grupo del socket configurable y sin capacidades
  adicionales CHOWN, DAC_OVERRIDE o FOWNER en el worker.
- Configuración de fuentes y pruebas de Sonar; informes LCOV reales mediante Vitest V8.
  Se añade jsdom para probar foco y teclado sin sesión ni red. Son dependencias solo de desarrollo.

## Repetir el análisis

Con infraestructura local de pruebas disponible (el setup recrea únicamente `latexweb_test` y vacía
`latexweb-test`), ejecutar:

```sh
pnpm test:coverage
pnpm typecheck
pnpm lint
pnpm --filter @latexweb/web build
read -s SONAR_TOKEN
export SONAR_TOKEN
pnpx sonarqube-scanner -Dsonar.host.url=http://localhost:9000
unset SONAR_TOKEN
```

No pasar `sonar.sources` por línea de comandos: el archivo `sonar-project.properties` configura
las fuentes propias y distingue las carpetas de pruebas. No guardar tokens en el repositorio.
El token divulgado en el chat debe revocarse y reemplazarse desde la cuenta de SonarQube.

## Antes de actualizar un despliegue existente

No se ha desplegado esta revisión en producción. Mantener la contraseña actual del volumen PostgreSQL
en `POSTGRES_PASSWORD`: cambiar solo `.env` no rota la contraseña de una base existente. Para una
instalación nueva, generar una contraseña propia; hexadecimal evita caracteres reservados de URL.

En Linux, definir `DOCKER_SOCKET_GID` con el GID real del socket. Docker Desktop local se comprobó
con GID 0. No conceder permisos globales al socket.

Con las compilaciones detenidas, construir las imágenes y migrar únicamente el propietario del
volumen de trabajo existente antes de recrear el worker:

```sh
docker compose stop compiler
docker compose build compiler texlive-image
docker compose run --rm --no-deps --user 0:0 compiler chown -R 10001:10001 /data/work
docker compose up -d texlive-image compiler
```

Ese comando privilegiado se limita a la migración del volumen; el proceso normal usa UID 10001.
No borrar volúmenes. El acceso al socket Docker sigue siendo equivalente a control privilegiado del
host: la nota A de SonarQube no sustituye la evaluación de ese riesgo ni una auditoría de seguridad.

## Verificación

Análisis final procesado del commit `0f22776`, tarea
`98b06b51-7ab4-4f55-8804-4e8f4b4aebf9`. Resultados consultados por API:

| Indicador | Antes | Después |
|---|---|---|
| Seguridad (MQR) | E | A |
| Fiabilidad (MQR) | C | A |
| Mantenibilidad (MQR) | A | A |
| Hallazgos abiertos | 26 | 0 |
| Cobertura global | 0 % | 52,6 % |
| Duplicación | 0,2 % | 0 % |
| Cobertura de código nuevo | Sin informe LCOV | 87,3 % |
| Quality Gate | Fallaba tras el primer reanálisis | Aprobado, sin condiciones ignoradas |

La cobertura global no es 80 % ni 100 %; sigue faltando cobertura automatizada de buena parte de
la interfaz. El Quality Gate exige 80 % sobre código nuevo y ese requisito sí se cumple.

Pruebas: 216 shared, 103 server, 70 compiler y 14 web aprobadas (403 en total), más 19 pruebas
de compilación real aprobadas con la imagen modificada. Tipos, lint y build web correctos.
Las seis pruebas TLS requieren un PostgreSQL TLS desechable y se omitieron porque no estaban
definidas sus variables `TEST_TLS_*`; no se presentan como ejecutadas en esta revisión.

Ambas imágenes se construyeron localmente con etiquetas `:sonar`, sin reemplazar las de producción.
Se comprobó UID 10001, acceso al daemon por grupo y escritura en un volumen anónimo con raíz de
solo lectura, sin capacidades y con `no-new-privileges`. El volumen se retiró al terminar.

La primera ejecución de las pruebas detectó que algunos tests de login aún suponían una contraseña
fija; se corrigió usando una contraseña aleatoria compartida dentro de cada archivo de pruebas.
La prueba de volumen también necesitaba inicializar explícitamente su volumen vacío para UID 10001;
los procesos de compilación y las comprobaciones posteriores usan ese UID sin privilegios.

Revisión de los cambios: se conservan autenticación, permisos HTTP y WebSocket, validación de Origin,
aislamiento sin red y shell-escape deshabilitado. No se modificó la implementación de DES/OTP ni el
cifrado de datos. El acceso privilegiado al socket sigue siendo una limitación del despliegue.
No se volvió a ejecutar ZAP ni la revisión visual completa de producción durante esta tarea.
