const { app, BrowserWindow, ipcMain, Menu, Tray, nativeImage, globalShortcut, Notification, dialog, clipboard, net, session } = require('electron');
const fs = require('fs');
const path = require('path');

let win = null;
let tray = null;

// 托盘图标：32x32 绿色圆点（内嵌 base64，勿改）
const TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAA50lEQVR4nO1XwQ2DMAzMnzVYgBn88AoskD2yRz5+ZpCuwwQ8WkU6JBQ1CQWCqYQlfyDkLj7HNsY89k9Gwj0JjyTsSNiTcIB7PIvv+hbAAwBeJDyT8DvjM9bEtcNZ4Bab5kBzHr+xR4A7nGTaAb74hD26PQRcJdxbPe7hfgW3B0/+LRLb5EDC7dF8S07UExOhPxt88bIUuOctTr+OQr5OoJCckXilhBy1wl+XASW1NQFfIhAuIBBuTUBdAvUkVL+GuoXoAhnqXVG9GRntdpxIoTOQmDuMZCsiOkNpQkJvLE+I6PyYPNbSPvy1iJ1JOJZdAAAAAElFTkSuQmCC';

function createWindow() {
  win = new BrowserWindow({
    width: 300,
    height: 460,
    minWidth: 220,
    minHeight: 200,
    frame: false,
    transparent: true,
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setMenuBarVisibility(false);
  win.loadFile('index.html');

  // 右键菜单（窗口级：分组复制/刷新/导入导出/开发者工具/退出）
  win.webContents.on('context-menu', (_event, params) => {
    const x = Number.isFinite(params.x) ? params.x : 0;
    const y = Number.isFinite(params.y) ? params.y : 0;
    const groupAtPoint = `(() => {
      const node = document.elementFromPoint(${x}, ${y});
      const row = node && node.closest('.group-header');
      if (row) return row.dataset.name || null;
      const stock = node && node.closest('.stock-row');
      return stock ? (stock.dataset.group || null) : null;
    })()`;
    win.webContents.executeJavaScript(groupAtPoint, true).catch(() => null).then((groupName) => {
      const copyItems = groupName
        ? [{ label: `复制「${groupName === '__rest__' ? '全部' : groupName}」行情`, click: () => win && win.webContents.send('copy-group-quotes', groupName) }, { type: 'separator' }]
        : [];
      Menu.buildFromTemplate([
        ...copyItems,
        { label: '统一设置…', click: () => win.webContents.send('open-settings') },
        { type: 'separator' },
        { label: '刷新数据', click: () => win.webContents.reload() },
        { type: 'separator' },
        { label: '导出配置…', click: () => exportConfig() },
        { label: '导入配置…', click: () => importConfig() },
        { type: 'separator' },
        hotkeySubmenu(),
        sparkHeightSubmenu(),
        { type: 'separator' },
        { label: '开发者工具', click: () => win.webContents.toggleDevTools() },
        { type: 'separator' },
        { label: '退出', click: () => app.quit() },
      ]).popup({ window: win });
    });
  });

  win.on('closed', () => {
    win = null;
  });
}

function toggleWindow() {
  if (!win) return;
  if (win.isVisible()) {
    win.hide();
  } else {
    win.show();
    win.focus();
  }
}

function createTray() {
  try {
    tray = new Tray(nativeImage.createFromDataURL(TRAY_ICON_DATA_URL));
    tray.setToolTip('韭菜悬浮窗');
    tray.on('click', toggleWindow);
    tray.on('right-click', () => {
      tray.popUpContextMenu(
        Menu.buildFromTemplate([
          { label: '显示/隐藏悬浮窗', click: toggleWindow },
          { label: '统一设置…', click: () => win && win.webContents.send('open-settings') },
          { type: 'separator' },
          hotkeySubmenu(),
          sparkHeightSubmenu(),
          { type: 'separator' },
          { label: '退出', click: () => app.quit() },
        ])
      );
    });
  } catch (err) {
    console.error('托盘创建失败：', err.message);
  }
}

ipcMain.on('win-close', () => app.quit());
ipcMain.on('win-hide', () => win && win.hide());
ipcMain.on('win-opacity', (_event, value) => {
  if (win && typeof value === 'number') {
    win.setOpacity(Math.max(0.15, Math.min(1, value)));
  }
});
ipcMain.on('copy-text', (_event, text) => {
  clipboard.writeText(String(text || ''));
});


// HTTPS market APIs use Electron's default session, configured for direct connections below.
const quoteAxios = require('axios');
const iconv = require('iconv-lite');
const TENCENT_HEADERS = { Accept: 'application/json, text/plain, */*' };

async function requestText(url, timeout = 5000, referrer = 'https://gu.qq.com/') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await net.fetch(url, {
      method: 'GET',
      headers: TENCENT_HEADERS,
      referrer,
      signal: controller.signal,
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
    }
    const charsetMatch = /charset\s*=\s*["']?([^;"']+)/i.exec(response.headers.get('content-type') || '');
    const text = iconv.decode(bytes, charsetMatch ? charsetMatch[1].trim() : 'utf8').replace(/^\uFEFF/, '').trim();
    if (!text) throw new Error('接口返回空内容');
    return text;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`请求超时（${Math.ceil(timeout / 1000)} 秒）`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function decodeEscapedText(value) {
  return String(value || '').replace(/\\+u([0-9a-f]{4})|\\u\{([0-9a-f]{1,6})\}/gi, (match, codeUnit, codePoint) => {
    const value = parseInt(codeUnit || codePoint, 16);
    return value <= 0x10ffff ? String.fromCodePoint(value) : match;
  });
}

function parseTencentSmartbox(text) {
  const match = /\bv_hint\s*=\s*["']([^"']*)["']/.exec(text);
  if (!match) throw new Error('腾讯 Smartbox 返回格式异常');
  return match[1].split('^').filter(Boolean).map((row) => {
    const fields = row.split('~').map((field) => field.trim());
    const prefixed = /^(sh|sz|bj|hk)([0-9a-z]+)$/i.exec(fields[0] || '');
    const market = (prefixed ? prefixed[1] : fields[0] || '').toLowerCase();
    const rawCode = prefixed ? prefixed[2] : fields[1] || '';
    const code = rawCode.replace(/^(sh|sz|bj|hk)/i, '');
    const name = prefixed ? fields[1] : fields[2];
    return [market, code, decodeEscapedText(name || code)];
  }).filter(([market, code]) => ['sh', 'sz', 'bj', 'hk'].includes(market) && !!code);
}

function parseEastmoneySearch(body) {
  const rows = body && body.QuotationCodeTable && body.QuotationCodeTable.Data;
  if (!Array.isArray(rows)) throw new Error('东方财富搜索返回格式异常');
  return rows.map((item) => {
    const code = String(item.Code || (item.QuoteID || '').split('.')[1] || '');
    const marketId = String(item.MktNum || (item.QuoteID || '').split('.')[0] || '');
    let market = marketId === '1' ? 'sh' : marketId === '0' ? 'sz' : marketId === '116' ? 'hk' : '';
    if (marketId === '2' && /^\d{6}$/.test(code) && (item.SecurityTypeName === '指数' || String(item.SecurityType) === '11')) {
      market = 'em2';
    }
    if (market === 'sz' && (/北交所|北证/.test(String(item.SecurityTypeName || '')) || /^(4|8|920)/.test(code))) {
      market = 'bj';
    }
    return [market, code, decodeEscapedText(item.Name || code)];
  }).filter(([market, code]) => market && code);
}

async function requestTencentJson(url, timeout = 8000, referrer = 'https://gu.qq.com/') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await net.fetch(url, {
      method: 'GET',
      headers: TENCENT_HEADERS,
      referrer,
      signal: controller.signal,
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
    }
    const charsetMatch = /charset\s*=\s*["']?([^;"']+)/i.exec(response.headers.get('content-type') || '');
    const text = iconv.decode(bytes, charsetMatch ? charsetMatch[1].trim() : 'utf8').replace(/^\uFEFF/, '').trim();
    if (!text) throw new Error('接口返回空内容');
    try {
      return JSON.parse(text);
    } catch (_err) {
      throw new Error('接口返回内容不是有效 JSON');
    }
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`请求超时（${Math.ceil(timeout / 1000)} 秒）`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function requestTencentJsonWithFallback(label, endpoints, isValid) {
  const errors = [];
  for (const endpoint of endpoints) {
    try {
      const body = await requestTencentJson(endpoint.url, 8000, endpoint.referrer);
      if (!isValid(body)) throw new Error('接口返回结构不完整');
      return body;
    } catch (err) {
      errors.push(`${endpoint.host}: ${err.message || err}`);
    }
  }
  throw new Error(`${label}请求失败（${errors.join('；')}）`);
}

function hasMinutePayload(body, code) {
  const lines = body && body.data && body.data[code] && body.data[code].data && body.data[code].data.data;
  return Array.isArray(lines);
}

function klineRows(body, code, period) {
  const stock = body && body.data && body.data[code];
  if (!stock) return null;
  const adjustedRows = stock[`qfq${period}`];
  if (Array.isArray(adjustedRows) && adjustedRows.length) return adjustedRows;
  return stock[period] || adjustedRows;
}
function hasKlinePayload(body, code, period) {
  const rows = klineRows(body, code, period);
  return Array.isArray(rows) && rows.length > 0;
}

ipcMain.handle('search-stocks', async (_event, keyword) => {
  const errors = [];
  try {
    const url = new URL('https://smartbox.gtimg.cn/s3/');
    url.searchParams.set('v', '2');
    url.searchParams.set('t', 'all');
    url.searchParams.set('c', '1');
    url.searchParams.set('q', keyword);
    const stocks = parseTencentSmartbox(await requestText(url.toString(), 4000));
    if (stocks.length) return stocks;
  } catch (err) {
    errors.push(`腾讯 Smartbox: ${err.message || err}`);
  }

  let eastmoneyResponded = false;
  for (const host of ['searchapi.eastmoney.com', 'searchadapter.eastmoney.com']) {
    try {
      const url = new URL(`https://${host}/api/suggest/get`);
      url.searchParams.set('input', keyword);
      url.searchParams.set('type', '14');
      url.searchParams.set('count', '10');
      url.searchParams.set('token', 'D43BF722C8E33BDC906FB84D85E326E8');
      const stocks = parseEastmoneySearch(await requestTencentJson(url.toString(), 4000, 'https://quote.eastmoney.com/'));
      eastmoneyResponded = true;
      if (stocks.length) return stocks;
    } catch (err) {
      errors.push(`${host}: ${err.message || err}`);
    }
  }
  if (eastmoneyResponded) return [];
  throw new Error(`股票搜索失败：${errors.join('；')}`);
});
function configFile() {
  return path.join(app.getPath('userData'), 'config.json');
}
function migrateConfig() {
  const file = configFile();
  if (fs.existsSync(file)) return;
  // 1) 开发模式：迁移 float-window/config.json
  const devFile = path.join(__dirname, 'config.json');
  if (fs.existsSync(devFile)) {
    try {
      fs.copyFileSync(devFile, file);
      console.log('已迁移本地 config.json 到 userData');
      return;
    } catch (err) {
      console.error('迁移本地配置失败：', err.message);
    }
  }
  // 2) 首次启动：从 VSCode settings.json 导入
  try {
    const vsFile = path.join(process.env.APPDATA || '', 'Code', 'User', 'settings.json');
    const raw = fs.readFileSync(vsFile, 'utf8');
    const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    const cfg = JSON.parse(stripped);
    const data = {
      stocks: cfg['leek-fund.stocks'] || [],
      groups: cfg['leek-fund.stockGroups'] || [],
      groupStocks: cfg['leek-fund.stockGroupStocks'] || [],
    };
    if (data.stocks.length || data.groups.length) {
      fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
      console.log('已从 VSCode settings.json 导入配置');
    }
  } catch (err) {
    // 无 VSCode 配置则保持空配置
  }
}
ipcMain.handle('config-load', () => {
  migrateConfig();
  try {
    return JSON.parse(fs.readFileSync(configFile(), 'utf8'));
  } catch (err) {
    return { stocks: [], groups: [], groupStocks: [] };
  }
});
ipcMain.handle('config-write', (_event, obj) => {
  migrateConfig();
  fs.writeFileSync(configFile(), JSON.stringify(obj, null, 2), 'utf8');
  return true;
});

// ---- 全局快捷键设置：Alt+Q / Ctrl+Q（存 userData config.json 的 hotkey 字段，默认 alt+q） ----
let hotkeyStatus = { configured: 'alt+q', attempted: 'Alt+Q', active: null, registered: false };

function getHotkey() {
  try {
    const obj = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    return obj.hotkey === 'ctrl+q' ? 'ctrl+q' : 'alt+q';
  } catch (err) {
    return 'alt+q';
  }
}
function setHotkey(value) {
  migrateConfig();
  const file = configFile();
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    obj.hotkey = value;
    fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
  } catch (err) {
    fs.writeFileSync(file, JSON.stringify({ hotkey: value }, null, 2), 'utf8');
  }
}
function applyHotkey() {
  globalShortcut.unregisterAll();
  const configured = getHotkey();
  const accelerator = configured === 'ctrl+q' ? 'Ctrl+Q' : 'Alt+Q';
  const registered = globalShortcut.register(accelerator, toggleWindow);
  hotkeyStatus = {
    configured,
    attempted: accelerator,
    active: registered ? accelerator : null,
    registered,
  };
  if (!registered) {
    console.error(`全局快捷键 ${accelerator} 注册失败（可能被其他程序占用）`);
  }
  if (win && !win.isDestroyed() && win.webContents) {
    win.webContents.send('hotkey-status', hotkeyStatus);
  }
  if (!registered && win && !win.isDestroyed()) {
    dialog.showMessageBox(win, {
      type: 'warning',
      title: '快捷键冲突',
      message: `全局快捷键 ${accelerator} 注册失败，可能已被其他应用占用。`,
      detail: 'Windows 的公开热键接口不会提供具体占用程序名称。请在其他应用中释放该组合键后，使用右键菜单“重新注册快捷键”。',
    }).catch(() => {});
  }
  return hotkeyStatus;
}

function hotkeyStatusLabel() {
  if (!hotkeyStatus.registered) return `未注册（${hotkeyStatus.attempted} 可能被占用）`;
  return `${hotkeyStatus.active} 已注册`;
}
function hotkeySubmenu() {
  const current = getHotkey();
  return {
    label: '全局快捷键',
    submenu: [
      {
        label: 'Alt+Q',
        type: 'radio',
        checked: current === 'alt+q',
        click: () => {
          setHotkey('alt+q');
          applyHotkey();
        },
      },
      {
        label: 'Ctrl+Q',
        type: 'radio',
        checked: current === 'ctrl+q',
        click: () => {
          setHotkey('ctrl+q');
          applyHotkey();
        },
      },
      { type: 'separator' },
      { label: hotkeyStatusLabel(), enabled: false },
      { label: '重新注册快捷键', click: () => applyHotkey() },
    ],
  };
}

function sparkHeightSubmenu() {
  const baseHeight = 26;
  const scales = [1, 1.5, 2, 3, 4, 5];
  return {
    label: '缩略图行高',
    submenu: scales.map((scale) => ({
      label: `${scale}×行高`,
      click: () => {
        if (win && !win.isDestroyed()) win.webContents.send('set-spark-height', Math.round(baseHeight * scale));
      },
    })),
  };
}

ipcMain.handle('hotkey-status', () => hotkeyStatus);
ipcMain.handle('hotkey-set', (_event, value) => {
  if (value !== 'alt+q' && value !== 'ctrl+q') return hotkeyStatus;
  setHotkey(value);
  return applyHotkey();
});

// ---- 配置导入 / 导出（原生文件对话框） ----
async function exportConfig() {
  migrateConfig();
  const file = configFile();
  if (!fs.existsSync(file)) return;
  const defaultName = 'leek-fund-config.json';
  const startDir = app.getPath('documents');
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: '导出配置',
    defaultPath: path.join(startDir, defaultName),
    filters: [{ name: 'JSON 配置', extensions: ['json'] }],
  });
  if (canceled || !filePath) return;
  fs.copyFileSync(file, filePath);
}

async function importConfig() {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: '导入配置',
    properties: ['openFile'],
    filters: [{ name: 'JSON 配置', extensions: ['json'] }],
  });
  if (canceled || !filePaths || !filePaths.length) return;
  try {
    const obj = JSON.parse(fs.readFileSync(filePaths[0], 'utf8'));
    if (!Array.isArray(obj.stocks) || !Array.isArray(obj.groups) || !Array.isArray(obj.groupStocks)) {
      dialog.showMessageBox(win, { type: 'warning', message: '配置文件格式不正确（需要 stocks/groups/groupStocks 数组）' });
      return;
    }
    if (!Array.isArray(obj.alerts)) obj.alerts = [];
    if (!Array.isArray(obj.drawings)) obj.drawings = [];
    fs.writeFileSync(configFile(), JSON.stringify(obj, null, 2), 'utf8');
    if (win) win.webContents.send('config-reloaded');
  } catch (err) {
    dialog.showMessageBox(win, { type: 'error', message: '导入失败：' + err.message });
  }
}

function eastmoneyIndexSecid(code) {
  return /^em2\d{6}$/i.test(code) ? `2.${code.slice(3)}` : null;
}

function requestEastmoneyMarket(path, params, hosts, isValid) {
  const query = new URLSearchParams(params);
  return requestTencentJsonWithFallback('东方财富行情', hosts.map((host) => ({
    host, url: `https://${host}/api/qt/${path}?${query}`, referrer: 'https://quote.eastmoney.com/',
  })), (body) => isValid(body?.data)).then((body) => body.data);
}

async function fetchEastmoneyIndexQuotes(secids) {
  const data = await requestEastmoneyMarket('ulist.np/get', {
    secids: secids.join(','), fields: 'f2,f12,f13,f14,f18', fltt: '2',
  }, ['push2.eastmoney.com', '82.push2.eastmoney.com'], (data) => Array.isArray(data?.diff));
  return Object.fromEntries(data.diff
    .filter((row) => Number(row.f13) === 2 && /^\d{6}$/.test(row.f12) && Number(row.f2) > 0)
    .map((row) => [`em2${row.f12}`, [null, row.f14, row.f12, row.f2, row.f18]]));
}

async function fetchEastmoneyIndexTrends(secid, days) {
  const hosts = days === 1
    ? ['push2.eastmoney.com', 'push2his.eastmoney.com']
    : ['push2his.eastmoney.com'];
  const data = await requestEastmoneyMarket('stock/trends2/get', {
    secid, ndays: String(days), iscr: '0', fields1: 'f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13',
    fields2: 'f51,f52,f53,f54,f55,f56,f57,f58',
  }, hosts, (data) => Array.isArray(data?.trends) && data.trends.length > 0);
  const byDate = new Map();
  for (const row of data.trends) {
    const [stamp, , close, , , volume, amount] = row.split(',');
    const time = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(stamp);
    if (!time || !(Number(close) > 0) || !Number.isFinite(Number(volume)) || !Number.isFinite(Number(amount))) continue;
    const [, year, month, day, hour, minute] = time;
    const hhmm = hour + minute;
    if (hhmm < '0930') continue;
    const date = year + month + day;
    if (!byDate.has(date)) byDate.set(date, new Map());
    byDate.get(date).set(hhmm, { close, volume: Number(volume), amount: Number(amount) });
  }
  // 东方财富给逐分钟量额，分时界面使用从开盘开始的累计量额。
  const series = Array.from(byDate, ([date, points]) => {
    let volume = 0;
    let amount = 0;
    const data = Array.from(points).sort(([a], [b]) => a.localeCompare(b)).map(([time, point]) => {
      volume += point.volume;
      amount += point.amount;
      return `${time} ${point.close} ${volume} ${amount}`;
    });
    return { date, data };
  }).sort((a, b) => b.date.localeCompare(a.date));
  if (!series.length) throw new Error('东方财富没有返回有效的分时数据');
  return { series, prevClose: data.preClose ?? data.prePrice };
}

async function fetchEastmoneyIndexKline(secid, period, limit = 320) {
  const klt = { day: 101, week: 102, month: 103 }[period] ?? Number(period.slice(1));
  if (![1, 5, 15, 30, 60, 120, 101, 102, 103].includes(klt)) throw new Error('不支持此 K 线周期');
  const data = await requestEastmoneyMarket('stock/kline/get', {
    secid, klt: String(klt), lmt: String(limit), end: '20500101', fqt: '0',
    fields1: 'f1,f2,f3,f4,f5,f6', fields2: 'f51,f52,f53,f54,f55,f56,f57',
  }, ['push2his.eastmoney.com'], (data) => Array.isArray(data?.klines));
  return data.klines.map((row) => {
    const fields = row.split(',');
    if (period.startsWith('m') && period !== 'month') fields[0] = fields[0].replace(/\D/g, '');
    return fields;
  });
}

// 腾讯行情用主进程 HTTP 请求并强制 IPv4。
async function fetchTencentQuotes(codes) {
  const resp = await quoteAxios.get('http://qt.gtimg.cn/q=', {
    responseType: 'arraybuffer',
    params: { q: codes.join(','), fmt: 'json' },
    timeout: 8000,
    headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://gu.qq.com/' },
    proxy: false,
    family: 4, // 强制 IPv4（本机 DNS 仅返回 IPv6 导致 getaddrinfo 失败）
  });
  return JSON.parse(iconv.decode(resp.data, 'gbk'));
}

ipcMain.handle('fetch-quotes', async (_event, codes) => {
  const tencent = codes.filter((code) => !eastmoneyIndexSecid(code));
  const eastmoney = codes.map(eastmoneyIndexSecid).filter(Boolean);
  const requests = [];
  if (tencent.length) requests.push(fetchTencentQuotes(tencent));
  if (eastmoney.length) requests.push(fetchEastmoneyIndexQuotes(eastmoney));
  const results = await Promise.allSettled(requests);
  const available = results.filter((result) => result.status === 'fulfilled');
  if (!available.length && results.length) throw results[0].reason;
  return Object.assign({}, ...available.map((result) => result.value));
});

// 分时数据（每只股一次请求，并发拉取；供列表缩略图）
ipcMain.handle('fetch-minute', async (_event, codes) => {
  const result = {};
  const errors = {};
  let idx = 0;
  const worker = async () => {
    while (idx < codes.length) {
      const code = codes[idx++];
      try {
        const secid = eastmoneyIndexSecid(code);
        if (secid) {
          const { series, prevClose } = await fetchEastmoneyIndexTrends(secid, 1);
          result[code] = { data: { [code]: { data: series[0], qt: { [code]: [null, null, null, null, prevClose] } } } };
          continue;
        }
        // The web.ifzq minute endpoint returns 501; keep ifzq first and use the QQ proxy host as fallback.
        result[code] = await requestTencentJsonWithFallback('分时', [
          { host: 'ifzq.gtimg.cn', url: `https://ifzq.gtimg.cn/appstock/app/minute/query?code=${encodeURIComponent(code)}` },
          { host: 'proxy.finance.qq.com', url: `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/minute/query?code=${encodeURIComponent(code)}` },
        ], (body) => hasMinutePayload(body, code));
      } catch (err) {
        errors[code] = err.message || String(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, codes.length) }, worker));
  if (Object.keys(errors).length) result.errors = errors;
  return result;
});
ipcMain.handle('fetch-minute-history', async (_event, code) => {
  const secid = eastmoneyIndexSecid(code);
  if (secid) return (await fetchEastmoneyIndexTrends(secid, 5)).series;
  const query = `/appstock/app/day/query?code=${encodeURIComponent(code)}`;
  const body = await requestTencentJsonWithFallback('五日分时', [
    { host: 'ifzq.gtimg.cn', url: `https://ifzq.gtimg.cn${query}` },
    { host: 'web.ifzq.gtimg.cn', url: `https://web.ifzq.gtimg.cn${query}` },
  ], (response) => Array.isArray(response?.data?.[code]?.data));
  return body.data[code].data;
});

ipcMain.handle('fetch-day-closes', async (_event, codes) => {
  const result = {};
  let idx = 0;
  const worker = async () => {
    while (idx < codes.length) {
      const code = codes[idx++];
      try {
        const secid = eastmoneyIndexSecid(code);
        if (secid) {
          result[code] = (await fetchEastmoneyIndexKline(secid, 'day', 60)).map((row) => Number(row[2])).filter(Number.isFinite);
          continue;
        }
        const param = `${code},day,,,60,qfq`;
        const body = await requestTencentJsonWithFallback('日 K 线', [
          { host: 'proxy.finance.qq.com', url: `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=${param}` },
          { host: 'web.ifzq.gtimg.cn', url: `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${param}` },
        ], (data) => hasKlinePayload(data, code, 'day'));
        const rows = klineRows(body, code, 'day') || [];
        result[code] = rows.map((r) => parseFloat(r[2])).filter((v) => !isNaN(v));
      } catch (err) {
        console.warn(`日 K 线收盘价预取失败 ${code}: ${err.message || err}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, codes.length) }, worker));
  return result;
});
ipcMain.handle('fetch-kline', async (_event, { code, period }) => {
  const secid = eastmoneyIndexSecid(code);
  if (secid) return { data: { [code]: { [period]: await fetchEastmoneyIndexKline(secid, period) } } };
  const param = `${code},${period},,,320,qfq`;
  return requestTencentJsonWithFallback(`${period} K 线`, [
    { host: 'proxy.finance.qq.com', url: `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=${param}` },
    { host: 'web.ifzq.gtimg.cn', url: `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${param}` },
  ], (body) => hasKlinePayload(body, code, period));
});
ipcMain.handle('fetch-mkline', async (_event, { code, period }) => {
  const secid = eastmoneyIndexSecid(code);
  if (secid) return { data: { [code]: { [period]: await fetchEastmoneyIndexKline(secid, period) } } };
  const param = `${code},${period},,320`;
  return requestTencentJsonWithFallback(`${period} 分钟 K 线`, [
    { host: 'proxy.finance.qq.com', url: `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/kline/mkline?param=${param}` },
    { host: 'ifzq.gtimg.cn', url: `https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${param}` },
  ], (body) => hasKlinePayload(body, code, period));
});
ipcMain.on('notify', (_event, { title, body }) => {
  if (Notification.isSupported()) {
    new Notification({ title, body }).show();
  }
});

app.whenReady().then(async () => {
  // Do not inherit the Windows/Clash system proxy. net.fetch uses defaultSession.
  await session.defaultSession.setProxy({ mode: 'direct' });
  app.setAppUserModelId('com.wengyubin.leekfundfloat'); // 打包版系统通知正确显示
  createWindow();
  createTray();
  // 全局快捷键（Alt+Q / Ctrl+Q，托盘/窗口右键菜单可切换）
  applyHotkey();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  app.quit();
});
