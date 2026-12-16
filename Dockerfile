FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src src
COPY public public
COPY sim sim
RUN mkdir -p /data
ENV PORT=8080 DB_PATH=/data/tomato.db
EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
