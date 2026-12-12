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

# Node direkt statt `npm start`: npm waere beim Start nur ein weiterer
# Prozess und druckt beim jedesmaligen Aufruf den Update-Notifier in die
# Logs ("New major version of npm available! ..."). Ohne npm im
# Container-Laufzeitpfad gibt es diese Meldungen nicht.
CMD ["node", "server.js"]
