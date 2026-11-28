# Integrar cifrado con develop

Objetivo: conservar el canal AES-GCM y cifrado en reposo de cifrado junto a Google, invitaciones,
privacidad, permisos por mensaje y bitácora existentes en develop.

1. Actualizar ramas y resolver conflictos semánticos. Mantener migraciones 0000–0006 publicadas;
   generar delta posterior para sesiones y columnas cifradas. La bitácora también cifra snapshots.
2. Integrar OAuth con entrega de K_tx de un solo uso, ligada a sesión y cookie HttpOnly firmada,
   sin claves en URLs. Mantener públicas las rutas de aviso/proveedores y la navegación OAuth.
   Finalizar bitácora antes de sellar respuestas y descifrar metadatos antes de sus snapshots.
3. Ejecutar tests, tipos, lint y build; probar migración de datos de develop en copia aislada y
   nuevas rutas con canal. Revisión manual de seguridad, documentar configuración obligatoria,
   commit español y push develop. No desplegar ni rotar claves o datos de producción.

Riesgos: cifrado propio académico, no conocimiento cero (el servidor compila y descifra). Claves de
reposo obligatorias para server/compiler y respaldo externo; sesiones existentes se invalidan.
Conservar todo el historial de develop. No tocar configuración global de identidad Git.
