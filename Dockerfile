FROM node:24-alpine
# 中文字体：书架封面 PNG 标题渲染用（sharp/librsvg 走 fontconfig）
RUN apk add --no-cache font-wqy-zenhei fontconfig
WORKDIR /app
COPY package.json package-lock.json ./
# sharp（预编译 libvips，含 musl x64/arm64）+ heic-convert（libheif wasm，解红果/抖音 HEIC 海报）
RUN npm ci --omit=dev && npm cache clean --force
COPY server.js ./
COPY src ./src
# 书架封面字体：中文站酷小薇体（OFL 子集）+ 英文 Overt
COPY assets/fonts/ /usr/share/fonts/shortdrama/
RUN fc-cache -f /usr/share/fonts/shortdrama
COPY tools ./tools
ENV NODE_ENV=production PORT=8096 HOST=0.0.0.0 DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8096
CMD ["node", "server.js"]
