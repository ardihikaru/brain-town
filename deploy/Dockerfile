# Brain Town — static image. Same nginx release (1.30.7) as the author's public edge.
# The slim variant has every module site.conf needs and keeps the image small to send over SSH.

# Compress once at build time instead of on every request (nginx: gzip_static).
FROM nginx:1.30.7-alpine3.24-slim AS pages
WORKDIR /out
COPY web/town/index.html ./index.html
COPY web/backoffice/ ./backoffice/
# Brand assets; the two files browsers ask for by convention also sit at the root.
COPY web/brand/ ./brand/
COPY web/brand/favicon.ico web/brand/apple-touch-icon.png ./
RUN find . -type f \( -name '*.html' -o -name '*.svg' \) -exec gzip -9 -k {} +

FROM nginx:1.30.7-alpine3.24-slim
COPY deploy/nginx/site.conf /etc/nginx/conf.d/default.conf
COPY --from=pages /out/ /usr/share/nginx/html/

EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD wget -q -O- http://127.0.0.1/healthz || exit 1
# Open SSE streams would hold a graceful stop until Docker kills the container (10 s); cut them after 1 s.
CMD ["nginx", "-g", "daemon off; worker_shutdown_timeout 1s;"]
