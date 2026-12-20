const path = require('path');
const { createApp } = require('./shared/main-common');

createApp({
  appDir: __dirname,
  width: 1320,
  height: 860,
  minWidth: 940,
  minHeight: 620,
  bg: '#ffffff',
  mediaKeys: false
});
