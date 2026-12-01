# Cobertura de la aplicación superior al 90 %

Ampliación solicitada: alcanzar al menos 97 % global, conservando el alcance de fuentes y las tres A.
Se añaden escenarios de rechazo y recuperación, pruebas del preview y del combinador LCOV para
instrumentar también las herramientas propias. No se omiten ramas ni se sustituyen contadores.

Objetivo: superar 90 % de cobertura global en SonarQube conservando A en seguridad, fiabilidad y
mantenibilidad. Solo se analizan fuentes propias y configuración de despliegue; dependencias,
bundles, informes y cachés quedan fuera. No se excluyen módulos propios por falta de pruebas.

1. Delimitar fuentes, combinar LCOV con rutas inequívocas por paquete y medir el punto de partida.
2. Añadir pruebas de flujos, fallos y seguridad: sesión, transporte cifrado, formularios, proyectos,
   permisos, colaboración, compilación y visor; simular únicamente límites externos en pruebas DOM.
3. Ejecutar la suite, tipos, lint, build y Sonar; registrar métricas globales y límites de las pruebas.

Las pruebas usan cuentas, respuestas y recursos locales desechables. No interactúan con producción
ni envían correos reales. La cobertura mide ejecución y no sustituye una auditoría de seguridad.
