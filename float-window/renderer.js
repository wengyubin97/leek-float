const { ipcRenderer } = require('electron');
const axios = require('axios');
const { decode } = require('iconv-lite');
const fs = require('fs');
const path = require('path');

const QUOTE_URL = 'https://qt.gtimg.cn/q=';
const POLL_INTERVAL = 5000; // 行情轮询 5 秒
const UP_COLOR_CLS = 'up';
const DOWN_COLOR_CLS = 'down';
const SPARK_BASE_HEIGHT = 26;
const SPARK_MIN_HEIGHT = SPARK_BASE_HEIGHT;
const SPARK_MAX_HEIGHT = SPARK_BASE_HEIGHT * 5;
const DEFAULT_UP_COLOR = '#f0c828';
const DEFAULT_DOWN_COLOR = '#6fb1ff';
const STOCK_PRICE_TICK = 0.01;
function normalizeColor(value, fallback) {
  return /^#[0-9a-f]{6}$/i.test(String(value || '')) ? String(value).toLowerCase() : fallback;
}

/** 读 VSCode settings.json（容忍 JSONC 注释） */
async function loadLeekConfig() {
  // 配置读写走主进程 IPC（userData/config.json，打包后 asar 内不可写）
  try {
    const cfg = await ipcRenderer.invoke('config-load');
    return {
      stocks: cfg.stocks || [],
      groups: cfg.groups || [],
      groupStocks: cfg.groupStocks || [],
      alerts: cfg.alerts || [],
    };
  } catch (err) {
    console.error('读取配置失败：', err.message);
    return { stocks: [], groups: [], groupStocks: [], alerts: [] };
  }
}

let cfg = { stocks: [], groups: [], groupStocks: [], alerts: [] };
loadLeekConfig().then((c) => {
  cfg = c;
  tick();
});

// 主进程导入配置后，重新加载
ipcRenderer.on('config-reloaded', async () => {
  const c = await ipcRenderer.invoke('config-load').catch(() => null);
  if (!c) return;
  cfg.stocks = c.stocks || [];
  cfg.groups = c.groups || [];
  cfg.groupStocks = c.groupStocks || [];
  cfg.alerts = c.alerts || [];
  cfg.drawings = c.drawings || [];
  warningGroupReady = false;
  alertPrev.clear();
  alertSatisfied.clear();
  alertBoardTouched.clear();
  alertGroupSyncKey = '';
  alertTriggered.clear();
  tick();
});

// 应用版本（打包时由 scripts/bump-version.js 生成，源码运行则无）
let appVersion = '';
try {
  appVersion = (JSON.parse(fs.readFileSync(path.join(__dirname, 'build-version.json'), 'utf8')) || {}).version || '';
} catch (err) {
  appVersion = '';
}

// 界面状态（折叠分组/排序开关），localStorage 持久化
const uiState = loadUIState();
document.getElementById('opacitySlider').value = uiState.opacity;
ipcRenderer.send('win-opacity', uiState.opacity / 100);

const hotkeyStatusEl = document.getElementById('hotkeyStatus');
function renderHotkeyStatus(status) {
  if (!hotkeyStatusEl || !status) return;
  hotkeyStatusEl.className = status.registered ? 'ok' : 'error';
  if (!status.registered) {
    hotkeyStatusEl.textContent = '快捷键被占用';
    hotkeyStatusEl.title = `${status.attempted || '当前快捷键'} 可能被其他应用占用；Windows 不提供具体占用程序名称，请释放后在右键菜单中重新注册`;
  } else {
    hotkeyStatusEl.textContent = status.active || '';
    hotkeyStatusEl.title = `全局快捷键 ${status.active} 已注册`;
  }
}
ipcRenderer.on('hotkey-status', (_event, status) => renderHotkeyStatus(status));
ipcRenderer.invoke('hotkey-status').then(renderHotkeyStatus).catch(() => {});

function loadUIState() {
  try {
    const s = JSON.parse(localStorage.getItem('leekFloatUi') || '{}');
    const chart = s.chart || {};
    return {
      collapsed: s.collapsed || {},
      pinned: s.pinned || [],
      groupSort: !!s.groupSort,
      stockSort: !!s.stockSort,
      bw: !!s.bw,
      opacity: Math.max(15, Math.min(100, Number(s.opacity) || 92)),
      upColor: normalizeColor(s.upColor, DEFAULT_UP_COLOR),
      downColor: normalizeColor(s.downColor, DEFAULT_DOWN_COLOR),
      sparkH: Math.max(SPARK_MIN_HEIGHT, Math.min(SPARK_MAX_HEIGHT, Number(s.sparkH) || SPARK_BASE_HEIGHT)),
      chart: {
        maPeriods: Array.isArray(chart.maPeriods) && chart.maPeriods.length === 3 ? chart.maPeriods : [5, 10, 20],
        macd: { fast: (chart.macd && chart.macd.fast) || 12, slow: (chart.macd && chart.macd.slow) || 26, signal: (chart.macd && chart.macd.signal) || 9 },
        kdj: { period: (chart.kdj && chart.kdj.period) || 9, k: (chart.kdj && chart.kdj.k) || 3, d: (chart.kdj && chart.kdj.d) || 3 },
        subcharts: Array.isArray(chart.subcharts) ? chart.subcharts.slice(0, 3) : ['volume', 'macd'],
      },
    };
  } catch (err) {
    console.error('读取界面状态失败：', err.message);
    return {
      collapsed: {}, pinned: [], groupSort: false, stockSort: false, bw: false, opacity: 92, sparkH: SPARK_BASE_HEIGHT,
      upColor: DEFAULT_UP_COLOR, downColor: DEFAULT_DOWN_COLOR,
      chart: { maPeriods: [5, 10, 20], macd: { fast: 12, slow: 26, signal: 9 }, kdj: { period: 9, k: 3, d: 3 }, subcharts: ['volume', 'macd'] },
    };
  }
}
function saveUIState() {
  try {
    localStorage.setItem('leekFloatUi', JSON.stringify(uiState));
  } catch (err) {
    console.error('保存界面状态失败：', err.message);
  }
}

// 涨跌速采样基准缓存
let lastQuotes = null; // 最近一次行情，供折叠/排序触发重渲染
let currentGroups = []; // 最近一次渲染的分组列表（data-idx 索引用）

function formatName(name) {
  if (!name) return '--';
  return name.length > 4 ? name.slice(0, 4) : name;
}

function sign(value) {
  return value >= 0 ? '+' : '';
}

function clsOf(percent) {
  if (percent > 0) return UP_COLOR_CLS;
  if (percent < 0) return DOWN_COLOR_CLS;
  return 'flat';
}

// 计算 A 股涨停价；港股及无法判断涨跌停限制的标的不参与开板提示。
function calcLimitUp(code, name, yestclose) {
  const market = String(code).slice(0, 2);
  if (!['sh', 'sz', 'bj'].includes(market) || !(yestclose > 0)) return null;
  const upper = String(name || '').toUpperCase();
  let ratio = 0.1;
  if (/ST|退/.test(upper)) ratio = 0.05;
  else if (market === 'bj') ratio = 0.3;
  else if (String(code).startsWith('sh68') || String(code).startsWith('sz30')) ratio = 0.2;
  // 涨停价按 0.01 元最小价位单位取整，再用价格判断，不用固定 10% 涨幅判断。
  return Number((Math.round((yestclose * (1 + ratio) + Number.EPSILON) / STOCK_PRICE_TICK) * STOCK_PRICE_TICK).toFixed(2));
}

async function fetchQuotes(codes) {
  // 行情走主进程 IPC（renderer XHR 受 CORS 限制，qt.gtimg.cn 会 Network Error）
  const buf = await ipcRenderer.invoke('fetch-quotes', codes);
  const data = JSON.parse(decode(Buffer.from(buf), 'GBK'));
  return codes.map((code) => {
    const arr = data[code.toLowerCase()];
    if (!arr) return null;
    const rawPrice = String(arr[3]);
    const price = parseFloat(rawPrice);
    const yestclose = parseFloat(arr[4]);
    const percent = yestclose > 0 ? ((price / yestclose - 1) * 100) : 0;
    // 按原始报价推断小数位（ETF/基金常为 3 位，如 1.234）
    let decimals = 2;
    const dm = /\.(\d+)/.exec(rawPrice);
    if (dm) decimals = Math.min(3, Math.max(2, dm[1].length));
    return {
      code: code.toLowerCase(),
      name: arr[1],
      price,
      percent,
      decimals,
      yestclose: yestclose,
      limitUp: calcLimitUp(code.toLowerCase(), arr[1], yestclose),
    };
  }).filter(Boolean);
}

/** 按小数位格式化价格 */
function fmtPrice(price, dec) {
  return price.toFixed(dec === undefined ? 2 : dec);
}

/** 从原始价格字符串推断小数位（2~3 位） */
function priceDec(rawPrice) {
  const dm = /\.(\d+)/.exec(String(rawPrice));
  if (dm) return Math.min(3, Math.max(2, dm[1].length));
  return 2;
}

function groupMoveButtons(name) {
  if (uiState.groupSort) return '';
  const isPinned = uiState.pinned.includes(name);
  const sequence = isPinned ? uiState.pinned : cfg.groups.filter((g) => !uiState.pinned.includes(g));
  const index = sequence.indexOf(name);
  if (index < 0) return '';
  const button = (direction, label, disabled) =>
    `<span class="group-move${disabled ? ' disabled' : ''}" data-move="${direction}" title="${disabled ? '已到边界' : `${label}移动分组`}">${label}</span>`;
  return `${button('up', '▲', index === 0)}${button('down', '▼', index === sequence.length - 1)}`;
}

function render(quotes) {
  const listEl = document.getElementById('list');

  lastQuotes = quotes;

  // 个股列表（按分组；支持折叠与排序）
  const grouped = new Set();
  let html = '';
  let groups = cfg.groups.map((gname, gi) => ({
    name: gname,
    members: quotes.filter((q) => (cfg.groupStocks[gi] || []).includes(q.code)),
  }));
  // 不过滤空分组（新建的空分组也需要显示，方便用户添加股票）
  groups.forEach((g) => g.members.forEach((m) => grouped.add(m.code)));
  // 置顶分组恒在首位（按置顶顺序），其余分组可排序
  const pinned = groups.filter((g) => uiState.pinned.includes(g.name));
  const nonPinned = groups.filter((g) => !uiState.pinned.includes(g.name));
  if (uiState.groupSort) {
    const avgOf = (g) => g.members.reduce((s, m) => s + m.percent, 0) / g.members.length;
    nonPinned.sort((a, b) => avgOf(b) - avgOf(a));
  }
  groups = [...pinned, ...nonPinned];
  if (uiState.stockSort) {
    groups.forEach((g) => g.members.sort((a, b) => b.percent - a.percent));
  }
  currentGroups = groups;
  groups.forEach((g, i) => {
    const avg = g.members.reduce((s, m) => s + m.percent, 0) / g.members.length;
    const collapsed = !!uiState.collapsed[g.name];
    html += `<div class="group-row group-header" data-idx="${i}" data-name="${g.name}"><span class="gmarker">${collapsed ? '▸' : '▾'}</span><span class="gname">${g.name}(${g.members.length})</span><span class="gavg ${clsOf(avg)}">${sign(avg)}${avg.toFixed(2)}%</span>${groupMoveButtons(g.name)}<span class="pin ${uiState.pinned.includes(g.name) ? 'pinned' : ''}" title="置顶/取消置顶">📌</span><span class="rename" title="重命名分组">✏️</span><span class="del" title="删除分组">×</span></div>`;
    if (!collapsed) {
      html += g.members
        .map(
          (m) =>
            `<div class="stock-row${hasAlertTriggered(m.code) ? ' alerted' : ''}" title="${m.name}" data-code="${m.code}" data-name="${m.name}" data-group="${g.name}"><span class="sname">${formatName(m.name)}</span><canvas class="spark" data-code="${m.code}"></canvas><span class="sprice flat">${fmtPrice(m.price, m.decimals)}</span><span class="spct ${clsOf(m.percent)}">${sign(m.percent)}${m.percent.toFixed(2)}%</span><span class="alertbtn" title="设置预警">🔔</span><span class="del" title="从分组移除">×</span></div>`
        )
        .join('');
      html += `<div class="add-stock-row" data-name="${g.name}">➕ 添加股票到此分组</div>`;
    }
  });
  // 未分组个股（恒在底部，不参与分组排序）
  const rest = quotes.filter((q) => !grouped.has(q.code));
  if (rest.length) {
    const collapsed = !!uiState.collapsed['__rest__'];
    html += `<div class="group-row group-header" data-idx="${groups.length}" data-name="__rest__"><span class="gmarker">${collapsed ? '▸' : '▾'}</span><span class="gname">全部(${rest.length})</span><span class="gavg"></span></div>`;
    if (!collapsed) {
      const restSorted = uiState.stockSort ? rest.slice().sort((a, b) => b.percent - a.percent) : rest;
      html += restSorted
        .map(
          (m) =>
            `<div class="stock-row${hasAlertTriggered(m.code) ? ' alerted' : ''}" title="${m.name}" data-code="${m.code}" data-name="${m.name}" data-group="__rest__"><span class="sname">${formatName(m.name)}</span><canvas class="spark" data-code="${m.code}"></canvas><span class="sprice flat">${fmtPrice(m.price, m.decimals)}</span><span class="spct ${clsOf(m.percent)}">${sign(m.percent)}${m.percent.toFixed(2)}%</span><span class="alertbtn" title="设置预警">🔔</span><span class="del" title="删除股票">×</span></div>`
        )
        .join('');
    }
  }
  if (!quotes.length) {
    html = `<div class="group-row">无自选股（点击 +股 添加股票）</div>`;
  }
  listEl.innerHTML = html;

  // 绘制分时缩略图（从 minuteMap 取数，无数据则留空）
  listEl.querySelectorAll('canvas.spark').forEach((cv) => {
    drawSpark(cv, minuteMap.get(cv.dataset.code));
  });

  const d = new Date();
  const pad = (n) => (n < 10 ? `0${n}` : n);
  document.getElementById('updated').textContent = `${appVersion ? `v${appVersion} · ` : ''}更新 ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function copyGroupQuotes(groupName) {
  if (!lastQuotes) return;
  let members;
  let displayName = groupName;
  if (groupName === '__rest__') {
    const grouped = new Set(cfg.groupStocks.flatMap((items) => Array.isArray(items) ? items : []));
    members = lastQuotes.filter((quote) => !grouped.has(quote.code));
    displayName = '全部';
  } else {
    const group = currentGroups.find((item) => item.name === groupName);
    members = group ? group.members : [];
  }
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const timestamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const lines = [`分组：${displayName}`, `时间：${timestamp}`, '名称\t代码\t价格\t涨跌幅'];
  if (members.length) {
    members.forEach((quote) => {
      lines.push(`${quote.name}\t${quote.code}\t${fmtPrice(quote.price, quote.decimals)}\t${sign(quote.percent)}${quote.percent.toFixed(2)}%`);
    });
  } else {
    lines.push('暂无行情');
  }
  ipcRenderer.send('copy-text', lines.join('\n'));
  ipcRenderer.send('notify', { title: '韭菜悬浮窗', body: `已复制「${displayName}」${members.length}只股票的价格和涨跌幅` });
}
ipcRenderer.on('copy-group-quotes', (_event, groupName) => copyGroupQuotes(groupName));

// ---- 股价预警 ----
const alertTriggered = new Set(); // 当日已触发的预警 key（只触发一次）
const alertPrev = new Map(); // 预警 key -> 上一 tick 的关系差值（价格-均线 / MA1-MA2 / 价格-阈值）
const alertSatisfied = new Map(); // 预警 key -> 条件当前是否成立，用于自动分组
const alertBoardTouched = new Set(); // 开板提示：当日是否曾触及涨停价
const WARNING_GROUP = 'warning';
let alertCheckDay = '';
const dayClosesCache = new Map(); // code -> { closes: [..], day: 'YYYY-MM-DD' }

function alertKey(al) {
  return `${al.code}|${al.type}|${al.maN || 0}|${al.maM || 0}|${al.value || 0}`;
}
function hasAlertTriggered(code) {
  const prefix = code + '|';
  for (const k of alertTriggered) {
    if (k.startsWith(prefix)) return true;
  }
  return false;
}
function alertLabel(al) {
  switch (al.type) {
    case 'cross_ma_up': return `价格上穿 MA${al.maN}`;
    case 'cross_ma_down': return `价格下穿 MA${al.maN}`;
    case 'ma_cross_up': return `MA${al.maN} 金叉 MA${al.maM}`;
    case 'ma_cross_down': return `MA${al.maN} 死叉 MA${al.maM}`;
    case 'cross_value_up': return `价格上穿 ${al.value}`;
    case 'cross_value_down': return `价格下穿 ${al.value}`;
    case 'limit_open': return '涨停开板';
    default: return al.type;
  }
}
/** 均线值：最近 N 日收盘（历史 N-1 根 + 今日实时价） */
function maValue(code, n, livePrice) {
  const entry = dayClosesCache.get(code);
  if (!entry || !entry.closes.length) return NaN;
  const vals = entry.closes.slice(-(n - 1)).concat(livePrice);
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}
async function ensureDayCloses(codes) {
  const today = new Date().toISOString().slice(0, 10);
  const need = codes.filter((c) => {
    const e = dayClosesCache.get(c);
    return !e || e.day !== today;
  });
  if (!need.length) return;
  const raw = await ipcRenderer.invoke('fetch-day-closes', need).catch(() => ({}));
  for (const c of need) {
    const closes = raw[c];
    if (closes && closes.length) dayClosesCache.set(c, { closes, day: today });
  }
}
function evaluateAlerts(quotes) {
  if (!cfg.alerts || !cfg.alerts.length) return;
  const evaluated = [];
  for (const al of cfg.alerts) {
    const quote = quotes.find((q) => q.code === al.code);
    const price = quote && quote.price;
    if (price === undefined) continue;
    const key = alertKey(al);
    if (al.type === 'limit_open') {
      const limitUp = quote.limitUp;
      if (limitUp == null) continue;
      const priceTick = Math.round((price + Number.EPSILON) / STOCK_PRICE_TICK);
      const limitTick = Math.round((limitUp + Number.EPSILON) / STOCK_PRICE_TICK);
      if (priceTick >= limitTick) alertBoardTouched.add(key);
      const isOpen = alertBoardTouched.has(key) && priceTick < limitTick;
      if (isOpen && !alertTriggered.has(key)) fireAlert(al, price);
      alertSatisfied.set(key, isOpen);
      evaluated.push(al);
      continue;
    }
    const needsDayCloses = al.type === 'cross_ma_up' || al.type === 'cross_ma_down' || al.type === 'ma_cross_up' || al.type === 'ma_cross_down';
    if (needsDayCloses && !dayClosesCache.has(al.code)) continue;
    let cur;
    if (al.type === 'cross_ma_up' || al.type === 'cross_ma_down') {
      cur = price - maValue(al.code, al.maN, price);
    } else if (al.type === 'ma_cross_up' || al.type === 'ma_cross_down') {
      cur = maValue(al.code, al.maN, price) - maValue(al.code, al.maM, price);
    } else {
      cur = price - al.value;
    }
    const isUp = al.type === 'cross_ma_up' || al.type === 'ma_cross_up' || al.type === 'cross_value_up';
    const prev = alertPrev.get(key);
    if (prev !== undefined && prev <= 0 && cur > 0 && isUp) {
      fireAlert(al, price);
    } else if (prev !== undefined && prev >= 0 && cur < 0 && !isUp) {
      fireAlert(al, price);
    }
    alertPrev.set(key, cur);
    alertSatisfied.set(key, isUp ? cur > 0 : cur < 0);
    evaluated.push(al);
  }
  syncWarningGroup(evaluated);
}
let alertGroupSyncKey = '';
function syncWarningGroup(evaluated) {
  if (!evaluated.length) return;
  const shouldContain = new Set();
  for (const al of cfg.alerts || []) {
    if (alertSatisfied.get(alertKey(al))) shouldContain.add(al.code);
  }
  const syncKey = [...shouldContain].sort().join(',');
  if (syncKey === alertGroupSyncKey) return;
  alertGroupSyncKey = syncKey;
  writeLeekConfig((obj) => {
    const groups = obj.groups || [];
    const arrs = obj.groupStocks || [];
    const gi = groups.indexOf(WARNING_GROUP);
    if (gi < 0) return;
    // warning 分组由预警完全托管：成立时加入，失效时移出。
    arrs[gi] = [...shouldContain];
    obj.groupStocks = arrs;
  }).then(() => {
    if (lastQuotes) render(lastQuotes);
  }).catch(() => {
    alertGroupSyncKey = '';
  });
}
let warningGroupReady = false;
async function ensureWarningGroup() {
  if (warningGroupReady || cfg.groups.includes(WARNING_GROUP)) {
    warningGroupReady = true;
    return;
  }
  await writeLeekConfig((obj) => {
    const groups = obj.groups || [];
    const arrs = obj.groupStocks || [];
    if (!groups.includes(WARNING_GROUP)) {
      groups.push(WARNING_GROUP);
      arrs.push([]);
    }
    obj.groups = groups;
    obj.groupStocks = arrs;
  });
  warningGroupReady = true;
}
function fireAlert(al, price) {
  const key = alertKey(al);
  if (alertTriggered.has(key)) return;
  alertTriggered.add(key);
  const q2 = lastQuotes && lastQuotes.find((x) => x.code === al.code);
  const name = q2 ? q2.name : al.code;
  ipcRenderer.send('notify', { title: `韭菜悬浮窗 · ${name}`, body: `${alertLabel(al)}（现价 ${fmtPrice(price, q2 ? q2.decimals : 2)}）` });
  if (lastQuotes) render(lastQuotes);
}
function resetAlertDay() {
  const today = new Date().toISOString().slice(0, 10);
  if (alertCheckDay !== today) {
    alertCheckDay = today;
    alertTriggered.clear();
    alertPrev.clear();
    alertSatisfied.clear();
    alertBoardTouched.clear();
    alertGroupSyncKey = '';
  }
}

// 分时缩略图数据缓存：code -> { prevClose, points }
const minuteMap = new Map();
function updateMinuteMap(rawMap) {
  for (const code of Object.keys(rawMap)) {
    const body = rawMap[code];
    const stock = body && body.data && body.data[code];
    const list = (stock && stock.data && stock.data.data) || [];
    const qt = (stock && stock.qt && stock.qt[code]) || [];
    const prevClose = parseFloat(qt[4]);
    const points = [];
    list.forEach((line) => {
      const parts = String(line).split(/\s+/);
      if (parts.length >= 2) {
        const price = parseFloat(parts[1]);
        if (!isNaN(price)) points.push({ time: parts[0], price });
      }
    });
    if (!isNaN(prevClose) && prevClose > 0 && points.length) {
      minuteMap.set(code, { prevClose, points });
    }
  }
}

/** 绘制单只股票的分时缩略图（完整分时数据；高度可调；Y轴适配可见窗口[min,max]；0轴上黄下蓝） */
function drawSpark(canvas, record) {
  const measuredWidth = Math.round(canvas.getBoundingClientRect().width);
  const cw = Math.max(40, measuredWidth || 40);
  const ch = Math.max(SPARK_MIN_HEIGHT, Math.min(SPARK_MAX_HEIGHT, uiState.sparkH));
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(cw * dpr);
  canvas.height = Math.round(ch * dpr);
  canvas.style.height = `${ch}px`;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  if (!record || !record.points || record.points.length < 2) return;

  const { prevClose, points } = record;
  const pts = points;
  const padL = 2;
  const padR = 2;
  const padT = 2;
  const padB = 2;
  const chartW = cw - padL - padR;
  const chartH = ch - padT - padB;
  const pcts = pts.map((p) => (p.price / prevClose - 1) * 100);
  // Y 轴适配可见窗口 [min,max]（非对称）：窗口 [1,100] 显示 [5,15]，窗口 [90,100] 显示 [10,15]
  const minP = Math.min(...pcts);
  const maxP = Math.max(...pcts);
  const range = Math.max(maxP - minP, 0.3);
  const toX = (i) => padL + (i / Math.max(pts.length - 1, 1)) * chartW;
  const toY = (pct) => padT + ((maxP - pct) / range) * chartH;
  const midY = toY(0); // 零轴位置（0 在可见范围内才可见）

  // 零轴虚线（仅当 0 落在可见区间内）
  if (midY >= padT && midY <= padT + chartH) {
    ctx.strokeStyle = 'rgba(255,255,255,0.25)';
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(padL, midY);
    ctx.lineTo(cw - padR, midY);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 折线：0轴上方黄、下方蓝（clip 两次绘制，跨越处自动在轴处分色）
  const strokeLine = () => {
    ctx.beginPath();
    ctx.moveTo(toX(0), toY(pcts[0]));
    for (let i = 1; i < pcts.length; i++) {
      ctx.lineTo(toX(i), toY(pcts[i]));
    }
    ctx.stroke();
  };
  ctx.lineWidth = 1.2;
  ctx.save();
  ctx.strokeStyle = C_UP;
  ctx.beginPath();
  ctx.rect(padL, 0, cw - padL - padR, Math.max(0, midY));
  ctx.clip();
  strokeLine();
  ctx.restore();
  ctx.save();
  ctx.strokeStyle = C_DOWN;
  ctx.beginPath();
  ctx.rect(padL, Math.min(ch, Math.max(0, midY)), cw - padL - padR, ch);
  ctx.clip();
  strokeLine();
  ctx.restore();
}

/** 只返回展开分组（可见）股票的代码，用于分时缩略图拉取，折叠分组不请求 */
function visibleStockCodes() {
  const visible = new Set();
  cfg.groups.forEach((gname, gi) => {
    if (uiState.collapsed[gname]) return;
    (cfg.groupStocks[gi] || []).forEach((c) => visible.add(c));
  });
  if (!uiState.collapsed['__rest__']) {
    const grouped = new Set(cfg.groupStocks.flat());
    cfg.stocks.forEach((c) => {
      if (!grouped.has(c)) visible.add(c);
    });
  }
  return [...visible];
}

async function tick() {
  await ensureWarningGroup();
  const codes = [...new Set([...cfg.stocks, ...cfg.groupStocks.flat()])];
  if (!codes.length) {
    render([]);
    return;
  }
  resetAlertDay();
  try {
    // 行情全量拉取；分时缩略图只拉取展开分组的股票
    const [quotes, minuteRaw] = await Promise.all([
      fetchQuotes(codes),
      ipcRenderer.invoke('fetch-minute', visibleStockCodes()).catch(() => ({})),
    ]);
    updateMinuteMap(minuteRaw || {});
    render(quotes);
    // 开板提示只依赖实时行情，可立即评估；均线类预警在日K收盘价准备好后再次评估。
    evaluateAlerts(quotes);
    // 预警检测（异步拉取日K收盘后评估，不阻塞行情渲染）
    const alertCodes = cfg.alerts && cfg.alerts.length
      ? [...new Set(cfg.alerts.filter((a) => a.type !== 'limit_open').map((a) => a.code))]
      : [];
    if (alertCodes.length) {
      ensureDayCloses(alertCodes).then(() => evaluateAlerts(quotes));
    }
  } catch (err) {
    console.error('行情拉取失败：', err.message);
  }
}

// 事件
document.getElementById('btnClose').addEventListener('click', () => ipcRenderer.send('win-close'));
document.getElementById('btnMin').addEventListener('click', () => ipcRenderer.send('win-hide'));

function moveGroup(name, direction) {
  if (uiState.groupSort) return;
  const isPinned = uiState.pinned.includes(name);
  if (isPinned) {
    const index = uiState.pinned.indexOf(name);
    const target = direction === 'up' ? index - 1 : index + 1;
    if (target < 0 || target >= uiState.pinned.length) return;
    [uiState.pinned[index], uiState.pinned[target]] = [uiState.pinned[target], uiState.pinned[index]];
    saveUIState();
    if (lastQuotes) render(lastQuotes);
    return;
  }
  writeLeekConfig((obj) => {
    const groups = obj.groups || [];
    const arrs = obj.groupStocks || [];
    const movable = groups
      .map((group, index) => ({ group, index }))
      .filter(({ group }) => !uiState.pinned.includes(group));
    const position = movable.findIndex(({ group }) => group === name);
    const targetPosition = direction === 'up' ? position - 1 : position + 1;
    if (position < 0 || targetPosition < 0 || targetPosition >= movable.length) return;
    const a = movable[position].index;
    const b = movable[targetPosition].index;
    [groups[a], groups[b]] = [groups[b], groups[a]];
    [arrs[a], arrs[b]] = [arrs[b], arrs[a]];
    obj.groups = groups;
    obj.groupStocks = arrs;
  }).then(() => {
    if (lastQuotes) render(lastQuotes);
  });
}

// 列表点击：组内「添加股票到此分组」/ 置顶 / 顺序 / × 删除（确认条）/ 分组标题折叠
document.getElementById('list').addEventListener('click', (e) => {
  const addRow = e.target.closest('.add-stock-row');
  if (addRow) {
    const name = addRow.dataset.name;
    if (name) openAddPanel('addToGroup', `搜索添加到「${name}」`, name);
    return;
  }
  const moveBtn = e.target.closest('.group-move');
  if (moveBtn) {
    const groupRow = moveBtn.closest('.group-header');
    if (groupRow && groupRow.dataset.name) moveGroup(groupRow.dataset.name, moveBtn.dataset.move);
    return;
  }
  const pinBtn = e.target.closest('.pin');
  if (pinBtn) {
    const groupRow = pinBtn.closest('.group-header');
    if (groupRow && groupRow.dataset.name) {
      const name = groupRow.dataset.name;
      const i = uiState.pinned.indexOf(name);
      if (i >= 0) uiState.pinned.splice(i, 1);
      else uiState.pinned.push(name);
      saveUIState();
      if (lastQuotes) render(lastQuotes);
    }
    return;
  }
  const alertBtn = e.target.closest('.alertbtn');
  if (alertBtn) {
    const stockRow = alertBtn.closest('.stock-row');
    if (stockRow) openAlertPanel(stockRow.dataset.code, stockRow.dataset.name);
    return;
  }
  const renameBtn = e.target.closest('.rename');
  if (renameBtn) {
    const groupRow = renameBtn.closest('.group-header');
    if (groupRow && groupRow.dataset.name) {
      openAddPanel('renameGroup', '输入新的分组名称，回车确认', groupRow.dataset.name, groupRow.dataset.name);
    }
    return;
  }
  const del = e.target.closest('.del');
  if (del) {
    const stockRow = del.closest('.stock-row');
    if (stockRow) {
      const group = stockRow.dataset.group;
      if (group) {
        showConfirm('stock-in-group', stockRow.dataset.code, stockRow.dataset.name, group);
      } else {
        showConfirm('stock', stockRow.dataset.code, stockRow.dataset.name);
      }
      return;
    }
    const groupRow = del.closest('.group-header');
    if (groupRow && groupRow.dataset.name) {
      showConfirm('group', null, groupRow.dataset.name);
      return;
    }
    return;
  }
  const stockRow = e.target.closest('.stock-row');
  if (stockRow) {
    openChart(stockRow.dataset.code, stockRow.dataset.name);
    return;
  }
  const row = e.target.closest('.group-header');
  if (!row) return;
  const idx = Number(row.dataset.idx);
  const key = idx >= currentGroups.length ? '__rest__' : currentGroups[idx].name;
  uiState.collapsed[key] = !uiState.collapsed[key];
  saveUIState();
  if (lastQuotes) render(lastQuotes);
});

// 删除确认条
const confirmBar = document.getElementById('confirmBar');
const confirmText = document.getElementById('confirmText');
let pendingDelete = null; // { type: 'stock'|'stock-in-group'|'group', code?, name?, group? }
function showConfirm(type, code, name, group) {
  pendingDelete = { type, code, name, group };
  if (type === 'group') {
    confirmText.textContent = `删除分组「${name}」？（组内不再属于其他组的股票将一并删除）`;
  } else if (type === 'stock-in-group') {
    confirmText.textContent = `从「${group}」移除 ${name}（${code}）？`;
  } else {
    confirmText.textContent = `删除 ${name}（${code}）？`;
  }
  confirmBar.style.display = 'flex';
}
function hideConfirm() {
  pendingDelete = null;
  confirmBar.style.display = 'none';
}
document.getElementById('confirmYes').addEventListener('click', () => {
  const p = pendingDelete;
  if (!p) return;
  hideConfirm();
  if (p.type === 'stock') {
    deleteStock(p.code);
  } else if (p.type === 'stock-in-group') {
    removeStockFromGroup(p.code, p.group);
  } else {
    deleteGroup(p.name);
  }
});
document.getElementById('confirmNo').addEventListener('click', hideConfirm);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (settingsPanelEl.classList.contains('show')) {
      closeSettingsPanel();
    } else if (alertPanelEl.style.display === 'block') {
      closeAlertPanel();
    } else if (helpPanelEl.style.display === 'block') {
      helpPanelEl.style.display = 'none';
      document.getElementById('list').style.display = '';
      if (lastQuotes) render(lastQuotes);
    } else if (chartCode) {
      closeChart();
    } else {
      hideConfirm();
    }
  }
});

function deleteStock(code) {
  writeLeekConfig((obj) => {
    obj.stocks = (obj.stocks || []).filter((c) => c !== code);
    obj.groupStocks = (obj.groupStocks || []).map((arr) =>
      (arr || []).filter((c) => c !== code)
    );
  }).then(() => tick());
}

function removeStockFromGroup(code, groupName) {
  writeLeekConfig((obj) => {
    const groups = obj.groups || [];
    const gi = groups.indexOf(groupName);
    if (gi < 0) return;
    const arrs = obj.groupStocks || [];
    arrs[gi] = (arrs[gi] || []).filter((c) => c !== code);
  }).then(() => tick());
}

function deleteGroup(name) {
  writeLeekConfig((obj) => {
    const groups = obj.groups || [];
    const gi = groups.indexOf(name);
    if (gi < 0) return;
    const arrs = obj.groupStocks || [];
    const codes = arrs[gi] || [];
    const inOtherGroups = new Set();
    arrs.forEach((arr, i) => {
      if (i !== gi) (arr || []).forEach((c) => inOtherGroups.add(c));
    });
    codes.forEach((c) => {
      if (!inOtherGroups.has(c)) {
        obj.stocks = (obj.stocks || []).filter((s) => s !== c);
      }
    });
    groups.splice(gi, 1);
    arrs.splice(gi, 1);
    obj.alerts = (obj.alerts || []).map((a) =>
      a.autoGroup === name ? { ...a, autoGroup: '' } : a
    );
    delete uiState.collapsed[name];
    saveUIState();
  }).then(() => tick());
}

// 排序开关：分组（平均涨跌幅）/个股（涨跌幅），默认顺序 ↔ 降序
const btnGroupSort = document.getElementById('btnGroupSort');
const btnStockSort = document.getElementById('btnStockSort');
function syncSortButtons() {
  btnGroupSort.classList.toggle('active', uiState.groupSort);
  btnStockSort.classList.toggle('active', uiState.stockSort);
}
function toggleSort(key) {
  uiState[key] = !uiState[key];
  saveUIState();
  syncSortButtons();
  if (lastQuotes) render(lastQuotes);
}
btnGroupSort.addEventListener('click', () => toggleSort('groupSort'));
btnStockSort.addEventListener('click', () => toggleSort('stockSort'));
syncSortButtons();

// 透明度：底部滑杆（滚轮不再参与，列表内滚轮为原生滚动）
document.getElementById('opacitySlider').addEventListener('input', (e) => {
  const value = Number(e.target.value);
  uiState.opacity = value;
  saveUIState();
  ipcRenderer.send('win-opacity', value / 100);
  const settingsOpacity = document.getElementById('settingsOpacity');
  if (settingsOpacity) {
    settingsOpacity.value = value;
    document.getElementById('settingsOpacityV').textContent = `${value}%`;
  }
});

// 滚轮：图表视图下缩放时间周期（分时缩到最近 N 分钟 / K线缩到最近 N 根，上滚放大/下滚缩小）
document.addEventListener('wheel', (e) => {
  if (!chartCode) return;
  const delta = e.deltaY > 0 ? 10 : -10;
  if (chartMode === 'minute') {
    minuteCount = Math.min(minuteMax, Math.max(10, minuteCount + delta));
    minuteOffset = Math.min(minuteOffset, Math.max(0, minuteMax - minuteCount));
  } else {
    klineCount = Math.min(klineMax, Math.max(10, klineCount + delta));
    klineOffset = Math.min(klineOffset, Math.max(0, klineMax - klineCount));
  }
  drawChart();
}, { passive: true });

// ---- 配置增删改（走主进程 IPC 写 userData/config.json，串行队列防并发写） ----
async function readConfigObj() {
  return await ipcRenderer.invoke('config-load');
}
let writeQueue = Promise.resolve();
function writeLeekConfig(mutator) {
  writeQueue = writeQueue.then(async () => {
    const obj = await readConfigObj();
    mutator(obj);
    await ipcRenderer.invoke('config-write', obj);
    cfg.stocks = obj.stocks || [];
    cfg.groups = obj.groups || [];
    cfg.groupStocks = obj.groupStocks || [];
    cfg.alerts = obj.alerts || [];
  });
  return writeQueue;
}

// ---- 添加面板（添加股票/添加分组共用输入行） ----
const addPanel = document.getElementById('addPanel');
const addInput = document.getElementById('addInput');
const addResults = document.getElementById('addResults');
let addMode = 'stock'; // 'stock' | 'group' | 'addToGroup'
let addTargetGroup = null; // addToGroup 模式的目标分组
let searchTimer = null;

function openAddPanel(mode, placeholder, targetGroup, initialValue) {
  addMode = mode;
  addTargetGroup = targetGroup || null;
  addInput.placeholder = placeholder;
  addInput.value = initialValue || '';
  addResults.innerHTML = '';
  addPanel.style.display = 'block';
  addInput.focus();
  if (initialValue) addInput.select();
}
function closeAddPanel() {
  addPanel.style.display = 'none';
  addInput.value = '';
  addResults.innerHTML = '';
}

const ALLOWED_MARKETS = new Set(['sh', 'sz', 'bj', 'hk']);
async function searchStocks(keyword) {
  // 搜索走主进程 IPC（renderer 的 XHR 受 CORS 限制，proxy.finance.qq.com 会 Network Error）
  const stockArr = await ipcRenderer.invoke('search-stocks', keyword);
  return stockArr
    .map((a) => ({
      // smartbox 的 a[1] 是裸代码（如 601288），必须拼上市场前缀（如 sh601288）才能用于行情接口
      code: String(a[0]).toLowerCase() + String(a[1]).toLowerCase(),
      name: a[2],
      market: String(a[0]).toLowerCase(),
    }))
    .filter((s) => ALLOWED_MARKETS.has(s.market));
}

function renderSearchResults(items) {
  if (!items.length) {
    addResults.innerHTML = '<div class="add-hint">无匹配结果</div>';
    return;
  }
  addResults.innerHTML = items
    .map(
      (s) =>
        `<div class="add-result" data-code="${s.code}"><span>${s.name}</span><span class="rcode">${s.code}</span></div>`
    )
    .join('');
}

addInput.addEventListener('input', () => {
  if (addMode === 'group' || addMode === 'renameGroup') return;
  const keyword = addInput.value.trim();
  clearTimeout(searchTimer);
  if (!keyword) {
    addResults.innerHTML = '';
    return;
  }
  searchTimer = setTimeout(async () => {
    try {
      const items = await searchStocks(keyword);
      renderSearchResults(items.slice(0, 8));
    } catch (err) {
      addResults.innerHTML = '<div class="add-hint">搜索失败</div>';
    }
  }, 300);
});

addInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeAddPanel();
  } else if (e.key === 'Enter' && addMode === 'group') {
    const name = addInput.value.trim();
    if (!name) return;
    writeLeekConfig((obj) => {
      const groups = obj.groups || [];
      if (!groups.includes(name)) {
        groups.push(name);
        obj.groups = groups;
        const arrs = obj.groupStocks || [];
        arrs.push([]);
        obj.groupStocks = arrs;
      }
    }).then(() => {
      closeAddPanel();
      tick();
    });
  } else if (e.key === 'Enter' && addMode === 'renameGroup') {
    const newName = addInput.value.trim();
    const oldName = addTargetGroup;
    if (!newName || !oldName || newName === oldName) return;
    writeLeekConfig((obj) => {
      const groups = obj.groups || [];
      const gi = groups.indexOf(oldName);
      if (gi < 0) return;
      groups[gi] = newName;
      obj.groups = groups;
      obj.alerts = (obj.alerts || []).map((a) =>
        a.autoGroup === oldName ? { ...a, autoGroup: newName } : a
      );
      // 同步折叠/置顶状态里的旧组名引用
      if (uiState.collapsed[oldName] !== undefined) {
        uiState.collapsed[newName] = uiState.collapsed[oldName];
        delete uiState.collapsed[oldName];
      }
      const pi = uiState.pinned.indexOf(oldName);
      if (pi >= 0) uiState.pinned[pi] = newName;
      saveUIState();
    }).then(() => {
      closeAddPanel();
      tick();
    });
  }
});

addResults.addEventListener('click', (e) => {
  const item = e.target.closest('.add-result');
  if (!item || !item.dataset.code) return;
  const code = item.dataset.code;
  if (addMode === 'addToGroup') {
    const groupName = addTargetGroup;
    writeLeekConfig((obj) => {
      const groups = obj.groups || [];
      const gi = groups.indexOf(groupName);
      if (gi < 0) return;
      const arrs = obj.groupStocks || [];
      const arr = arrs[gi] || [];
      if (!arr.includes(code)) {
        arrs[gi] = [...arr, code];
        obj.groupStocks = arrs;
      }
      const stocks = obj.stocks || [];
      if (!stocks.includes(code)) {
        stocks.push(code);
        obj.stocks = stocks;
      }
    }).then(() => {
      closeAddPanel();
      tick();
    });
    return;
  }
  writeLeekConfig((obj) => {
    const stocks = obj.stocks || [];
    if (!stocks.includes(code)) {
      stocks.push(code);
      obj.stocks = stocks;
    }
  }).then(() => {
    closeAddPanel();
    tick();
  });
});

// ---- 标题栏按钮：添加股票 / 添加分组 ----
document.getElementById('btnAddStock').addEventListener('click', () => openAddPanel('stock', '输入股票名称/代码搜索'));
document.getElementById('btnAddGroup').addEventListener('click', () => openAddPanel('group', '输入分组名称，回车创建'));

// 黑白/彩色模式切换（整窗灰度）
const btnBw = document.getElementById('btnBw');
function syncBw() {
  document.body.classList.toggle('bw', uiState.bw);
  btnBw.classList.toggle('active', uiState.bw);
}
btnBw.addEventListener('click', () => {
  uiState.bw = !uiState.bw;
  saveUIState();
  syncBw();
});
syncBw();

// ---- 使用帮助面板 ----
const helpPanelEl = document.getElementById('helpPanel');
document.getElementById('btnHelp').addEventListener('click', () => {
  const show = helpPanelEl.style.display !== 'block';
  helpPanelEl.style.display = show ? 'block' : 'none';
  document.getElementById('list').style.display = show ? 'none' : '';
  if (!show && lastQuotes) render(lastQuotes);
});

// ---- 分时缩略图设置面板（仅高度；宽度自动占用剩余空间） ----
const settingsPanelEl = document.getElementById('settingsPanel');
let settingsReturnChart = false;
function syncSparkSettings() {
  document.getElementById('settingsSparkH').value = uiState.sparkH;
  document.getElementById('settingsSparkHV').textContent = `${(uiState.sparkH / SPARK_BASE_HEIGHT).toFixed(1)}×`;
  document.getElementById('settingsUpColor').value = uiState.upColor;
  document.getElementById('settingsUpColorV').textContent = uiState.upColor;
  document.getElementById('settingsDownColor').value = uiState.downColor;
  document.getElementById('settingsDownColorV').textContent = uiState.downColor;
}
function syncSettingsHotkey(status) {
  const select = document.getElementById('settingsHotkey');
  const state = document.getElementById('settingsHotkeyStatus');
  if (!status) return;
  select.value = status.configured || 'alt+q';
  state.textContent = status.registered ? `${status.active} 已注册` : '当前快捷键未注册';
  state.className = status.registered ? 'ok' : 'error';
}
function openSettingsPanel() {
  settingsReturnChart = !!chartCode;
  settingsPanelEl.classList.add('show');
  document.getElementById('list').style.display = 'none';
  document.getElementById('addPanel').style.display = 'none';
  document.getElementById('alertPanel').style.display = 'none';
  document.getElementById('helpPanel').style.display = 'none';
  document.getElementById('confirmBar').style.display = 'none';
  if (settingsReturnChart) chartView.classList.remove('show');
  document.getElementById('settingsOpacity').value = document.getElementById('opacitySlider').value;
  document.getElementById('settingsOpacityV').textContent = `${document.getElementById('settingsOpacity').value}%`;
  document.getElementById('settingsBw').checked = uiState.bw;
  document.getElementById('settingsGroupSort').checked = uiState.groupSort;
  document.getElementById('settingsStockSort').checked = uiState.stockSort;
  syncSparkSettings();
  syncSortButtons();
  setChartSettingsForm(getChartSettings());
  document.getElementById('chartSettings').classList.add('show');
  ipcRenderer.invoke('hotkey-status').then(syncSettingsHotkey).catch(() => {});
}
function closeSettingsPanel() {
  settingsPanelEl.classList.remove('show');
  document.getElementById('chartSettings').classList.remove('show');
  if (settingsReturnChart && chartCode) chartView.classList.add('show');
  else document.getElementById('list').style.display = '';
  settingsReturnChart = false;
  if (lastQuotes) render(lastQuotes);
}
document.getElementById('btnSparkSet').addEventListener('click', () => {
  openSettingsPanel();
});
document.getElementById('settingsSparkH').addEventListener('input', (e) => {
  uiState.sparkH = Math.max(SPARK_MIN_HEIGHT, Math.min(SPARK_MAX_HEIGHT, parseInt(e.target.value, 10) || SPARK_BASE_HEIGHT));
  document.getElementById('settingsSparkHV').textContent = `${(uiState.sparkH / SPARK_BASE_HEIGHT).toFixed(1)}×`;
  saveUIState();
  if (lastQuotes) render(lastQuotes);
});
document.getElementById('settingsOpacity').addEventListener('input', (e) => {
  const value = Number(e.target.value);
  uiState.opacity = value;
  saveUIState();
  document.getElementById('opacitySlider').value = value;
  document.getElementById('settingsOpacityV').textContent = `${value}%`;
  ipcRenderer.send('win-opacity', value / 100);
});
document.getElementById('settingsBw').addEventListener('change', (e) => {
  uiState.bw = e.target.checked;
  saveUIState();
  syncBw();
});
document.getElementById('settingsGroupSort').addEventListener('change', (e) => {
  uiState.groupSort = e.target.checked;
  saveUIState();
  syncSortButtons();
  if (lastQuotes) render(lastQuotes);
});
document.getElementById('settingsStockSort').addEventListener('change', (e) => {
  uiState.stockSort = e.target.checked;
  saveUIState();
  syncSortButtons();
  if (lastQuotes) render(lastQuotes);
});
document.getElementById('settingsHotkeyApply').addEventListener('click', () => {
  ipcRenderer.invoke('hotkey-set', document.getElementById('settingsHotkey').value)
    .then(syncSettingsHotkey).catch(() => {});
});
document.getElementById('settingsClose').addEventListener('click', closeSettingsPanel);

ipcRenderer.on('set-spark-height', (_event, height) => {
  uiState.sparkH = Math.max(SPARK_MIN_HEIGHT, Math.min(SPARK_MAX_HEIGHT, parseInt(height, 10) || SPARK_BASE_HEIGHT));
  syncSparkSettings();
  saveUIState();
  if (lastQuotes) render(lastQuotes);
});

ipcRenderer.on('open-settings', () => openSettingsPanel());

// ---- 股价预警配置面板（按个股） ----
const alertPanelEl = document.getElementById('alertPanel');
const alertTypeEl = document.getElementById('alertType');
let alertCode = null;
let alertReturnChart = false;
function alertFormToObj() {
  const type = alertTypeEl.value;
  return {
    code: alertCode,
    type,
    maN: parseInt(document.getElementById('alertMaN').value, 10) || 5,
    maM: parseInt(document.getElementById('alertMaM').value, 10) || 10,
    value: parseFloat(document.getElementById('alertValue').value),
  };
}
function syncAlertFields() {
  const type = alertTypeEl.value;
  document.getElementById('alertMaRow').style.display = (type === 'cross_ma_up' || type === 'cross_ma_down' || type === 'ma_cross_up' || type === 'ma_cross_down') ? 'flex' : 'none';
  document.getElementById('alertMaMRow').style.display = (type === 'ma_cross_up' || type === 'ma_cross_down') ? 'flex' : 'none';
  document.getElementById('alertValueRow').style.display = (type === 'cross_value_up' || type === 'cross_value_down') ? 'flex' : 'none';
}
function renderAlertList() {
  const listEl = document.getElementById('alertList');
  const mine = (cfg.alerts || []).filter((a) => a.code === alertCode);
  if (!mine.length) {
    listEl.innerHTML = '<div style="color:#6a6a6a;margin-top:4px;">暂无预警</div>';
    return;
  }
  listEl.innerHTML = mine
    .map(
      (a, i) =>
        `<div class="alert-item"><span>${alertLabel(a)}</span><span class="del" data-i="${i}">✕</span></div>`
    )
    .join('');
  listEl.querySelectorAll('.del').forEach((d) => {
    d.addEventListener('click', () => {
      const al = mine[Number(d.dataset.i)];
      deleteAlert(al);
    });
  });
}
function openAlertPanel(code, name, initialValue) {
  alertCode = code;
  alertReturnChart = !!chartCode;
  document.getElementById('alertStockName').textContent = `${name} ${code}`;
  alertTypeEl.value = 'cross_ma_up';
  document.getElementById('alertValue').value = initialValue == null ? '' : Number(initialValue).toFixed(3);
  syncAlertFields();
  renderAlertList();
  alertPanelEl.style.display = 'block';
  document.getElementById('list').style.display = 'none';
  if (alertReturnChart) chartView.classList.remove('show');
}
function closeAlertPanel() {
  alertPanelEl.style.display = 'none';
  if (alertReturnChart && chartCode) chartView.classList.add('show');
  else document.getElementById('list').style.display = '';
  alertCode = null;
  alertReturnChart = false;
  if (lastQuotes) render(lastQuotes);
}
document.getElementById('alertClose').addEventListener('click', closeAlertPanel);
alertTypeEl.addEventListener('change', syncAlertFields);
document.getElementById('alertSave').addEventListener('click', () => {
  const al = alertFormToObj();
  if (!al.code) return;
  writeLeekConfig((obj) => {
    const arr = obj.alerts || [];
    const dup = arr.some(
      (a) => a.code === al.code && a.type === al.type && a.maN === al.maN && a.maM === al.maM && a.value === al.value
    );
    if (!dup) {
      arr.push(al);
      obj.alerts = arr;
    }
  }).then(() => {
    alertPrev.clear();
    alertSatisfied.clear();
    alertBoardTouched.clear();
    alertGroupSyncKey = '';
    renderAlertList();
  });
});
document.getElementById('alertDel').addEventListener('click', () => {
  const al = alertFormToObj();
  if (!al.code) return;
  deleteAlert(al);
});

document.getElementById('chartAlert').addEventListener('click', () => {
  if (!chartCode) return;
  let value;
  if (chartHover && lastGeom) value = lastGeom.valueOfY(chartHover.y);
  else if (lastQuotes) {
    const q = lastQuotes.find((x) => x.code === chartCode);
    if (q) value = q.price;
  }
  openAlertPanel(chartCode, chartName, value);
});
function deleteAlert(al) {
  writeLeekConfig((obj) => {
    obj.alerts = (obj.alerts || []).filter(
      (a) => !(a.code === al.code && a.type === al.type && a.maN === al.maN && a.maM === al.maM && a.value === al.value)
    );
  }).then(() => {
    alertPrev.clear();
    alertSatisfied.clear();
    alertBoardTouched.clear();
    alertGroupSyncKey = '';
    alertTriggered.clear();
    renderAlertList();
    if (lastQuotes) render(lastQuotes);
  });
}

// ---- 图表视图（分时/日K/周K/月K） ----
const chartView = document.getElementById('chartView');
const chartCanvas = document.getElementById('chartCanvas');
const chartTitleEl = document.getElementById('chartTitle');
const chartLegendEl = document.getElementById('chartLegend');
const chartInfoEl = document.getElementById('chartInfo');
let chartCode = null;
let chartName = '';
let chartMode = 'minute';
let klineCount = 220; // K线默认显示根数（最新 N 根）
let klineMax = 220; // 当前数据最大根数
let minuteCount = 0; // 分时显示点数（0=全部），滚轮缩放
let minuteMax = 0; // 分时当前数据总点数
let minuteOffset = 0; // 分时平移：距最新数据的偏移点数（0=最新）
let klineOffset = 0; // K线平移：距最新数据的偏移根数（0=最新）
let dragState = null; // 拖拽平移状态 { startX, minuteOffset, klineOffset }
let lastChartData = null; // 最近一次拉取的图表数据（供十字坐标重绘）
let lastGeom = null; // 最近一次绘制用到的几何信息（toX/toY/坐标域等）
let chartHover = null; // { x, y } 鼠标位置（画布 CSS 像素）
const chartCache = new Map(); // `${code}:${mode}` -> { time, data }

const MINUTE_K_PERIODS = new Set(['m1', 'm5', 'm15', 'm60', 'm120']);
let C_UP = DEFAULT_UP_COLOR; // 涨色
let C_DOWN = DEFAULT_DOWN_COLOR; // 跌色
const C_AVG = '#e8e8e8'; // 均价线=白（与涨色区分）
const C_GRID = 'rgba(255,255,255,0.10)';
const C_TEXT = '#b8b8b8';
const C_MA5 = '#ff9f43';
const C_MA10 = '#4dd0e1';
const C_MA20 = '#c88fff';

function applyTradeColors() {
  C_UP = normalizeColor(uiState.upColor, DEFAULT_UP_COLOR);
  C_DOWN = normalizeColor(uiState.downColor, DEFAULT_DOWN_COLOR);
  uiState.upColor = C_UP;
  uiState.downColor = C_DOWN;
  document.documentElement.style.setProperty('--up-color', C_UP);
  document.documentElement.style.setProperty('--down-color', C_DOWN);
  const upInput = document.getElementById('settingsUpColor');
  const downInput = document.getElementById('settingsDownColor');
  if (upInput) upInput.value = C_UP;
  if (downInput) downInput.value = C_DOWN;
  const upValue = document.getElementById('settingsUpColorV');
  const downValue = document.getElementById('settingsDownColorV');
  if (upValue) upValue.textContent = C_UP;
  if (downValue) downValue.textContent = C_DOWN;
}
document.getElementById('settingsUpColor').addEventListener('input', (e) => {
  uiState.upColor = normalizeColor(e.target.value, DEFAULT_UP_COLOR);
  applyTradeColors();
  saveUIState();
  if (lastQuotes) render(lastQuotes);
  if (chartCode && lastChartData) renderChart();
});
document.getElementById('settingsDownColor').addEventListener('input', (e) => {
  uiState.downColor = normalizeColor(e.target.value, DEFAULT_DOWN_COLOR);
  applyTradeColors();
  saveUIState();
  if (lastQuotes) render(lastQuotes);
  if (chartCode && lastChartData) renderChart();
});
applyTradeColors();
const DEFAULT_CHART_SETTINGS = {
  maPeriods: [5, 10, 20],
  macd: { fast: 12, slow: 26, signal: 9 },
  kdj: { period: 9, k: 3, d: 3 },
  subcharts: ['volume', 'macd'],
};
const CHART_SUBCHART_TYPES = new Set(['volume', 'macd', 'kdj']);

function getChartSettings() {
  const chart = uiState.chart || DEFAULT_CHART_SETTINGS;
  const maPeriods = (chart.maPeriods || DEFAULT_CHART_SETTINGS.maPeriods).map((value, i) => {
    const fallback = DEFAULT_CHART_SETTINGS.maPeriods[i];
    return Math.max(2, Math.min(250, Math.round(Number(value) || fallback)));
  });
  const macd = chart.macd || DEFAULT_CHART_SETTINGS.macd;
  const fast = Math.max(2, Math.min(120, Math.round(Number(macd.fast) || 12)));
  const slow = Math.max(fast + 1, Math.min(250, Math.round(Number(macd.slow) || 26)));
  const signal = Math.max(2, Math.min(120, Math.round(Number(macd.signal) || 9)));
  const kdj = chart.kdj || DEFAULT_CHART_SETTINGS.kdj;
  const subcharts = (chart.subcharts || DEFAULT_CHART_SETTINGS.subcharts)
    .filter((type) => CHART_SUBCHART_TYPES.has(type))
    .slice(0, 3);
  return {
    maPeriods,
    macd: { fast, slow, signal },
    kdj: {
      period: Math.max(2, Math.min(120, Math.round(Number(kdj.period) || 9))),
      k: Math.max(1, Math.min(30, Math.round(Number(kdj.k) || 3))),
      d: Math.max(1, Math.min(30, Math.round(Number(kdj.d) || 3))),
    },
    subcharts,
  };
}

function setChartSettingsForm(settings) {
  const values = {
    chartMa1: settings.maPeriods[0], chartMa2: settings.maPeriods[1], chartMa3: settings.maPeriods[2],
    chartMacdFast: settings.macd.fast, chartMacdSlow: settings.macd.slow, chartMacdSignal: settings.macd.signal,
    chartKdjPeriod: settings.kdj.period, chartKdjK: settings.kdj.k, chartKdjD: settings.kdj.d,
    chartSubchartCount: settings.subcharts.length,
  };
  Object.entries(values).forEach(([id, value]) => { document.getElementById(id).value = value; });
  for (let i = 0; i < 3; i++) {
    document.getElementById(`chartSubchart${i + 1}`).value = settings.subcharts[i] || 'volume';
  }
}

function readChartSettingsForm() {
  const subchartCount = Math.max(0, Math.min(3, Math.round(Number(document.getElementById('chartSubchartCount').value) || 0)));
  return {
    maPeriods: [
      document.getElementById('chartMa1').value,
      document.getElementById('chartMa2').value,
      document.getElementById('chartMa3').value,
    ],
    macd: {
      fast: document.getElementById('chartMacdFast').value,
      slow: document.getElementById('chartMacdSlow').value,
      signal: document.getElementById('chartMacdSignal').value,
    },
    kdj: {
      period: document.getElementById('chartKdjPeriod').value,
      k: document.getElementById('chartKdjK').value,
      d: document.getElementById('chartKdjD').value,
    },
    subcharts: Array.from({ length: subchartCount }, (_, i) => document.getElementById(`chartSubchart${i + 1}`).value),
  };
}

function applyChartSettings(settings) {
  uiState.chart = settings;
  uiState.chart = getChartSettings();
  saveUIState();
  if (chartCode && chartMode !== 'minute') renderChart();
}

async function fetchChartData(code, mode) {
  const key = `${code}:${mode}`;
  const cached = chartCache.get(key);
  // 缓存保鲜：分时 5s、1分钟K 15s、5/15分钟K 30s、其余 60s
  const ttl =
    mode === 'minute' ? POLL_INTERVAL :
    mode === 'm1' ? 15000 :
    mode === 'm5' || mode === 'm15' ? 30000 : 60000;
  if (cached && Date.now() - cached.time < ttl) {
    return cached.data;
  }
  let data = null;
  if (mode === 'minute') {
    // 分时走主进程 IPC（web.ifzq.gtimg.cn 的 minute 端点已下线返回 501，主进程用 ifzq.gtimg.cn）
    const raw = await ipcRenderer.invoke('fetch-minute', [code]);
    const body = raw[code];
    const stock = body && body.data && body.data[code];
    const list = (stock && stock.data && stock.data.data) || [];
    const qt = (stock && stock.qt && stock.qt[code]) || [];
    const prevClose = parseFloat(qt[4]);
    const points = [];
    list.forEach((line) => {
      const parts = String(line).split(/\s+/);
      if (parts.length >= 2) {
        const price = parseFloat(parts[1]);
        if (!isNaN(price)) {
          points.push({
            time: parts[0],
            price,
            volume: parseFloat(parts[2]) || 0,
            amount: parseFloat(parts[3]) || 0,
          });
        }
      }
    });
    data = { prevClose, points, dec: points.length ? priceDec(list[points.length - 1].split(/\s+/)[1]) : 2 };
  } else if (MINUTE_K_PERIODS.has(mode)) {
    // 分钟K线走 mkline 端点（最多 320 根，主进程 IPC）
    const body = await ipcRenderer.invoke('fetch-mkline', { code, period: mode });
    const stock = body && body.data && body.data[code];
    const rows = (stock && (stock[mode] || stock[`qfq${mode}`])) || [];
    data = rows
      .map((r) => ({
        date: r[0],
        open: parseFloat(r[1]),
        close: parseFloat(r[2]),
        high: parseFloat(r[3]),
        low: parseFloat(r[4]),
        volume: parseFloat(r[5]) || 0,
      }))
      .filter((k) => !isNaN(k.close) && k.close > 0);
    data.dec = rows.length ? priceDec(rows[rows.length - 1][2]) : 2;
  } else {
    // 日/周/月K线（前复权，主进程 IPC）
    const body = await ipcRenderer.invoke('fetch-kline', { code, period: mode });
    const stock = body && body.data && body.data[code];
    const rows = (stock && (stock[`qfq${mode}`] || stock[mode])) || [];
    data = rows
      .map((r) => ({
        date: r[0],
        open: parseFloat(r[1]),
        close: parseFloat(r[2]),
        high: parseFloat(r[3]),
        low: parseFloat(r[4]),
        volume: parseFloat(r[5]) || 0,
      }))
      .filter((k) => !isNaN(k.close) && k.close > 0);
    data.dec = rows.length ? priceDec(rows[rows.length - 1][2]) : 2;
  }
  chartCache.set(key, { time: Date.now(), data });
  return data;
}

function setupCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const rect = chartCanvas.getBoundingClientRect();
  chartCanvas.width = Math.max(1, Math.round(rect.width * dpr));
  chartCanvas.height = Math.max(1, Math.round(rect.height * dpr));
  const ctx = chartCanvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, rect.width, rect.height);
  ctx.font = '10px "Microsoft YaHei", sans-serif';
  return { ctx, w: rect.width, h: rect.height };
}

/** 分时均价线系数：腾讯分钟成交额/量为累计值，均价=累计额/累计量（A股量单位为手需除100） */
function calcLotFactor(points) {
  const last = points[points.length - 1];
  if (!last || !last.volume || !last.amount) return 0;
  const raw = last.amount / last.volume;
  if (Math.abs(raw / last.price - 1) <= 0.3) return 1;
  if (Math.abs(raw / 100 / last.price - 1) <= 0.3) return 100;
  return 0;
}

function drawMinute(ctx, w, h, data, total, prevVol, dec) {
  const { prevClose, points } = data;
  const padL = 10;
  const padR = 10;
  const padT = 10;
  const volH = Math.round(h * 0.18);
  const chartH = h - padT - volH - 22;
  const midY = padT + chartH / 2;
  const pcts = points.map((p) => (p.price / prevClose - 1) * 100);
  const maxAbs = Math.max(...pcts.map((v) => Math.abs(v)), 0.5);
  const scale = chartH / 2 / maxAbs;
  const toX = (i) => padL + (i / Math.max(points.length - 1, 1)) * (w - padL - padR);
  const toY = (pct) => midY - pct * scale;

  ctx.strokeStyle = C_GRID;
  ctx.lineWidth = 1;
  [midY, midY - chartH / 4, midY + chartH / 4].forEach((y) => {
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
  });

  // 均价线（黄色）
  const lotFactor = calcLotFactor(points);
  const avgPcts = new Array(points.length).fill(null);
  if (lotFactor) {
    ctx.strokeStyle = C_AVG;
    ctx.lineWidth = 1;
    ctx.beginPath();
    let started = false;
    points.forEach((p, i) => {
      if (!p.volume || !p.amount) return;
      const avgPct = (p.amount / p.volume / lotFactor / prevClose - 1) * 100;
      avgPcts[i] = avgPct;
      if (!started) {
        ctx.moveTo(toX(i), toY(avgPct));
        started = true;
      } else {
        ctx.lineTo(toX(i), toY(avgPct));
      }
    });
    ctx.stroke();
  }

  // 价格折线（按段涨跌着色）
  ctx.lineWidth = 1.4;
  for (let i = 0; i < points.length - 1; i++) {
    ctx.strokeStyle = pcts[i + 1] >= pcts[i] ? C_UP : C_DOWN;
    ctx.beginPath();
    ctx.moveTo(toX(i), toY(pcts[i]));
    ctx.lineTo(toX(i + 1), toY(pcts[i + 1]));
    ctx.stroke();
  }
  const lastPct = pcts[pcts.length - 1];
  ctx.fillStyle = lastPct >= 0 ? C_UP : C_DOWN;
  ctx.beginPath();
  ctx.arc(toX(points.length - 1), toY(lastPct), 2.2, 0, Math.PI * 2);
  ctx.fill();

  // 左侧标注 MAX/MIN/0
  ctx.fillStyle = C_TEXT;
  const maxPct = Math.max(...pcts);
  const minPct = Math.min(...pcts);
  ctx.fillText(`MAX ${maxPct >= 0 ? '+' : ''}${maxPct.toFixed(2)}%`, padL, Math.max(8, toY(maxPct) - 4));
  ctx.fillText(`MIN ${minPct >= 0 ? '+' : ''}${minPct.toFixed(2)}%`, padL, Math.min(h - volH - 12, toY(minPct) + 10));
  ctx.fillText('0', padL, Math.min(h - volH - 12, midY + 10));

  // 分时量柱（差分，黄涨蓝跌）
  const volBase = h - 18;
  const vols = [];
  let prev = prevVol || 0;
  points.forEach((p) => {
    const v = p.volume - prev;
    prev = p.volume;
    vols.push(Math.max(v, 0));
  });
  const volMax = Math.max(...vols, 1);
  points.forEach((p, i) => {
    if (vols[i] <= 0) return;
    const barH = Math.max(1, (vols[i] / volMax) * volH);
    ctx.fillStyle = i === 0 ? (pcts[i] >= 0 ? C_UP : C_DOWN) : (pcts[i] >= pcts[i - 1] ? C_UP : C_DOWN);
    ctx.globalAlpha = 0.75;
    ctx.fillRect(toX(i) - 0.5, volBase - barH, 2, barH);
    ctx.globalAlpha = 1;
  });

  // 时间轴：首/中/末
  ctx.fillStyle = C_TEXT;
  const mid = Math.floor(points.length / 2);
  [0, mid, points.length - 1].forEach((i) => {
    const t = points[i].time;
    ctx.fillText(`${t.slice(0, 2)}:${t.slice(2, 4)}`, toX(i) - 12, h - 6);
  });

  chartLegendEl.textContent = `显示 ${points.length}/${total} · 昨收 ${fmtPrice(prevClose, dec)}  现价 ${fmtPrice(points[points.length - 1].price, dec)}  ${lastPct >= 0 ? '+' : ''}${lastPct.toFixed(2)}%`;

  lastGeom = {
    mode: 'minute',
    n: points.length,
    padL,
    padR,
    padT,
    chartH,
    volBase,
    prevClose,
    dec,
    pcts,
    avgPcts,
    toX,
    valueOfY: (y) => prevClose * (1 + (midY - y) / scale / 100),
    infoLines: (i) => {
      const p = points[i];
      const pct = (p.price / prevClose - 1) * 100;
      const t = p.time;
      const v = vols[i] || 0;
      const fmt = (x) => (x >= 10000 ? `${(x / 10000).toFixed(1)}万` : String(x));
      return [
        `${t.slice(0, 2)}:${t.slice(2, 4)}  价 ${fmtPrice(p.price, dec)}  ${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`,
        `量 ${fmt(v)}`,
      ];
    },
  };
}

function emaSeries(values, period) {
  const alpha = 2 / (period + 1);
  let previous = null;
  return values.map((value) => {
    if (!Number.isFinite(value)) return NaN;
    previous = previous == null ? value : previous + alpha * (value - previous);
    return previous;
  });
}

function movingAverageSeries(values, period) {
  const result = [];
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    result.push(sum / Math.min(i + 1, period));
  }
  return result;
}

function calculateKlineIndicators(bars, settings) {
  const closes = bars.map((b) => b.close);
  const ma = settings.maPeriods.map((period) => movingAverageSeries(closes, period));
  const fast = emaSeries(closes, settings.macd.fast);
  const slow = emaSeries(closes, settings.macd.slow);
  const dif = fast.map((value, i) => value - slow[i]);
  const dea = emaSeries(dif, settings.macd.signal);
  const hist = dif.map((value, i) => (value - dea[i]) * 2);

  const k = [];
  const d = [];
  const j = [];
  let previousK = 50;
  let previousD = 50;
  for (let i = 0; i < bars.length; i++) {
    const start = Math.max(0, i - settings.kdj.period + 1);
    const window = bars.slice(start, i + 1);
    const high = Math.max(...window.map((b) => b.high));
    const low = Math.min(...window.map((b) => b.low));
    const rsv = high === low ? 50 : ((bars[i].close - low) / (high - low)) * 100;
    previousK = ((settings.kdj.k - 1) * previousK + rsv) / settings.kdj.k;
    previousD = ((settings.kdj.d - 1) * previousD + previousK) / settings.kdj.d;
    k.push(previousK);
    d.push(previousD);
    j.push(3 * previousK - 2 * previousD);
  }
  return { ma, macd: { dif, dea, hist }, kdj: { k, d, j } };
}

function drawPanelFrame(ctx, x, y, width, height, title) {
  ctx.strokeStyle = C_GRID;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + width, y);
  ctx.stroke();
  ctx.fillStyle = C_TEXT;
  ctx.fillText(title, x + 2, y + 11);
  return { top: y + 14, bottom: y + height - 2 };
}

function drawSeries(ctx, series, toX, toY, color, lineWidth = 1) {
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  let started = false;
  series.forEach((value, i) => {
    if (!Number.isFinite(value)) return;
    if (!started) {
      ctx.moveTo(toX(i), toY(value));
      started = true;
    } else {
      ctx.lineTo(toX(i), toY(value));
    }
  });
  ctx.stroke();
}

function getTradingSessionProgress(code, now = new Date()) {
  const prefix = String(code || '').slice(0, 2).toLowerCase();
  const minute = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;
  if (prefix === 'hk') {
    if (minute < 9 * 60 + 30) return { elapsed: 0, total: 330 };
    if (minute < 12 * 60) return { elapsed: minute - (9 * 60 + 30), total: 330 };
    if (minute < 13 * 60) return { elapsed: 150, total: 330 };
    if (minute < 16 * 60) return { elapsed: 150 + minute - (13 * 60), total: 330 };
    return { elapsed: 330, total: 330 };
  }
  if (!['sh', 'sz', 'bj'].includes(prefix)) return null;
  if (minute < 9 * 60 + 30) return { elapsed: 0, total: 240 };
  if (minute < 11 * 60 + 30) return { elapsed: minute - (9 * 60 + 30), total: 240 };
  if (minute < 13 * 60) return { elapsed: 120, total: 240 };
  if (minute < 15 * 60) return { elapsed: 120 + minute - (13 * 60), total: 240 };
  return { elapsed: 240, total: 240 };
}

function getVirtualDailyVolume(bar, mode, code, now = new Date()) {
  if (mode !== 'day' || !bar || !bar.date || Number(bar.volume) <= 0) return null;
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  if (String(bar.date).slice(0, 10) !== today) return null;
  const session = getTradingSessionProgress(code, now);
  if (!session || session.elapsed <= 0 || session.elapsed >= session.total) return null;
  return Number(bar.volume) * session.total / session.elapsed;
}

function drawSubchart(ctx, type, bars, indicators, x, y, width, height, toX, bw, virtualVolumes) {
  const title = type === 'macd' ? 'MACD' : type === 'kdj' ? 'KDJ' : 'VOL 实/虚';
  const frame = drawPanelFrame(ctx, x, y, width, height, title);
  const top = frame.top;
  const bottom = frame.bottom;
  const innerH = Math.max(bottom - top, 1);
  if (type === 'volume') {
    const maxVolume = Math.max(...bars.map((b) => b.volume), ...virtualVolumes.filter((v) => Number.isFinite(v)), 1);
    const barWidth = Math.max(bw * 0.64, 2);
    bars.forEach((bar, i) => {
      const barH = Math.max(1, (bar.volume / maxVolume) * (innerH - 3));
      ctx.fillStyle = bar.close >= bar.open ? C_UP : C_DOWN;
      ctx.globalAlpha = 0.7;
      ctx.fillRect(toX(i) - barWidth / 2, bottom - barH, barWidth, barH);
      ctx.globalAlpha = 1;
    });
    const virtualIndex = virtualVolumes.findIndex((value) => Number.isFinite(value));
    if (virtualIndex >= 0) {
      const virtualH = Math.max(1, (virtualVolumes[virtualIndex] / maxVolume) * (innerH - 3));
      ctx.save();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 2]);
      ctx.strokeRect(
        toX(virtualIndex) - barWidth / 2 + 0.5,
        bottom - virtualH + 0.5,
        Math.max(barWidth - 1, 1),
        Math.max(virtualH - 1, 1),
      );
      ctx.restore();
      ctx.fillStyle = '#ffffff';
      ctx.fillText('白框=预测', x + 58, y + 11);
    }
    return;
  }
  if (type === 'macd') {
    const values = indicators.macd.dif.concat(indicators.macd.dea, indicators.macd.hist);
    const maxAbs = Math.max(...values.map((v) => Math.abs(v)), 1e-8);
    const toY = (value) => top + (1 - (value + maxAbs) / (2 * maxAbs)) * innerH;
    const zeroY = toY(0);
    ctx.strokeStyle = C_GRID;
    ctx.beginPath();
    ctx.moveTo(x, zeroY);
    ctx.lineTo(x + width, zeroY);
    ctx.stroke();
    indicators.macd.hist.forEach((value, i) => {
      const y0 = zeroY;
      const y1 = toY(value);
      ctx.fillStyle = value >= 0 ? C_UP : C_DOWN;
      ctx.globalAlpha = 0.7;
      ctx.fillRect(toX(i) - Math.max(bw * 0.28, 1), Math.min(y0, y1), Math.max(bw * 0.56, 2), Math.max(Math.abs(y1 - y0), 1));
      ctx.globalAlpha = 1;
    });
    drawSeries(ctx, indicators.macd.dif, toX, toY, C_MA5, 1);
    drawSeries(ctx, indicators.macd.dea, toX, toY, C_MA10, 1);
    ctx.fillStyle = C_TEXT;
    ctx.fillText(maxAbs.toFixed(2), x + 2, top + 9);
    ctx.fillText((-maxAbs).toFixed(2), x + 2, bottom);
    return;
  }
  const toY = (value) => top + (1 - value / 100) * innerH;
  ctx.strokeStyle = C_GRID;
  [0, 50, 100].forEach((value) => {
    const lineY = toY(value);
    ctx.beginPath();
    ctx.moveTo(x, lineY);
    ctx.lineTo(x + width, lineY);
    ctx.stroke();
  });
  drawSeries(ctx, indicators.kdj.k, toX, toY, C_MA5, 1);
  drawSeries(ctx, indicators.kdj.d, toX, toY, C_MA10, 1);
  drawSeries(ctx, indicators.kdj.j, toX, toY, C_MA20, 1);
  ctx.fillStyle = C_TEXT;
  ctx.fillText('100', x + 2, top + 9);
  ctx.fillText('0', x + 2, bottom);
}

function drawKline(ctx, w, h, bars, mode, total, dec, indicators, settings) {
  const padL = 10;
  const padR = 10;
  const padT = 10;
  const axisH = 24;
  const gap = 5;
  const n = bars.length;
  if (!n) return;
  const bw = (w - padL - padR) / n;
  const subcharts = settings.subcharts.slice(0, 3);
  const available = Math.max(80, h - padT - axisH);
  const subH = subcharts.length ? Math.max(48, Math.min(88, Math.floor(available / (subcharts.length + 3)))) : 0;
  const chartH = Math.max(70, available - subcharts.length * (subH + gap));
  const plotBottom = padT + chartH + subcharts.length * (subH + gap);
  const maxP = Math.max(...bars.map((b) => b.high));
  const minP = Math.min(...bars.map((b) => b.low));
  const virtualVolumes = bars.map((bar, i) => i === n - 1 ? getVirtualDailyVolume(bar, mode, chartCode) : null);
  const toX = (i) => padL + (i + 0.5) * bw;
  const toY = (p) => padT + (1 - (p - minP) / Math.max(maxP - minP, 1e-9)) * chartH;

  ctx.strokeStyle = C_GRID;
  ctx.lineWidth = 1;
  for (let g = 0; g <= 4; g++) {
    const y = padT + (g / 4) * chartH;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
  }

  const maColors = [C_MA5, C_MA10, C_MA20];
  settings.maPeriods.forEach((period, index) => {
    drawSeries(ctx, indicators.ma[index], toX, toY, maColors[index], 1);
  });

  bars.forEach((bar, i) => {
    const x = toX(i);
    const color = bar.close >= bar.open ? C_UP : C_DOWN;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, toY(bar.high));
    ctx.lineTo(x, toY(bar.low));
    ctx.stroke();
    const yO = toY(bar.open);
    const yC = toY(bar.close);
    ctx.fillStyle = color;
    ctx.fillRect(x - Math.max(bw * 0.32, 1), Math.min(yO, yC), Math.max(bw * 0.64, 2), Math.max(Math.abs(yC - yO), 1));
  });

  subcharts.forEach((type, index) => {
    const y = padT + chartH + gap + index * (subH + gap);
    drawSubchart(ctx, type, bars, indicators, padL, y, w - padL - padR, subH, toX, bw, virtualVolumes);
  });

  ctx.fillStyle = C_TEXT;
  const xLabel = (date) => MINUTE_K_PERIODS.has(mode) ? `${date.slice(8, 10)}:${date.slice(10, 12)}` : date.slice(2);
  [0, Math.floor(n / 4), Math.floor(n / 2), Math.floor((3 * n) / 4), n - 1].forEach((i) => {
    ctx.fillText(xLabel(bars[i].date), toX(i) - 12, h - 6);
  });

  const last = bars[n - 1];
  const pct = n > 1 ? (last.close / bars[n - 2].close - 1) * 100 : 0;
  chartLegendEl.textContent = `显示 ${bars.length}/${total} 根 · 开 ${fmtPrice(last.open, dec)} 高 ${fmtPrice(last.high, dec)} 低 ${fmtPrice(last.low, dec)} 收 ${fmtPrice(last.close, dec)}  ${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;

  lastGeom = {
    mode,
    n: bars.length,
    padL,
    padR,
    padT,
    chartH,
    volBase: plotBottom,
    prevClose: n > 1 ? bars[n - 2].close : bars[n - 1].open,
    dec,
    toX,
    valueOfY: (y) => maxP - ((y - padT) / chartH) * (maxP - minP),
    infoLines: (i) => {
      const bar = bars[i];
      const previousClose = i > 0 ? bars[i - 1].close : bar.open;
      const barPct = (bar.close / previousClose - 1) * 100;
      const fmt = (value) => (value >= 10000 ? `${(value / 10000).toFixed(1)}万` : String(value));
      const date = MINUTE_K_PERIODS.has(mode) ? `${bar.date.slice(8, 10)}:${bar.date.slice(10, 12)}` : bar.date;
      const lines = [
        `${date}`,
        `开 ${fmtPrice(bar.open, dec)} 高 ${fmtPrice(bar.high, dec)}`,
        `低 ${fmtPrice(bar.low, dec)} 收 ${fmtPrice(bar.close, dec)}  ${barPct >= 0 ? '+' : ''}${barPct.toFixed(2)}%`,
        `量 ${fmt(bar.volume)}`,
      ];
      if (Number.isFinite(virtualVolumes[i])) lines.push(`预测全天量 ${fmt(virtualVolumes[i])}`);
      settings.maPeriods.forEach((period, maIndex) => lines.push(`MA${period} ${fmtPrice(indicators.ma[maIndex][i], dec)}`));
      lines.push(`DIF ${indicators.macd.dif[i].toFixed(3)} DEA ${indicators.macd.dea[i].toFixed(3)} MACD ${indicators.macd.hist[i].toFixed(3)}`);
      lines.push(`K ${indicators.kdj.k[i].toFixed(2)} D ${indicators.kdj.d[i].toFixed(2)} J ${indicators.kdj.j[i].toFixed(2)}`);
      return lines;
    },
  };
}

/** 十字坐标轴（跟随鼠标，吸附最近的点，左侧标价 + 底部坐标栏显示数据） */
function drawCrosshair(ctx, w, h) {
  const g = lastGeom;
  if (!g || !chartHover) {
    chartInfoEl.textContent = '';
    return;
  }
  let i;
  if (g.mode === 'minute') {
    i = Math.round(((chartHover.x - g.padL) / Math.max(w - g.padL - g.padR, 1)) * (g.n - 1));
  } else {
    const bw = (w - g.padL - g.padR) / g.n;
    i = Math.floor((chartHover.x - g.padL) / Math.max(bw, 1));
  }
  i = Math.max(0, Math.min(g.n - 1, i));
  const cx = g.toX(i);
  const yTop = g.padT;
  const yBot = g.padT + g.chartH;
  // 竖线延伸到量柱基线（与成交量柱区域连通）
  const vLineEnd = g.volBase && g.volBase > yBot ? g.volBase : yBot;
  const cy = Math.min(Math.max(chartHover.y, yTop), yBot);

  ctx.save();
  ctx.strokeStyle = 'rgba(255,255,255,0.55)';
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(cx, yTop);
  ctx.lineTo(cx, vLineEnd);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(g.padL, cy);
  ctx.lineTo(w - g.padR, cy);
  ctx.stroke();
  ctx.restore();

  // 十字横线左侧显示涨跌百分比，右侧显示该位置价格（分时/K线通用）
  const price = g.valueOfY(cy);

  // 分时线 与 分时均线 的差距（显示在 Y 轴上方，随十字坐标更新）
  if (g.mode === 'minute' && g.avgPcts && g.avgPcts[i] != null && g.pcts && g.pcts[i] != null) {
    const gap = g.pcts[i] - g.avgPcts[i];
    const gapLabel = `Δ ${gap >= 0 ? '+' : ''}${gap.toFixed(2)}%`;
    const gw = gapLabel.length * 7;
    ctx.fillStyle = 'rgba(16,16,20,0.85)';
    ctx.fillRect(2, 2, gw + 8, 14);
    ctx.fillStyle = gap >= 0 ? C_UP : C_DOWN;
    ctx.fillText(gapLabel, 6, 13);
  }
  const prevClose = g.prevClose;
  const pct = prevClose > 0 ? (price / prevClose - 1) * 100 : 0;
  const pctLabel = `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
  const priceLabel = fmtPrice(price, g.dec);

  // 左侧：价格在横向十字线（X轴线）上方，涨跌幅在下方。
  const labelH = 14;
  const pw = priceLabel.length * 7;
  const lw = pctLabel.length * 7;
  let priceBoxTop = cy - labelH;
  let pctBoxTop = cy + 1;
  // 靠近顶部/底部时将两块标签整体移入画布，保持价格与涨跌幅不重叠。
  if (priceBoxTop < 0) {
    priceBoxTop = 0;
    pctBoxTop = labelH + 1;
  }
  if (pctBoxTop + labelH > h) {
    pctBoxTop = h - labelH;
    priceBoxTop = Math.max(0, pctBoxTop - labelH - 1);
  }
  ctx.fillStyle = 'rgba(16,16,20,0.85)';
  ctx.fillRect(0, priceBoxTop, pw + 8, labelH);
  ctx.fillStyle = '#e8e8e8';
  ctx.fillText(priceLabel, 4, priceBoxTop + 11);
  ctx.fillStyle = 'rgba(16,16,20,0.85)';
  ctx.fillRect(0, pctBoxTop, lw + 8, labelH);
  ctx.fillStyle = pct >= 0 ? C_UP : C_DOWN;
  ctx.fillText(pctLabel, 4, pctBoxTop + 11);

  // 底部坐标栏显示当前点数据
  chartInfoEl.textContent = g.infoLines(i).join(' ');
}

async function drawChart() {
  const code = chartCode;
  const mode = chartMode;
  if (!code) return;
  let data;
  try {
    data = await fetchChartData(code, mode);
  } catch (err) {
    console.error('图表数据拉取失败：', err.message);
    lastChartData = null;
    const { ctx, w } = setupCanvas();
    ctx.fillStyle = C_TEXT;
    ctx.fillText('数据拉取失败', 10, 20);
    return;
  }
  if (chartCode !== code || chartMode !== mode) return;
  if (!data || (mode === 'minute' && (!data.points || !data.points.length)) || (mode !== 'minute' && !data.length)) {
    lastChartData = null;
    const { ctx, w } = setupCanvas();
    ctx.fillStyle = C_TEXT;
    ctx.fillText('暂无数据', 10, 20);
    return;
  }
  lastChartData = data;
  renderChart();
}

function renderChart() {
  if (!chartCode || !lastChartData) return;
  const { ctx, w, h } = setupCanvas();
  const mode = chartMode;
  const data = lastChartData;
  // 数据与当前周期类型不匹配（切换/打开期间的陈旧数据）→ 不绘制，避免崩溃
  if (mode === 'minute') {
    if (!data.points || !data.points.length) return;
  } else {
    if (!Array.isArray(data) || !data.length) return;
  }
  if (mode === 'minute') {
    minuteMax = data.points.length;
    if (minuteCount === 0 || minuteCount > minuteMax) minuteCount = minuteMax;
    minuteOffset = Math.min(minuteOffset, Math.max(0, minuteMax - minuteCount));
    const end = data.points.length - minuteOffset;
    const start = Math.max(0, end - minuteCount);
    const prevVol = start > 0 ? data.points[start - 1].volume || 0 : 0;
    const visible = data.points.slice(start, end);
    drawMinute(ctx, w, h, { prevClose: data.prevClose, points: visible }, data.points.length, prevVol, data.dec);
  } else {
    klineMax = data.length;
    if (klineCount > klineMax) klineCount = klineMax;
    klineOffset = Math.min(klineOffset, Math.max(0, klineMax - klineCount));
    const end = data.length - klineOffset;
    const start = Math.max(0, end - klineCount);
    const bars = data.slice(start, end);
    const settings = getChartSettings();
    const fullIndicators = calculateKlineIndicators(data, settings);
    const indicators = {
      ma: fullIndicators.ma.map((line) => line.slice(start, end)),
      macd: {
        dif: fullIndicators.macd.dif.slice(start, end),
        dea: fullIndicators.macd.dea.slice(start, end),
        hist: fullIndicators.macd.hist.slice(start, end),
      },
      kdj: {
        k: fullIndicators.kdj.k.slice(start, end),
        d: fullIndicators.kdj.d.slice(start, end),
        j: fullIndicators.kdj.j.slice(start, end),
      },
    };
    drawKline(ctx, w, h, bars, mode, data.length, data.dec, indicators, settings);
  }
  drawCrosshair(ctx, w, h);
}

function syncChartTabs() {
  document.getElementById('chartPeriod').value = chartMode;
}

const chartSettingsEl = document.getElementById('chartSettings');
setChartSettingsForm(getChartSettings());
document.getElementById('chartSettingsToggle').addEventListener('click', () => {
  openSettingsPanel();
});
document.getElementById('chartSettingsApply').addEventListener('click', () => {
  applyChartSettings(readChartSettingsForm());
  closeSettingsPanel();
});
document.getElementById('chartSettingsReset').addEventListener('click', () => {
  setChartSettingsForm(DEFAULT_CHART_SETTINGS);
  applyChartSettings(DEFAULT_CHART_SETTINGS);
  closeSettingsPanel();
});

function openChart(code, name) {
  chartCode = code;
  chartName = name;
  chartTitleEl.textContent = `${name} ${code}`;
  chartMode = 'minute';
  minuteOffset = 0;
  klineOffset = 0;
  chartHover = null;
  dragState = null;
  lastChartData = null;
  chartInfoEl.textContent = '';
  chartSettingsEl.classList.remove('show');
  setChartSettingsForm(getChartSettings());
  syncChartTabs();
  document.getElementById('addPanel').style.display = 'none';
  document.getElementById('confirmBar').style.display = 'none';
  document.getElementById('list').style.display = 'none';
  chartView.classList.add('show');
  drawChart();
}

function closeChart() {
  chartView.classList.remove('show');
  document.getElementById('list').style.display = '';
  chartCode = null;
  chartHover = null;
  chartInfoEl.textContent = '';
  if (lastQuotes) render(lastQuotes);
}

document.getElementById('chartBack').addEventListener('click', closeChart);
document.getElementById('chartPeriod').addEventListener('change', (e) => {
  if (!chartCode) return;
  chartMode = e.target.value;
  lastChartData = null;
  drawChart();
});
window.addEventListener('resize', () => {
  if (chartCode) drawChart();
});

// 十字坐标轴 + 拖拽平移：pointerdown 记录起点，拖动按像素换算平移量，松开结束
chartCanvas.addEventListener('pointerdown', (e) => {
  dragState = {
    startX: e.clientX,
    minuteOffset,
    klineOffset,
  };
  chartCanvas.setPointerCapture(e.pointerId);
});
chartCanvas.addEventListener('pointermove', (e) => {
  if (!dragState) {
    const rect = chartCanvas.getBoundingClientRect();
    chartHover = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    if (lastChartData && chartCode) renderChart();
    return;
  }
  const g = lastGeom;
  if (!g) return;
  const rect = chartCanvas.getBoundingClientRect();
  const chartW = Math.max(rect.width - g.padL - g.padR, 1);
  const pxPerBar = chartW / (g.mode === 'minute' ? Math.max(g.n - 1, 1) : g.n);
  const dx = e.clientX - dragState.startX;
  const delta = Math.round(dx / pxPerBar);
  if (g.mode === 'minute') {
    minuteOffset = Math.max(0, Math.min(Math.max(0, minuteMax - minuteCount), dragState.minuteOffset + delta));
  } else {
    klineOffset = Math.max(0, Math.min(Math.max(0, klineMax - klineCount), dragState.klineOffset + delta));
  }
  if (lastChartData && chartCode) renderChart();
});
const endDrag = (e) => {
  if (!dragState) return;
  dragState = null;
  try {
    chartCanvas.releasePointerCapture(e.pointerId);
  } catch (err) {
    /* ignore */
  }
};
chartCanvas.addEventListener('pointerup', endDrag);
chartCanvas.addEventListener('pointercancel', endDrag);
chartCanvas.addEventListener('pointerleave', () => {
  if (!dragState && chartHover) {
    chartHover = null;
    if (lastChartData && chartCode) renderChart();
  }
});

// 图表打开期间跟随轮询刷新（分时实时更新，K线走缓存重绘）
setInterval(() => {
  if (chartCode) drawChart();
}, POLL_INTERVAL);

setInterval(tick, POLL_INTERVAL);
