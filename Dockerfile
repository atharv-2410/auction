FROM node:24-slim

WORKDIR /app

COPY package.json server.js ./
COPY src ./src
COPY public ./public

RUN mkdir -p /app/data

ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV DB_PATH=/app/data/auction.db

EXPOSE 3000

CMD ["node", "server.js"]
