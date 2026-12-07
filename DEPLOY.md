# DEPLOY.md — Foco

Producción vive en el servidor **LevelRail** (`levelrail.esbrillante.mx`). Coolify queda solo como copia de respaldo y ya no se usa para desplegar.

Frontend y backend son dos apps separadas en LevelRail, conectadas al repo `jesusjvc/sistema-proyectos-esbrillante`, rama `main`.

| App | Build | Puerto | Dominios |
|---|---|---|---|
| `foco-backend` | railpack sobre `server/` (arranca con `npm start`) | 3001 | `api-proyectos.esbrillante.mx`, `prototipos.esbrillante.mx` |
| `foco-frontend` | `Dockerfile.frontend` (contexto: raíz del repo) + `nginx-levelrail-frontend.conf` | 8080 | `foco.esbrillante.mx`, `proyectosweb.esbrillante.mx` |

`server/Dockerfile` existe pero la app del backend no lo usa (build railpack).

## Desplegar

**Cada push a `main` despliega solo** (`trigger_mode: push`, webhook de GitHub). Mergear un PR a `main` es publicar a producción. Las dos apps se despliegan con estrategia blue-green.

```bash
levelrail-cli apps git-source deploy <app>   # desplegar main a mano
levelrail-cli apps deploys list <app>        # historial
levelrail-cli status <app>
levelrail-cli logs <app>
levelrail-cli rollback <app>                 # si el deploy sale mal
```

## Migraciones de Prisma

Se aplican solas: el backend arranca con `prisma migrate deploy && node src/app.js` (`server/package.json`). Una migración nueva en `server/prisma/migrations/` corre en el siguiente deploy del backend. Respaldar la base antes de desplegar una migración destructiva: `levelrail-cli backup <db>` (`levelrail-cli databases list` muestra las bases).

## Variables de entorno

- El `.env` del repo no se sube solo: `levelrail-cli env set|push <app> ...`, luego `levelrail-cli apps restart <app>` para que el proceso las tome (`apps apply` puede reiniciar sin las env nuevas).
- `DATABASE_URL` la inyecta LevelRail al ligar la base (`databases link`); no aparece en `env get`. Los valores sensibles van como secret (`secret_env`), no como env plana: credencial nueva → `levelrail-cli apps secrets set <app> KEY valor --apply`; una que ya está como env plana → `levelrail-cli apps env convert-to-secret <app> KEY` (la mueve del lado del servidor sin revelar el valor) y luego `levelrail-cli apps restart <app>`. No usar `secrets set` sobre una env plana existente: deja las dos copias.
- `CLIENT_URL` lleva los dos dominios del panel separados por coma (CORS).
- El frontend recibe `VITE_API_URL` y `VITE_GOOGLE_CLIENT_ID` como build args (ver `Dockerfile.frontend`).

## WhatsApp vía OpenWA en línea

Cuando el OpenWA en línea esté listo, en la app del backend:

1. `OPENWA_URL` (ej. `https://openwa.ejemplo.mx`, sin `/api`) como env plana; `OPENWA_API_KEY` y `OPENWA_WEBHOOK_SECRET` (aleatorio, mín. 16 caracteres: `openssl rand -hex 24`) como secrets; `OPENWA_SESION` solo si OpenWA tiene más de una sesión. Si OpenWA está detrás de autenticación básica del proxy (Caddy de LevelRail): `OPENWA_BASIC_USER` (env plana) y `OPENWA_BASIC_PASS` (secret). Reiniciar la app.
2. Registrar el webhook una vez, como admin con sesión en el panel: `POST https://api-proyectos.esbrillante.mx/api/whatsapp/webhook/registrar` (sin body; usa `/api/integraciones/whatsapp/webhook` y el secreto). Si ya existe uno con la misma URL, lo actualiza.
3. `POST /api/whatsapp/sincronizar` (admin) revisa la sesión y trae lo pendiente sin esperar a los timers; `GET /api/whatsapp/monitor` muestra el estado.
4. Comprobar que llegan mensajes nuevos (pantalla del monitor o `monitor_whatsapp` en el MCP) y apagar el puente local (`whatsapp-bridge/`). Mientras convivan, los mensajes repetidos se descartan.

Si la sesión se cae, llega un aviso por Google Chat y la campana de los admins con los pasos para reconectar (QR en el dashboard de OpenWA o código de emparejamiento).

## Fuera de LevelRail

- `whatsapp-bridge/` y `correo-bridge/` corren en la máquina del equipo (systemd de usuario), no en el servidor. Apuntan a la API por `FOCO_URL`. `whatsapp-bridge/` se retira una vez que OpenWA en línea esté funcionando (ver arriba).

## Verificar

- `curl -s -o /dev/null -w '%{http_code}' https://api-proyectos.esbrillante.mx/api/health` responde 200.
- El panel carga, el login funciona y el portal de un cliente abre.
