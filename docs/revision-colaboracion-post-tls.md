# Verificación funcional en producción después de activar TLS

30 de noviembre de 2026. Destino: https://pliego.duckdns.org/. Código funcional c0fdeab;
se verifica antes de integrar cifrado en develop. No se modifica lógica de aplicación en este paso.

31 comprobaciones aprobadas con tres cuentas y un proyecto desechables. Se usaron peticiones
HTTPS selladas y clientes WSS reales del protocolo Yjs/Hocuspocus, con K_tx distinta por sesión.
No fueron sesiones manejadas mediante la UI de un navegador.

- Registro y aceptación de privacidad para dueño, editor y lector.
- Crear proyecto, añadir archivo .tex por formulario sellado, renombrarlo y guardar main.tex.
- Dos editores y un lector abren el mismo documento; cambios simultáneos llegan a los tres.
- REST refleja los cambios; las tramas de red no contienen los marcadores de texto de la prueba.
- El lector no persiste cambios por WebSocket ni por HTTP (403).
- Reconectar recupera el documento. Cambiar editor a lector cierra su conexión y al volver no escribe.
- Tras cerrar las conexiones, la consulta directa de documents descifra el estado Yjs guardado en
  PostgreSQL y confirma ambos marcadores de editores, sin los marcadores de las ediciones denegadas.
- La compilación se encola, el worker real produce PDF y la descarga devuelve un archivo %PDF- válido.
- La bitácora contiene las mutaciones. Borrar el documento lo retira del árbol. La exportación responde.
- Borrar proyecto, cerrar sesiones y retirar únicamente las tres cuentas creadas para esta prueba.
- Retirar únicamente el job y el prefijo MinIO de la compilación temporal, identificados por UUID del
  archivo dentro del manifiesto y el contenido de prueba. No se eliminan trabajos de otros usuarios.

La primera limpieza del job usó una comprobación de projectId que no existe en el contrato de
CompileJobData. Fue un error del script de auditoría; las 30 comprobaciones anteriores ya habían
pasado. Se completó la limpieza mediante el manifiesto y el UUID del archivo antes del merge.
Los eventos de bitácora se conservan según el diseño, con snapshots cifrados.

Alcance: colaboración real por protocolo, persistencia, archivos, permisos y PDF compilado/descargado.
No se probó el login real de Google ni la entrega de emails: las membresías de esta prueba utilizaron
enlaces libres desechables. Tampoco se hizo una revisión visual completa del editor o visor PDF.
DES/OTP siguen siendo demostraciones, pendientes del requisito académico para su uso en datos reales.
El resultado no acredita ausencia de otras vulnerabilidades. Las 401 pruebas aisladas y el estado
TLS 1.3 ya estaban documentados en revision-tls-postgres.md; no se repitieron en este paso sin cambios
de código. El merge lleva a develop exactamente el código funcional comprobado.
