FROM node:24-alpine
WORKDIR /app
COPY package.json server.js ./
COPY src ./src
COPY tools ./tools
ENV NODE_ENV=production PORT=8096 HOST=0.0.0.0 DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8096
CMD ["node", "server.js"]
