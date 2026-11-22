# syntax=docker/dockerfile:1
ARG NODE_VERSION=24.18.0
FROM node:${NODE_VERSION}-trixie-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM deps AS development
COPY --chown=node:node . .
RUN mkdir -p node_modules/.vite node_modules/.vite-temp \
 && chown -R node:node node_modules/.vite node_modules/.vite-temp
USER node
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0"]

FROM deps AS build
# Supplied by deploy/compose.prod.yaml from API_BASE_URL; Vite gives process.env precedence over env files.
ARG VITE_API_BASE_URL
ENV VITE_API_BASE_URL=${VITE_API_BASE_URL}
COPY . .
RUN npm run build

FROM nginxinc/nginx-unprivileged:1.28-alpine AS runtime
ENV NGINX_PORT=8080
COPY nginx.conf /etc/nginx/nginx.conf
COPY nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/dist /usr/share/nginx/html
USER 101:101
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${NGINX_PORT}/health" || exit 1
