# Foco 2.0 — Etapa E2 (seguimiento automatizado con WhatsApp)
Objetivo: Foco conectado directo a OpenWA en línea (sin depender de la máquina del usuario), monitor de grupos con última actividad, alerta si la sesión se cae y seguimiento automático. Rama por tarea desde `main`; cada push a `main` despliega en LevelRail. Sin suite de tests: scripts de escenario + build.

## Specs
- **S1** Monitor y automatización: "Creo que nos falta el monitor de los Grupos de whatsapp que lleva registro de la ultima actividad, y poder llevar automatización para el Seguimiento".
- **S2** OpenWA en línea con alerta: "Estoy pensando poner OpenWA en linea asi ya no depende de mi maquina y por medio de su API tener esa conexion, si se llaga desconectar que salga una alerta para evitar interrupciones". El usuario instala OpenWA en línea y pasa la URL/llave: "Yo instalado de este lado openwa y te paso la API ya que este disponible, por lo mientras continua con lo demas."

## Tasks
| ID | Specs | Ruta | Estado | Commit |
|---|---|---|---|---|
| T1 | S2 (OpenWA en línea) | usuario | en curso (lo instala el usuario) | — |
| T2 | S2 (Foco ↔ OpenWA: webhook + reconciliación, sin bridge) | delegado (paralelo con T4-UI) | hecho | (este commit) |
| T3 | S2 (alerta de desconexión) | delegado (con T2) | hecho | (este commit) |
| T4 | S1 (monitor de grupos: última actividad persistente, cliente/equipo, pantalla Grupos) | servidor con T2, UI delegada en paralelo | hecho | (este commit) |
| T5 | S1 (seguimiento: resumen diario IA, alertas internas, recordatorios por grupo con aprobación) | pendiente | pendiente | — |

## Log
- **L1** (2026-12-07) Estado previo: bridge local (`whatsapp-bridge/`) sube mensajes cada hora L-V 10–18; `MensajeWhatsApp` guarda 7 días; `listar_grupos_whatsapp` da último mensaje + ok/revisar; no se distingue cliente/equipo; Foco no envía; resumen diario externo (ZCode). OpenWA local: `ghcr.io/rmyndharis/openwa:0.31.0` (Baileys), sesión en `/app/data`, API con `X-API-Key`; tiene webhooks, estado de sesión, `send-text`, `pairing-code` (reconectar sin QR).
- **L2** Decisión de diseño (pendiente confirmar con el usuario el modo de envío): T5 arranca con mensajes al cliente **aprobados por una persona** (recomendado); configurable después.
- **L3** Contrato entre servidor y UI del monitor: `GET /api/whatsapp/monitor` (admin) → `{ sesion: { configurada, estado, desde, ultimaRevision, mensaje }, grupos: [{ proyectoSlug, proyectoNombre, grupo, ultimoMensajeEn, ultimoAutor, ultimoLado: 'cliente'|'equipo'|'desconocido', ultimoClienteEn, ultimoEquipoEn, esperando: 'equipo'|'cliente'|null, horasEsperando, sincronizacion: 'ok'|'revisar'|'sin_dato' }] }`.
- **L4** T2–T4: `server/src/lib/openwa.js` (cliente por `OPENWA_URL`/`OPENWA_API_KEY`/`OPENWA_SESION`), `whatsappIngesta.js` (una sola ingesta para bridge, webhook y reconciliación; dedupe por id de WhatsApp o segundo+texto), webhook `POST /api/integraciones/whatsapp/webhook` con firma HMAC `X-OpenWA-Signature` (`OPENWA_WEBHOOK_SECRET`; raw body vía `verify` en express.json), reconciliación cada 15 min, monitor de sesión cada 5 min (2 fallos seguidos = caída; alerta Google Chat + campanita + nota; repite cada 6 h; aviso al reconectar; estado en tabla nueva `config_sistema`), última actividad por grupo en `infoClave.grupos[]`, clasificación cliente/equipo, `GET /api/whatsapp/monitor` (L3; `estado` 'conectado'/'desconectado'), rutas `POST /api/whatsapp/sincronizar` y `/webhook/registrar`, MCP `monitor_whatsapp`. Migración aditiva `20261207120000_whatsapp_openwa` (`mensajes_whatsapp.idExterno` + único, tabla `config_sistema`). UI `/admin/grupos`. Parent: `PUT /info-clave` conserva la actividad del grupo; botones "Sincronizar ahora" y "Registrar webhook" en Grupos. Evidencia: escenario-e2 34/34, puente-e2 OK, `vite build`. Risk: item 1 (migración) e item 2 (endpoint público con firma).
