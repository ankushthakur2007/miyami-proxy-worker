FROM node:22-alpine
ENV NODE_ENV=production
RUN apk add --no-cache curl
WORKDIR /app
COPY package.json server.mjs ./
COPY src ./src
EXPOSE 3000
USER node
CMD ["node", "server.mjs"]
