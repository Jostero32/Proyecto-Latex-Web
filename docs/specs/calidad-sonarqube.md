# Corrección de hallazgos de SonarQube

Objetivo: corregir los hallazgos abiertos del proyecto `proyecto-latex-web` y comprobar las
calificaciones de seguridad, fiabilidad y mantenibilidad mediante un análisis nuevo.

Alcance: validaciones con recorrido lineal, accesibilidad, credenciales de infraestructura
configurables, usuarios no privilegiados en imágenes y configuración reproducible del análisis.
No se desactivan reglas, rebajan severidades ni excluyen fuentes para ocultar hallazgos.

1. Corregir causas y añadir pruebas para las validaciones modificadas.
2. Ejecutar pruebas, tipos, lint y build; configurar fuentes, tests y cobertura real.
3. Repetir SonarQube y documentar métricas y limitaciones verificadas.

Riesgos: una contraseña existente de PostgreSQL no se cambia modificando el entorno; el volumen
de trabajo existente del compilador necesita migración de propietario al pasar al UID 10001.
El grupo del socket Docker debe configurarse según el host. No se despliega en producción como
parte de esta revisión. Se conserva cualquier cambio previo del usuario.
