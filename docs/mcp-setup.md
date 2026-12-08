# MCP de reporte de avance — setup en repos cliente

El backend de este sistema expone un endpoint MCP en `POST /mcp` (montado en `server/src/app.js`, código en `server/src/routes/mcp.js`). Permite que Claude Code, desde cualquier repo de proyecto (ej. E&E Shipping), reporte avance directo al Sistema de Seguimiento sin salir de la sesión.

## 1. Variables de entorno del backend

En el `.env` del servidor (local y en LevelRail, con `levelrail-cli env set`) agrega:

```
MCP_API_KEY="<genera una con: openssl rand -hex 32>"
```

Esta es la key compartida (global, una sola para todos los proyectos) que usará el MCP para autenticarse. Nunca la subas al repo — vive solo en `.env` / variables de entorno de la app en LevelRail.

Ya está configurada en producción (backend en LevelRail, `https://api-proyectos.esbrillante.mx`).

## 2. Agregar el MCP

Con la key exportada en el shell — la sintaxis cambia según tu shell:

```bash
# bash / zsh
export ESBRILLANTE_MCP_KEY="<la misma MCP_API_KEY del backend>"
```

```fish
# fish
set -x ESBRILLANTE_MCP_KEY "<la misma MCP_API_KEY del backend>"
```

Elige el scope (`-s/--scope`) según el caso:

**Opción recomendada — `user`: disponible en todos tus repos de esta máquina, sin repetir el setup por proyecto.**

```bash
# bash / zsh
claude mcp add --transport http esbrillante-seguimiento https://api-proyectos.esbrillante.mx/mcp \
  --header "Authorization: Bearer ${ESBRILLANTE_MCP_KEY}" \
  --scope user
```

```fish
# fish (sin llaves en la variable)
claude mcp add --transport http esbrillante-seguimiento https://api-proyectos.esbrillante.mx/mcp \
  --header "Authorization: Bearer $ESBRILLANTE_MCP_KEY" \
  --scope user
```

No genera ningún archivo en el repo — queda guardado en tu `~/.claude.json` (config global del usuario).

**Alternativa — `project`: solo ese repo, versionado en `.mcp.json`** (útil si otras personas del equipo también deben poder usarlo desde ese repo específico):

```bash
# bash / zsh — en fish, usa $ESBRILLANTE_MCP_KEY sin llaves como arriba
claude mcp add --transport http esbrillante-seguimiento https://api-proyectos.esbrillante.mx/mcp \
  --header "Authorization: Bearer ${ESBRILLANTE_MCP_KEY}" \
  --scope project
```

Esto crea/actualiza `.mcp.json` en la raíz del repo (los servidores van bajo la clave `mcpServers`):

```json
{
  "mcpServers": {
    "esbrillante-seguimiento": {
      "type": "http",
      "url": "https://api-proyectos.esbrillante.mx/mcp",
      "headers": {
        "Authorization": "Bearer ${ESBRILLANTE_MCP_KEY}"
      }
    }
  }
}
```

`${ESBRILLANTE_MCP_KEY}` se resuelve en tiempo de conexión desde la variable de entorno del shell — nunca queda la key en texto plano en el archivo, así que `.mcp.json` sí se puede versionar. Cada quien que clone el repo necesita exportar su propia `ESBRILLANTE_MCP_KEY` localmente para que el servidor conecte.

Verifica la conexión con `claude mcp list` (fuera de una sesión) o `/mcp` (dentro de la sesión de Claude Code) — debe mostrar `esbrillante-seguimiento` conectado con 11 tools.

**Importante:** esta key compartida deja todas las acciones atribuidas a la identidad genérica "Claude Code (MCP)" (equivalente a Admin, sin restricciones de equipo por proyecto). Úsala solo para tu propio Claude Code local o automatizaciones — para que el equipo la use desde Claude Cowork/claude.ai, sigue la sección siguiente en vez de compartir esta key.

## 2.1 Conectar desde Claude Cowork / claude.ai (una identidad por persona)

Si el equipo comparte un workspace de Claude Cowork, el conector MCP se configura una sola vez a nivel de espacio de trabajo — pero **cada persona autoriza su propia conexión** la primera vez que lo usa, con su login individual (mismo correo y contraseña que ya usa para entrar al panel web). Eso es lo que permite que el sistema sepa exactamente quién hizo cada `iniciar_actividad`/`completar_actividad`, en vez de que todo quede a nombre de "Claude Code (MCP)".

1. Un admin agrega el conector en Claude Cowork apuntando a `https://api-proyectos.esbrillante.mx/mcp` (sin la API key — este flujo usa OAuth, no header manual).
2. La primera vez que cada persona intenta usar una tool de `esbrillante-seguimiento`, Claude le va a mostrar una pantalla de "Conectar con el Sistema de Seguimiento" pidiendo **correo y contraseña** — ahí cada quien mete su propia cuenta (la misma con la que entra a `proyectosweb.esbrillante.mx`), no la API key compartida.
3. Desde ese momento, las acciones de esa persona vía MCP quedan atribuidas a su nombre real, y respetan el mismo sistema de permisos por proyecto que el panel web: si `iniciar_actividad`/`completar_actividad`/`mover_a_revision` es sobre una tarea que no le corresponde (no está asignada a ella en `proyecto.equipo`, o es un rol de otra especialidad), el MCP responde con un error explicando por qué en vez de ejecutar la acción.
4. Cuentas inactivas o dadas de baja del sistema pierden acceso al MCP automáticamente (se valida contra la misma tabla de usuarios en cada llamada).

No hace falta pedirle a cada persona una API key distinta ni tocar configuración por usuario — el token OAuth que emite este flujo ya queda ligado a su cuenta real.

## 3. Identificar (o crear) el proyecto

Si el proyecto del repo ya existe en el Sistema de Seguimiento, pide el slug:

```
Usa la tool listar_proyectos del MCP esbrillante-seguimiento y dime el slug de <cliente>.
```

Si no existe todavía, Claude Code puede crearlo directo con `crear_proyecto` — no hace falta pasar por el wizard admin. `anticipoConfirmado` es solo informativo: en `false` el proyecto queda como "pendiente_anticipo" hasta que se confirme el pago desde el panel admin, pero de cualquier forma ya se le puede reportar avance.

Guarda el slug que devuelva — todas las demás tools lo piden como primer argumento.

## 4. Tools disponibles

| Tool | Uso |
|---|---|
| `listar_proyectos` | Ver todos los proyectos (slug, cliente, nombre del proyecto si tiene, paquete, etiquetas, status, tipo, avance o columnas Kanban, pendientes del cliente) con un `salud` compacto (`nivel`, `diasSinActividad`) por proyecto |
| `ver_salud_proyectos(estado?)` | Clasifica los proyectos activos en `atrasado` (tareas de cliente vencidas o del equipo con fecha límite pasada), `estancado` (7+ días sin movimiento) o `avanza`, con los motivos concretos por proyecto (títulos, días, tareas sin fecha, tareas sin responsable). La tool para "¿qué está atrasado y por qué?" y para armar resúmenes de status |
| `crear_proyecto(clienteNombre, ..., anticipoConfirmado)` | Dar de alta un proyecto nuevo sin pasar por el wizard admin |
| `mi_siguiente_actividad(slug?)` | Qué te toca a ti (identidad OAuth o API key personal): `enCurso` (lo que ya marcaste en proceso) y `disponibles` (pendientes, con dependencias resueltas, que te corresponden por rol o asignación), con `queHacer`/`queEntregas` resumidos. Con `slug` filtra a un proyecto y agrega `sinAsignar` (responsable "equipo"). Con la API key compartida `slug` es obligatorio. Es la primera llamada que hace un agente al empezar a trabajar (ver §5) |
| `ver_proyecto(slug)` | Fase actual, % de avance, tareas pendientes propias y del cliente, respuestas recientes, solicitudes y el objeto `salud` completo |
| `registrar_actividad(slug, titulo, descripcion?, fase?, completada?, antesDeTareaId?, despuesDeTareaId?)` | Reportar algo que se hizo (o se está haciendo, con `completada:false`) que no estaba en el checklist original. Visible al cliente si no es `esCliente`. |
| `solicitar_al_cliente(slug, titulo, instrucciones?, modulo?, plazoHoras?, fase?, antesDeTareaId?, despuesDeTareaId?, dependeDeTareaIds?, pedirArchivos?)` | Pedirle algo al cliente — aparece de inmediato en su portal. Con `modulo` la solicitud se vuelve estructurada: `dominio` (al responder queda en la Info clave), `recursos` (subcarpeta de Drive lista para subir) o `vobo` (aceptación formal) |
| `iniciar_actividad(slug, tareaId)` | Marcar una tarea como "en proceso" de verdad — que alguien la está trabajando ahora, no solo que está disponible. Úsala solo cuando realmente empieces algo, no para todo lo que esté disponible en paralelo (ver nota abajo). |
| `completar_actividad(slug, tareaId, respuesta?)` | Marcar como lista una tarea ya existente (del equipo o del cliente). Si estás cerrando una solicitud al cliente porque respondió por otro canal, pasa `respuesta` para dejarlo registrado. |
| `editar_actividad(slug, tareaId, titulo?, descripcion?, instrucciones?, plazoHoras?, fechaLimite?, responsable?, prioridad?, dependeDeTareaIds?, antesDeTareaId?, despuesDeTareaId?)` | Corregir/reposicionar una tarea ya creada (equipo o cliente) sin tener que cancelarla y volver a crearla |
| `cancelar_actividad(slug, tareaId, motivo?)` | Cancelar una actividad o solicitud que ya no aplica — queda omitida, no se borra |
| `actualizar_fase(slug, numero, fechaEstimada?, requierePago?, pagoConfirmado?)` | Ajustar la fecha estimada o el estado de pago de una fase — útil en proyectos con pagos parciales por fase, donde una sola "fecha de entrega" no refleja la realidad |
| `vincular_factura(slug, numero?, destino?, pagadoDesdeInicio?)` | Ligar una factura de Perfex (ej. `EB-002481`) al `anticipo` o a `fase:<n>`. Foco guarda solo estado y % pagado, revisa Perfex cada hora y confirma solo el anticipo (activa el proyecto) o la fase (la desbloquea). `pagadoDesdeInicio=true` marca todo como pagado. Solo admins |
| `importar_alcance(slug, propuesta)` | Traer de Perfex lo que el cliente contrató (número `PROEB-000467`, id o link de la propuesta), **sin precios**. Los addons opcionales quedan `por_confirmar`. Es la base para armar el plan. Solo admins |
| `actualizar_alcance(slug, conceptoId, estado)` | Confirmar o descartar un addon del alcance (`confirmado`, `descartado`, `por_confirmar`). `ver_proyecto` muestra el alcance y los pagos. Solo admins |
| `generar_plan_ia(slug, notas?)` | La IA interna propone el plan de trabajo desde el alcance contratado: fases, tareas con dependencias, cliente o equipo, si la ejecuta un agente (Claude Code, OpenCode), días, supuestos y preguntas. Solo deja un **borrador**, no crea tareas. Solo admins. `notas`: contexto o indicaciones para la IA antes de armar el plan. Si hay sitio actual (contexto técnico, dominio o un dominio en el alcance) lo revisa antes; si no puede entrar, la primera tarea es que un agente local lo revise. La IA trabaja en segundo plano: la herramienta espera hasta 4 minutos y, si no terminó, avisa que sigue generando; el resultado se ve después con `ver_proyecto` (`borradorPlan.estado`: `generando`, `listo` o `error` con su `mensaje`) |
| `afinar_plan_ia(slug, instruccion)` | Pedir un ajuste al borrador como en un chat ("quita…", "agrega…", "cambia…"): la IA regresa el plan completo corregido y una respuesta corta de lo que cambió; si responde algo inválido, el borrador anterior se conserva. No crea tareas. Solo admins. También en segundo plano: espera hasta 4 minutos; si no terminó, `ver_proyecto` muestra `borradorPlan.ajustando` o `ultimoError` |
| `aplicar_plan_ia(slug, excluirRefs?)` | Crear las tareas del borrador, dejando fuera las refs indicadas; agrega las fases que falten, calcula la entrega, las fechas de etapa y la fecha límite de cada tarea del equipo, y borra el borrador. Solo admins |
| `actualizar_status_ia(slug)` | La IA interna lee los mensajes recientes del grupo de WhatsApp, las tareas y las notas de status; deja un resumen como nota de status (autor "Foco (IA)") y propone sugerencias de un clic. Nada se aplica solo. Solo admin. También corre sola cada mañana (8:00, hora de CDMX) en los proyectos activos con mensajes nuevos |
| `ver_sugerencias(slug)` | Sugerencias del coordinador IA: `pendientes` y últimas `resueltas`, con `tipo` (`confirmar_completada`, `crear_tarea_cliente`, `crear_tarea_equipo`, `mensaje_grupo`), título, detalle, motivo, borrador del mensaje y la tarea relacionada. Solo admin |
| `aplicar_sugerencia(slug, id, accion?, titulo?, detalle?, texto?)` | Aplica una sugerencia pendiente. `confirmar_completada` pide `accion`: `preguntar` (notifica al responsable; la tarea sigue abierta) o `completar` (la cierra como desde el tablero). Las de crear tarea aceptan `titulo`/`detalle` editados; `mensaje_grupo` acepta `texto` editado y lo envía al grupo por WhatsApp (si falla, sigue pendiente). Solo admin |
| `descartar_sugerencia(slug, id)` | Descarta una sugerencia pendiente sin hacer nada más. Solo admin |
| `reprogramar_fechas(slug, aplicar?)` | Cuando hay atrasos o desfase: recalcula entrega, fechas de etapas y fechas límite de las tareas del equipo con el avance real (completadas en su fecha real, pendientes desde hoy o desde su dependencia, en días hábiles). Sin `aplicar` solo muestra la vista previa; con `aplicar: true` guarda y lo registra en el Historial. No pisa fechas puestas a mano. No aplica a proyectos continuos. Solo admins |
| `nota_interna(slug, mensaje)` | Nota libre solo para el panel admin, nunca visible al cliente |
| `nota_status(slug, texto)` | Nota en el hilo de "Status" del proyecto (tab Status, visible al equipo) — la bitácora de qué ha pasado y por qué sigue atorado |
| `listar_plantillas` | Checklists base por paquete (fases, tareas, dependencias) — consultar antes de crear un proyecto de un paquete conocido |
| `cambiar_tipo_proyecto(slug, tipo)` | Convertir un proyecto entre `finito` (fases) y `continuo` (tablero Kanban) |
| `editar_proyecto(slug, nombre?, descripcion?, fechaEstimadaEntrega?, infoClave?)` | Renombrar el proyecto (ej. "Sitio Web"; se muestra como "Cliente · Nombre"), actualizar la descripción, la fecha estimada o la info clave (dominio, grupoWhatsapp, extras) |
| `mover_a_revision(slug, tareaId)` | (Solo continuos) mover una tarjeta del Kanban a la columna Revisión |
| `monitor_whatsapp(slug?, soloEsperandoEquipo?)` | Estado de la sesión de WhatsApp (OpenWA) y última actividad por grupo: quién habló al último (cliente/equipo) y cuántas horas lleva esperando respuesta |
| `listar_grupos_disponibles_whatsapp(buscar?)` | Solo admin. Grupos de la sesión de WhatsApp en OpenWA (id, nombre, participantes) y el proyecto de Foco que ya rastrea cada uno |
| `crear_grupo_whatsapp(slug, nombre?, participantes?, confirmar?)` | Solo admin. Crea el grupo del proyecto en WhatsApp (por defecto "Cliente · Proyecto" con el contacto, participantes del cliente y Melisa y Mario) y lo vincula. Sin `confirmar: true` solo regresa la vista previa |
| `crear_solicitud_interna(slug, titulo, ...)` | Registrar un ticket llegado por fuera del portal (WhatsApp, teléfono, detectado por el equipo) en la cola de un proyecto continuo |
| `comentar_actividad(slug, tareaId, mensaje, mencionar?)` | Comentario interno sobre una tarea (nunca visible al cliente); con `mencionar` notifica por correo |
| `listar_prototipos(proyectoSlug?)` | Prototipos publicados en prototipos.esbrillante.mx y sus comentarios pendientes |
| `ver_comentarios_prototipo(prototipoSlug, estado?)` | Comentarios/anotaciones del widget de revisión de un prototipo |
| `resolver_comentario_prototipo(prototipoSlug, anotacionId)` | Marcar como implementado un comentario de prototipo |
| `listar_tickets(estado?, prioridad?, texto?)` | Tickets de la mesa de mantenimiento web (folio, cliente, sitio, estado, antigüedad) |
| `crear_ticket(titulo, cliente, ...)` | Registrar un ticket de mantenimiento; resuelve cliente y sitio automáticamente |
| `actualizar_ticket(ticket, ...)` | Actualizar estado, prioridad, diagnóstico, causa raíz o resolución de un ticket |

**El orden del checklist es explícito, no por fecha de creación:** cada tarea tiene un campo `orden` interno. Si registras una actividad sin indicar posición, se agrega al final de su fase — lo cual puede quedar fuera de secuencia lógica (ej. "verificar acceso" apareciendo después de "revisión" solo porque se reportó después). `ver_proyecto` ya devuelve las tareas pendientes en su orden real, así que puedes referenciar sus IDs: usa `antesDeTareaId`/`despuesDeTareaId` en `registrar_actividad`/`solicitar_al_cliente` para insertar la nueva actividad justo donde corresponde, en vez de siempre al final.

**"En proceso" es un estado real, no una inferencia:** antes, el portal del cliente y las vistas de equipo mostraban como "en proceso" cualquier tarea desbloqueada, aunque nadie la estuviera trabajando todavía — daba la impresión de que todo avanzaba en paralelo. Ahora `en_proceso` solo se activa cuando alguien (persona o Claude Code vía `iniciar_actividad`) declara explícitamente que está trabajando en esa tarea. Si varios miembros del equipo (o varias sesiones de Claude Code) sí están trabajando cosas distintas en paralelo, cada quien marca la suya — el sistema no fuerza secuencialidad, solo pide que "en proceso" refleje trabajo real para que el cliente confíe en lo que ve.

**Proyectos con pagos parciales por fase:** si en `crear_proyecto` cada fase incluye `fechaEstimada`/`requierePago`/`pagoConfirmado`, el portal del cliente reemplaza la fecha única de entrega por un timeline con la fecha estimada de cada fase y un badge "Esperando confirmación de pago" en la que esté bloqueada. Usa `actualizar_fase` para ir ajustando esto conforme avanza el proyecto (ej. marcar `pagoConfirmado:true` cuando llegue el pago de la Fase 2).

**El cliente ya puede responder directo desde su portal:** las tarjetas de "Necesitamos tu respuesta" ahora tienen un campo de texto y la opción de adjuntar un archivo — el cliente ya no depende de WhatsApp/correo para contestar. `ver_proyecto` incluye `respuestasClienteRecientes` (texto y, si adjuntó archivo, el link de Drive para descargarlo — el archivo en sí nunca pasa por el MCP, solo el link, para no gastar tokens ni tiempo en transferir binarios). Si el cliente sí respondió por otro canal en vez de por el portal, sigue funcionando `completar_actividad(..., respuesta)` como antes.

**Limitación conocida (aún no soportada):** no hay forma de adjuntar archivos a `solicitar_al_cliente` — si necesitas que el cliente suba o revise un archivo, pega un link (Drive, etc.) directo en `instrucciones`.

## 5. Para que el reporte sea automático, no manual

El MCP no reporta nada por sí solo — necesita que el agente (Claude Code, OpenCode, etc.) lo invoque. Las reglas del juego viven en la skill `foco-reporte` (`skills/foco-reporte/SKILL.md` de este repo; la sección "Instalación" de ese archivo y la página MCP del panel traen el comando de instalación para macOS/Linux, Windows y claude.ai). Además, agrega algo así al `CLAUDE.md` (o `AGENTS.md`) de cada repo cliente:

```markdown
# Reporte de avance

Este proyecto se reporta en Foco (Sistema de Seguimiento de EsBrillante) vía el
MCP `esbrillante-seguimiento`. El slug de este proyecto es: `<slug-del-proyecto>`.
Sigue la skill `foco-reporte`:

- Al empezar la sesión: `mi_siguiente_actividad(slug)` para ver qué está en curso
  y qué sigue.
- Antes de trabajar una tarea del plan: `iniciar_actividad`.
- En cada avance relevante y al cerrar la sesión: `comentar_actividad` con 1-3
  líneas (qué se hizo, qué sigue, bloqueos).
- Al terminarla y verificarla: `completar_actividad` (en proyectos continuos,
  `mover_a_revision` si alguien debe revisarla).
- Trabajo que no estaba en el plan: `registrar_actividad`.
- Si algo requiere una decisión, dato o recurso del cliente: `solicitar_al_cliente`
  en vez de solo preguntarme a mí.
```

Ajusta el criterio de "unidad de trabajo significativa" al ritmo real del proyecto — no cada commit, sino cada avance que le importaría ver al cliente.
