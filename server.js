'use strict';
const { createApp } = require('./src/app');
const port = Number(process.env.PORT || 8096);
const host = process.env.HOST || '0.0.0.0';
const { server, updater, warmHomepage } = createApp();
server.listen(port, host, () => {
  console.log('[shortdrama-fakemby] listening on ' + host + ':' + port);
  const interval = Number(process.env.UPDATE_INTERVAL_MIN || 360);
  updater.start(interval);
  updater.checkAndUpdate().catch(() => {}).finally(() => warmHomepage().catch(() => {}));
});
