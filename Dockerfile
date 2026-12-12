FROM node:22-alpine

WORKDIR /app

COPY package.json .
COPY server.js .
COPY store.js .
COPY sync.js .
COPY api.js .
COPY unban.js .

ENV PORT=8000
ENV API_PORT=8001

EXPOSE 8000 8001

CMD ["npm", "start"]
