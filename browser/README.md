# Apoloprimer — navegador remoto compartido por sala

Un Chromium real corre en este servicio (uno por sala que lo use) y transmite
su pantalla por WebSocket a todos los que estén dentro de esa sala. Solo el
anfitrión de la sala puede navegar, hacer clic o escribir; el resto solo
observa, igual que el control de la reproducción de películas.

## Por qué es un servicio aparte

Cada Chromium consume bastante RAM/CPU, así que vive en su propio servicio de
Railway (no en el sitio estático ni en la API de subidas), con un límite de
salas simultáneas (`MAX_ROOMS`) para no disparar el costo del servidor.

## Despliegue en Railway

1. En tu proyecto de Railway, crea un **nuevo servicio** desde el mismo
   repositorio de GitHub, con **Root Directory** = `browser`.
2. Railway detectará el `Dockerfile` de esta carpeta (usa la imagen oficial de
   Playwright, que ya incluye Chromium).
3. Variables de entorno a configurar en ese servicio:
   - `SUPABASE_URL` — la misma URL de tu proyecto Supabase.
   - `SUPABASE_ANON_KEY` — la misma clave anon/public.
   - `ALLOWED_ORIGINS` — el dominio público de Apoloprimer (por defecto ya
     incluye `https://apoloprimer-production.up.railway.app`; añade el tuyo
     si usas otro dominio, separado por comas).
   - `MAX_ROOMS` (opcional, por defecto `3`) — cuántas salas pueden tener el
     navegador abierto a la vez. Súbelo solo si tu plan de Railway tiene RAM
     de sobra; cada sala activa es un Chromium completo.
   - `IDLE_TIMEOUT_MS` (opcional, por defecto `120000` = 2 min) — cuánto
     espera sin espectadores antes de cerrar el Chromium de una sala.
4. Una vez desplegado, Railway te da una URL pública como
   `https://algo-production.up.railway.app`. Copia esa URL y pégala en
   `index.html`, en la constante `APOLO_BROWSER_WS`, reemplazando
   `PEGA_AQUI_LA_URL_DEL_SERVICIO_BROWSER`.
5. Haz commit y push de `index.html` a `main` para que se despliegue.

## Límites a tener en cuenta

- No es un navegador personal: todos los de la sala ven la misma pantalla
  (como ver una película juntos), y solo el anfitrión la controla.
- Por restricciones de contenedor, Chromium corre con `--no-sandbox`. Es un
  trade-off normal en este tipo de despliegue, pero significa una capa menos
  de aislamiento del propio Chromium; el servicio no corre nada más dentro
  del contenedor y cada sala tiene su navegador separado.
- El servicio bloquea direcciones `http`/`https` hacia redes privadas
  (localhost, 127.*, 10.*, 172.16-31.*, 192.168.*, 169.254.*) como protección
  básica, pero sigue siendo un navegador real: la gente puede visitar
  cualquier sitio público desde tu servidor. Tú eres responsable de ese
  tráfico.
- Sin zoom con pinza ni atajos de teclado avanzados; el control táctil
  soporta toque = clic y arrastre = scroll, y hay un campo para escribir
  texto dentro de la página.
