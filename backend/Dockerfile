FROM node:22-alpine

RUN apk add --no-cache poppler-utils font-dejavu

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=node:node . .

RUN mkdir -p /data/avatars /data/reservations && chown node:node /data/avatars /data/reservations && chmod 700 /data/avatars /data/reservations

VOLUME ["/data/reservations"]

USER node

EXPOSE 8000
CMD ["npm", "start"]
