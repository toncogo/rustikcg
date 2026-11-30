FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=node:node . .

RUN mkdir -p /data/avatars && chown node:node /data/avatars && chmod 700 /data/avatars

USER node

EXPOSE 8000
CMD ["npm", "start"]
