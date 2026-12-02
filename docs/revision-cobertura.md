# Cobertura de código propio — 30 de noviembre de 2026

SonarQube local, proyecto `proyecto-latex-web`. Análisis procesado:
`de7d87cc-5d7a-4cc0-9a15-aac512746d89`.

Confirmado de nuevo sobre el commit `f8546cf`, tarea
`5820ed38-36cb-4215-84ec-a35c2ec153c9`: mismas métricas, cero hallazgos y Quality Gate aprobado.

| Métrica global de SonarQube | Resultado |
|---|---:|
| Cobertura | **90,9 %** |
| Líneas cubiertas | 95,2 % |
| Condiciones cubiertas | 85,0 % |
| Seguridad / fiabilidad / mantenibilidad | **A / A / A** |
| Hallazgos abiertos | 0 |
| Duplicación | 0 % |
| Quality Gate | Aprobado, sin condiciones ignoradas |

La cobertura global anterior era 52,6 %. No se confunde cobertura global con la de código nuevo
(82,8 % en este análisis), ni cobertura de líneas con cobertura de condiciones.

## Alcance e informes

`sonar-project.properties` delimita fuentes a `server/src`, `compiler/src`, `shared/src`, `web/src`,
`ops` y los archivos de Docker/Vite seleccionados. Las carpetas `test` se declaran por separado.
`node_modules`, `dist`, `coverage` y `.scannerwork` están explícitamente excluidos. No se excluyeron
módulos propios porque carecieran de pruebas; también se mantienen los puntos de entrada y la demo.

Vitest instrumenta las fuentes propias de cada paquete, nunca las dependencias. Los cuatro LCOV se
combinan con `ops/merge-coverage.mjs`: `src/index.ts` se convierte, por ejemplo, en
`server/src/index.ts`, evitando ambigüedades entre paquetes. El script conserva los contadores reales
y rechaza rutas ajenas al paquete. El archivo final es `coverage/lcov.info`, ignorado por Git.

El scanner confirmó 189 archivos indexados y las exclusiones configuradas. La enumeración de archivos
mediante la API de componentes requería permisos que el token de análisis no tenía; no se modificaron
permisos para obtenerla.

## Pruebas y comprobaciones

515 pruebas aprobadas: 220 shared, 75 compiler, 108 server y 112 web. Seis pruebas TLS omitidas por
falta del PostgreSQL TLS desechable configurado mediante `TEST_TLS_*`.

Cobertura de líneas de Vitest por paquete (distinta de la métrica combinada de Sonar):

| Paquete | Líneas |
|---|---:|
| shared | 99,13 % |
| compiler | 91,85 % |
| server | 95,39 % |
| web | 96,04 % |

Se añadieron pruebas de cifrado y rechazo de manipulación, relay de sesión, permisos de invitaciones,
registro/login/privacidad, caché de consultas, proyectos y archivos, colaboración Yjs, reconexión,
compilación y errores de cola, PDF, teclado, foco, temas y ciclos de arranque/apagado. La suite del
servidor usa la infraestructura local de pruebas; las pruebas DOM no acceden a producción ni envían
correos reales. PDF.js, red y daemon se simulan en las pruebas unitarias de sus adaptadores; también
se ejercitan CodeMirror y Yjs reales. Estas simulaciones no equivalen a una nueva prueba visual en
producción ni al login real de Google.

Las pruebas detectaron identificadores de título duplicados en diálogos simultáneos. `Dialog.tsx`
ahora usa `useId`, manteniendo cada `aria-labelledby` asociado a su propio título.

Se verifican tipos, lint y build web. Lint procesa el mismo conjunto de archivos en dos procesos
consecutivos para evitar agotar el heap de Node al analizar todo junto; no se desactiva ninguna regla.
Las 19 compilaciones reales ya aprobadas en la revisión anterior no se repitieron: no se modificó el
compilador, las imágenes ni su sandbox durante esta ampliación de cobertura.

## Repetir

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

Usar un token nuevo y no guardarlo en el repositorio. No pasar `-Dsonar.sources=.`: la configuración
versionada ya delimita las carpetas importantes. El setup de server recrea `latexweb_test` y vacía
`latexweb-test`, por lo que debe apuntar exclusivamente a infraestructura de pruebas.
