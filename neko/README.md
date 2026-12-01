# Apoloprimer · navegador de salas con neko (Brave por video en vivo)

Reemplaza al navegador por imágenes JPEG (`browser/`). Cada sala recibe su
propio Brave dentro de un contenedor de [neko](https://github.com/m1k1o/neko),
y la pantalla llega al teléfono como video en vivo (WebRTC, H.264 + sonido),
igual que una videollamada: fluido, con audio y decodificado por hardware.

## Por qué en un servidor aparte (VPS) y no en Railway

WebRTC necesita puertos UDP abiertos y Railway solo acepta conexiones TCP
desde fuera. Un VPS con Ubuntu sí los tiene.

## Instalación (una sola vez)

1. Crea un servidor con **Ubuntu 24.04**, mínimo **2 vCPU y 4 GB de RAM**,
   en una región cercana (por ejemplo Nueva York).
2. En el campo **User data / Cloud-init / Script de inicio**, pega:

   ```bash
   #!/bin/bash
   curl -fsSL https://raw.githubusercontent.com/davidpupa800-prog/apoloprimer/main/neko/setup.sh | bash
   ```

3. Espera ~5 minutos. El servidor queda en
   `https://<IP-con-guiones>.sslip.io` (por ejemplo `https://203-0-113-7.sslip.io`).
   Comprueba `https://<IP-con-guiones>.sslip.io/health`.
4. Pon esa dirección en `index.html`, en la constante `APOLO_NEKO_URL`.

Si el servidor ya existe: entra por la consola web del proveedor y ejecuta el
mismo comando `curl … | bash` como root.

## Qué instala

- **Caddy**: HTTPS automático con Let's Encrypt.
- **Orquestador** (`orchestrator/server.js`): comprueba la sesión de Supabase y
  quién es el dueño de la sala, crea/cierra un contenedor de neko por sala,
  hace de proxy hacia él y recibe la barra de búsqueda de Apoloprimer.
- **neko + Brave**: pantalla vertical 800×1600 a escala 2× (texto legible en el
  teléfono), H.264, controles bloqueados para invitados (solo el anfitrión
  controla), Brave Search como inicio.
- **Actualización automática**: cada 5 minutos trae los cambios de `main` de
  GitHub y reconstruye si hay algo nuevo (`update.sh`).
- **Cortafuegos** (`firewall.sh`): el Brave de las salas no puede llegar a la
  red interna del servidor ni a los metadatos de la nube.

## Puertos

- 80 y 443 TCP (web).
- 52000–52049 UDP y TCP (video WebRTC; uno por sala).

Si tu proveedor tiene un cortafuegos propio (en su panel), abre esos puertos.

## Capacidad

Una sala por cada 2 vCPU (`MAX_ROOMS`, se calcula solo). Cada sala usa ~1–2 GB
de RAM mientras está abierta y se cierra tras 3 minutos sin nadie.
