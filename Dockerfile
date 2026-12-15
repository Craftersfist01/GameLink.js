FROM node:20-alpine AS build
WORKDIR /app

COPY package.json ./
RUN npm install --ignore-scripts
COPY . .
RUN npm run build

FROM node:20-alpine AS runtime
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --ignore-scripts --no-save dotenv@16.4.7 ws@8.18.3 pg@8.13.1 redis@5.0.1 \
    && npm cache clean --force
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/examples/backend ./examples/backend

USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "examples/backend/server.mjs"]
