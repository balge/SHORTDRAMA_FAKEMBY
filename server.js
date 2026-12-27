'use strict';
const { createApp } = require('./src/app');
const port = Number(process.env.PORT || 8096);
const host = process.env.HOST || '0.0.0.0';
const { server, updater } = createApp();
server.listen(port, host, () => {
  console.log('[shortdrama-fakemby] listening on ' + host + ':' + port);
  const interval = Number(process.env.UPDATE_INTERVAL_MIN || 360);
  updater.start(interval);
  updater.checkAndUpdate().catch(() => {});
  // 不预热（2026-12-27 用户定版）：和真 Emby 一样按需取，缓存只做按需填充。
  // 此前定时全量预热+海报预抓+详情预取自己造请求风暴，跟用户抢 CPU/隧道。
});
