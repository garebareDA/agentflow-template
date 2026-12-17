FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
# install scripts は動かさない（28）
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY taskdb ./taskdb
COPY watcher ./watcher
COPY test ./test
RUN npm run build
USER node
CMD ["node", "dist/watcher/src/index.js"]
