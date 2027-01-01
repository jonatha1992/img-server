FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
RUN mkdir -p /data && chown node:node /data
ARG GIT_SHA=
ARG BUILD_DATE=
ENV GIT_SHA=$GIT_SHA BUILD_DATE=$BUILD_DATE
USER node
ENV DATA_DIR=/data PORT=3000
EXPOSE 3000
CMD ["node", "src/server.ts"]
