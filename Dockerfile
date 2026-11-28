FROM nginxinc/nginx-unprivileged:alpine
COPY index.html /usr/share/nginx/html/index.html
COPY catalogo /usr/share/nginx/html/catalogo
EXPOSE 8080
COPY apoloprimer-intro.mp4 /usr/share/nginx/html/apoloprimer-intro.mp4
COPY apoloprimer-con-foto-animada-largo.mp4 /usr/share/nginx/html/apoloprimer-con-foto-animada-largo.mp4
COPY public/serie.html /usr/share/nginx/html/serie.html
COPY data /usr/share/nginx/html/data
