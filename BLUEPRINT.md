# BLUEPRINT: img-server

## Estado actual
Servicio de imágenes (upload, entrega con transformaciones, borrado, listado) con tests verdes. Repo `jonatha1992/img-server`, ramas dev/test/main. Despliegue: ver sección Despliegue.

## Decisiones
- Fastify + sharp, TypeScript ejecutado con type-stripping de Node 22 (sin build). `tsc --noEmit` solo chequea tipos.
- Una API key por proyecto vía env `API_KEY_<PROYECTO>`; proyectos no se crean por API.
- Original sin modificar en disco; variantes cacheadas por `public_id` (carpeta sha1) para poder borrarlas con el original.
- Transformaciones al estilo Cloudinary acotadas a w/h/c/q/f; lo desconocido da 400.

## Archivos clave
- `src/app.ts` rutas, auth, CORS · `src/transforms.ts` parseo y render · `src/storage.ts` disco · `src/config.ts` env · `src/dashboard.ts` consola web visual · `src/sso.ts` cliente SSO · `src/admin-auth.ts` sesiones y proxy del panel
- `deploy/docker-compose.yml` (Traefik labels, puerto 127.0.0.1:3940, volumen `img_data`)
- `test/api.test.ts` · `test/dashboard.test.ts`

## Despliegue
- Registrado en `home-server/deployer/apps.json` como `img-server` (main.deploy=true, health http://127.0.0.1:3940/health).
- Secrets: `D:/Repositorio/home-server/deployer/envs/.env.img-server` en el server (no en git).
- DNS pendiente/estado: ver notas del último cambio.

## Cambios recientes
- Cabeceras de seguridad en todas las respuestas (`src/security-headers.ts`): CSP cerrada por defecto, nonce por respuesta en el panel, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy` y HSTS. Sin `Cross-Origin-Resource-Policy` para que otros sitios sigan embebiendo imágenes. Un origen externo nuevo en el panel hay que sumarlo a `dashboardCsp`.
- El borrado de imágenes del panel se confirma con un `<dialog>` nativo (`src/delete-dialog.ts`), sin `confirm()`.
- Aviso de versión nueva: `GET /version.json` (`Cache-Control: no-store`; version, sha, fecha, commit, builtAt) desde `src/version.ts`. El panel lo consulta al abrir y al recuperar el foco (mínimo 60 s, `src/version-watch.ts`) y muestra «Actualizar» si cambió el sha; pie con `vX · sha`. `GIT_SHA` y `BUILD_DATE` son build args (compose los toma del entorno del desplegador); sin sha es `dev` y no hay aviso. El botón del listado pasó a «Refrescar listado».
- Login del panel /admin vía Control Apps (`POST /sso/password`, introspect antes de cada operación protegida, sesión 12 h en cookie HttpOnly). Respaldo con claves locales solo si el SSO no responde o su config está incompleta. El panel usa `/admin/s/*` (proxy con sesión); la API con token no cambió. Env: SSO_ISSUER, SSO_CLIENT_ID, SSO_CLIENT_SECRET SSO_REDIRECT_URI (URL completa de `/admin/sso/callback`, la misma registrada en el proveedor). Ingreso directo desde el panel central: `GET /admin/sso/inicio` (state aleatorio en cookie HttpOnly SameSite=Lax de 10 min, redirige al proveedor) y `GET /admin/sso/callback` (valida state, canjea el code con `POST /sso/token` y crea la misma sesión que el login); error visible genérico «No se pudo iniciar sesión.»; sin SSO_REDIRECT_URI el inicio vuelve a `/admin`. Producción: https://img.tecnofusion.dev/admin/sso/inicio y /admin/sso/callback. SSO_TOKEN_URL sin uso.
- Dashboard web interactivo (/admin y /dashboard) con autenticación por AdminKey / API Key, métricas globales de almacenamiento y caché, galería con miniaturas por proyecto, probador de transformaciones presets/custom con copia de URL al portapapeles, subida drag & drop y borrado de imágenes.
- Versión inicial.
