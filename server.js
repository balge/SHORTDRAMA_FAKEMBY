'use strict';
const { createApp } = require('./src/app');
const port = Number(process.env.PORT || 8096);
const host = process.env.HOST || '0.0.0.0';
const { server, updater, warmHomepage } = createApp();
server.listen(port, host, () => {
  console.log('[shortdrama-fakemby] listening on ' + host + ':' + port);
  const interval = Number(process.env.UPDATE_INTERVAL_MIN || 360);
  updater.start(interval);
  updater.checkAndUpdate().catch(() => {}).finally(() => warmHomepage('startup').catch(() => {}));
  // 定时全量预热保新鲜：列表 TTL 30 分钟，每 10 分钟后台刷一轮，
  // 用户打开永远是热缓存，冷平台调用只发生在后台。
  const warmMin = Number(process.env.WARM_INTERVAL_MIN || 10);
  if (warmMin > 0) {
    const t = setInterval(() => warmHomepage('timer').catch(() => {}), warmMin * 60000);
    t.unref();
  }
});
