const { ipcRenderer } = require('electron');
const axios = require('axios');
const { encode } = require('iconv-lite');
const fs = require('fs');
const path = require('path');

const QUOTE_URL = 'https://qt.gtimg.cn/q=';
const POLL_INTERVAL = 5000; // 行情轮询 5 秒
const CHART_PERIODS = ['minute', 'm1', 'm5', 'm15', 'm30', 'm60', 'm120', 'day', 'week', 'month'];
const SORT_MODES = ['default', 'percent', 'speed1m'];
const BACKGROUND_MODES = ['black', 'white', 'transparent', 'custom'];
const UP_COLOR_CLS = 'up';
const DOWN_COLOR_CLS = 'down';
const SPARK_BASE_HEIGHT = 26;
const SPARK_MIN_HEIGHT = SPARK_BASE_HEIGHT;
const SPARK_MAX_HEIGHT = SPARK_BASE_HEIGHT * 5;
const DEFAULT_UP_COLOR = '#f0c828';
const DEFAULT_DOWN_COLOR = '#6fb1ff';
const DEFAULT_BACKGROUND_COLOR = '#303036';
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
      pinnedGroups: Array.isArray(cfg.pinnedGroups) ? cfg.pinnedGroups : null,
      alerts: cfg.alerts || [],
    };
  } catch (err) {
    console.error('读取配置失败：', err.message);
    return { stocks: [], groups: [], groupStocks: [], pinnedGroups: null, alerts: [] };
  }
}

let cfg = { stocks: [], groups: [], groupStocks: [], pinnedGroups: null, alerts: [] };
loadLeekConfig().then(async (c) => {
  cfg = c;
  ensureGroupsCollapsedByDefault(cfg.groups);
  const filePinsExist = Array.isArray(c.pinnedGroups);
  const pins = filePinsExist ? c.pinnedGroups : uiState.pinned;
  uiState.pinned = [...new Set(pins.filter((name) => c.groups.includes(name)))];
  saveUIState();
  if (!filePinsExist || uiState.pinned.length !== c.pinnedGroups.length) {
    await writeLeekConfig((obj) => { obj.pinnedGroups = uiState.pinned.slice(); });
  }
  tick();
});

// 主进程导入配置后，重新加载
ipcRenderer.on('config-reloaded', async () => {
  const c = await ipcRenderer.invoke('config-load').catch(() => null);
  if (!c) return;
  cfg.stocks = c.stocks || [];
  cfg.groups = c.groups || [];
  cfg.groupStocks = c.groupStocks || [];
  ensureGroupsCollapsedByDefault(cfg.groups);
  const hasFilePins = Array.isArray(c.pinnedGroups);
  const pins = hasFilePins ? c.pinnedGroups : uiState.pinned;
  uiState.pinned = [...new Set(pins.filter((name) => cfg.groups.includes(name)))];
  cfg.pinnedGroups = uiState.pinned.slice();
  saveUIState();
  cfg.alerts = c.alerts || [];
  cfg.drawings = c.drawings || [];
  if (!hasFilePins) await writeLeekConfig((obj) => { obj.pinnedGroups = uiState.pinned.slice(); });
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
let listSearchQuery = '';
let listSearchOpen = false;
const searchBar = document.getElementById('searchBar');
const searchInput = document.getElementById('searchInput');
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
      groupSortMode: SORT_MODES.includes(s.groupSortMode) ? s.groupSortMode : (s.groupSort ? 'percent' : 'default'),
      stockSortMode: SORT_MODES.includes(s.stockSortMode) ? s.stockSortMode : (s.stockSort ? 'percent' : 'default'),
      backgroundMode: BACKGROUND_MODES.includes(s.backgroundMode) ? s.backgroundMode : 'black',
      backgroundColor: normalizeColor(s.backgroundColor, DEFAULT_BACKGROUND_COLOR),
      bw: !!s.bw,
      chartPeriod: CHART_PERIODS.includes(s.chartPeriod) ? s.chartPeriod : 'minute',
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
      collapsed: {}, pinned: [], groupSortMode: 'default', stockSortMode: 'default', backgroundMode: 'black', backgroundColor: DEFAULT_BACKGROUND_COLOR, bw: false, chartPeriod: 'minute', opacity: 92, sparkH: SPARK_BASE_HEIGHT,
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

function ensureGroupsCollapsedByDefault(groups) {
  let changed = false;
  (Array.isArray(groups) ? groups : []).forEach((name) => {
    if (!Object.prototype.hasOwnProperty.call(uiState.collapsed, name)) {
      uiState.collapsed[name] = true;
      changed = true;
    }
  });
  if (changed) saveUIState();
}

// 涨跌速采样基准缓存
let lastQuotes = null; // 最近一次行情，供折叠/排序触发重渲染
let currentGroups = []; // 最近一次渲染的分组列表（data-idx 索引用）
const quoteHistory = new Map(); // code -> 最近约一分钟的 { time, price } 报价采样

function updateOneMinuteSpeeds(quotes, now = Date.now()) {
  const target = now - 60000;
  const activeCodes = new Set();
  quotes.forEach((quote) => {
    activeCodes.add(quote.code);
    let samples = quoteHistory.get(quote.code) || [];
    if (samples.length && now - samples[samples.length - 1].time > 90000) samples = [];
    samples.push({ time: now, price: quote.price });
    while (samples.length > 1 && samples[1].time <= target) samples.shift();
    const baseline = samples[0];
    quote.speed1m = baseline.time <= target && target - baseline.time <= 15000 && baseline.price > 0 && quote.price > 0
      ? (quote.price / baseline.price - 1) * 100 : null;
    quoteHistory.set(quote.code, samples);
  });
  for (const code of quoteHistory.keys()) {
    if (!activeCodes.has(code)) quoteHistory.delete(code);
  }
}

function compareStocks(a, b) {
  if (uiState.stockSortMode === 'percent') return b.percent - a.percent;
  if (uiState.stockSortMode !== 'speed1m') return 0;
  const aReady = Number.isFinite(a.speed1m);
  const bReady = Number.isFinite(b.speed1m);
  if (!aReady || !bReady) return aReady === bReady ? 0 : (aReady ? -1 : 1);
  return b.speed1m - a.speed1m;
}

function groupAverage(group, mode) {
  const metric = mode === 'speed1m' ? 'speed1m' : 'percent';
  if (!group.members.length || group.members.some((member) => !Number.isFinite(member[metric]))) return null;
  return group.members.reduce((sum, member) => sum + member[metric], 0) / group.members.length;
}

function compareGroups(a, b) {
  const aAvg = groupAverage(a, uiState.groupSortMode);
  const bAvg = groupAverage(b, uiState.groupSortMode);
  if (aAvg === null || bAvg === null) return aAvg === bAvg ? 0 : (aAvg === null ? 1 : -1);
  return bAvg - aAvg;
}

function stockChangeDisplay(quote) {
  const speedMode = uiState.stockSortMode === 'speed1m';
  const value = speedMode ? quote.speed1m : quote.percent;
  const label = Number.isFinite(value) ? `${sign(value)}${value.toFixed(2)}%` : '--';
  const title = speedMode
    ? `1分钟涨速 ${label}；日涨跌幅 ${sign(quote.percent)}${quote.percent.toFixed(2)}%`
    : `日涨跌幅 ${label}`;
  return `<span class="spct ${Number.isFinite(value) ? clsOf(value) : 'flat'}" title="${title}">${label}</span>`;
}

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
  const data = await ipcRenderer.invoke('fetch-quotes', codes);
  return codes.map((code) => {
    const arr = data[code.toLowerCase()];
    if (!arr) return null;
    const rawPrice = String(arr[3]);
    const price = parseFloat(rawPrice);
    const yestclose = parseFloat(arr[4]);
    const percent = yestclose > 0 ? ((price / yestclose - 1) * 100) : 0;
    const decimals = priceDec(rawPrice, code, arr[1]);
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

/** ETF 固定显示三位；其他标的按原始价格字符串推断小数位（2~3 位）。 */
function priceDec(rawPrice, code, name) {
  if (/ETF/i.test(String(name || '')) || /^(?:sh(?:51|56|58)\d{4}|sz159\d{3})$/i.test(String(code || ''))) return 3;
  const dm = /\.(\d+)/.exec(String(rawPrice));
  if (dm) return Math.min(3, Math.max(2, dm[1].length));
  return 2;
}

const PINYIN_LETTERS = 'ABCDEFGHJKLMNOPQRSTWXYZ';
const PINYIN_STARTS = [45217, 45253, 45761, 46318, 46826, 47010, 47297, 47614, 48119, 49062, 49324, 49896, 50371, 50614, 50622, 50906, 51387, 51446, 52218, 52698, 52980, 53689, 54481];
const SEARCH_PHRASES = [['银行', 'yh'], ['重庆', 'cq']];
const searchInitialsCache = new Map();

function normalizeSearch(value) {
  return String(value || '').toLowerCase().replace(/[\s_-]+/g, '');
}

function searchInitials(value) {
  const source = String(value || '');
  if (searchInitialsCache.has(source)) return searchInitialsCache.get(source);
  let result = '';
  for (let i = 0; i < source.length; i++) {
    const phrase = SEARCH_PHRASES.find(([word]) => source.startsWith(word, i));
    if (phrase) {
      result += phrase[1];
      i += phrase[0].length - 1;
      continue;
    }
    const char = source[i];
    if (/[a-z0-9]/i.test(char)) {
      result += char.toLowerCase();
      continue;
    }
    const bytes = encode(char, 'gbk');
    if (bytes.length !== 2) continue;
    const code = bytes[0] * 256 + bytes[1];
    if (code < PINYIN_STARTS[0] || code > 55289) continue;
    for (let j = PINYIN_STARTS.length - 1; j >= 0; j--) {
      if (code >= PINYIN_STARTS[j]) {
        result += PINYIN_LETTERS[j].toLowerCase();
        break;
      }
    }
  }
  searchInitialsCache.set(source, result);
  return result;
}

function searchMatches(value, query) {
  return normalizeSearch(value).includes(query) || searchInitials(value).includes(query);
}

function syncSearchBar() {
  const listVisible = document.getElementById('list').style.display !== 'none';
  const addVisible = document.getElementById('addPanel').style.display === 'block';
  searchBar.classList.toggle('show', listSearchOpen && listVisible && !addVisible);
  document.getElementById('btnSearch').classList.toggle('active', listSearchOpen);
}

function closeListSearch() {
  listSearchOpen = false;
  listSearchQuery = '';
  searchInput.value = '';
  syncSearchBar();
  if (lastQuotes) render(lastQuotes);
}

function openListSearch() {
  if (settingsPanelEl.classList.contains('show')) closeSettingsPanel();
  if (alertPanelEl.style.display === 'block') closeAlertPanel();
  if (helpPanelEl.style.display === 'block') {
    helpPanelEl.style.display = 'none';
    document.getElementById('list').style.display = '';
  }
  if (chartCode) closeChart();
  if (addPanel.style.display === 'block') closeAddPanel();
  hideConfirm();
  document.getElementById('list').style.display = '';
  listSearchOpen = true;
  syncSearchBar();
  searchInput.focus();
  searchInput.select();
}

document.getElementById('btnSearch').addEventListener('click', () => {
  if (searchBar.classList.contains('show')) closeListSearch();
  else openListSearch();
});
document.getElementById('searchClose').addEventListener('click', closeListSearch);
searchInput.addEventListener('input', () => {
  listSearchQuery = normalizeSearch(searchInput.value);
  if (lastQuotes) render(lastQuotes);
  document.getElementById('list').scrollTop = 0;
});
searchInput.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeListSearch();
  }
});

function groupMoveButtons(name) {
  if (uiState.groupSortMode !== 'default') return '';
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
  const query = listSearchQuery;
  let matchCount = 0;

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
  if (uiState.groupSortMode !== 'default') nonPinned.sort(compareGroups);
  groups = [...pinned, ...nonPinned];
  if (uiState.stockSortMode !== 'default') {
    groups.forEach((g) => g.members.sort(compareStocks));
  }
  currentGroups = groups;
  groups.forEach((g, i) => {
    const groupMatch = query && searchMatches(g.name, query);
    const members = query && !groupMatch
      ? g.members.filter((m) => searchMatches(m.name, query) || searchMatches(m.code, query))
      : g.members;
    if (query && !groupMatch && !members.length) return;
    matchCount++;
    const avg = groupAverage(g, uiState.groupSortMode);
    const avgLabel = avg === null ? '--' : `${sign(avg)}${avg.toFixed(2)}%`;
    const avgTitle = uiState.groupSortMode === 'speed1m' ? '组内平均1分钟涨速' : '组内平均日涨跌幅';
    const collapsed = !query && !!uiState.collapsed[g.name];
    html += `<div class="group-row group-header" data-idx="${i}" data-name="${g.name}"><span class="gmarker">${collapsed ? '▸' : '▾'}</span><span class="gname">${g.name}(${members.length})</span><span class="gavg ${avg === null ? 'flat' : clsOf(avg)}" title="${avgTitle}">${avgLabel}</span>${query ? '' : groupMoveButtons(g.name)}<span class="pin ${uiState.pinned.includes(g.name) ? 'pinned' : ''}" title="置顶/取消置顶">📌</span><span class="rename" title="重命名分组">✏️</span><span class="del" title="删除分组">×</span></div>`;
    if (!collapsed) {
      html += members
        .map(
          (m) =>
            `<div class="stock-row${hasAlertTriggered(m.code) ? ' alerted' : ''}" title="${m.name}" data-code="${m.code}" data-name="${m.name}" data-group="${g.name}"><span class="sname">${formatName(m.name)}</span><canvas class="spark" data-code="${m.code}"></canvas><span class="sprice flat">${fmtPrice(m.price, m.decimals)}</span>${stockChangeDisplay(m)}<span class="alertbtn" title="设置预警">🔔</span><span class="del" title="删除：其他组有则只移出本组">×</span></div>`
        )
        .join('');
      if (!query) html += `<div class="add-stock-row" data-name="${g.name}">➕ 添加股票到此分组</div>`;
    }
  });
  // 未分组个股（恒在底部，不参与分组排序）
  const rest = quotes.filter((q) => !grouped.has(q.code));
  const restMatch = query && searchMatches('全部', query);
  const matchingRest = query && !restMatch
    ? rest.filter((m) => searchMatches(m.name, query) || searchMatches(m.code, query))
    : rest;
  if (rest.length && (!query || restMatch || matchingRest.length)) {
    matchCount++;
    const collapsed = !query && !!uiState.collapsed['__rest__'];
    html += `<div class="group-row group-header" data-idx="${groups.length}" data-name="__rest__"><span class="gmarker">${collapsed ? '▸' : '▾'}</span><span class="gname">全部(${matchingRest.length})</span><span class="gavg"></span></div>`;
    if (!collapsed) {
      const restSorted = uiState.stockSortMode !== 'default' ? matchingRest.slice().sort(compareStocks) : matchingRest;
      html += restSorted
        .map(
          (m) =>
            `<div class="stock-row${hasAlertTriggered(m.code) ? ' alerted' : ''}" title="${m.name}" data-code="${m.code}" data-name="${m.name}" data-group="__rest__"><span class="sname">${formatName(m.name)}</span><canvas class="spark" data-code="${m.code}"></canvas><span class="sprice flat">${fmtPrice(m.price, m.decimals)}</span>${stockChangeDisplay(m)}<span class="alertbtn" title="设置预警">🔔</span><span class="del" title="删除股票">×</span></div>`
        )
        .join('');
    }
  }
  if (!quotes.length) {
    html = `<div class="group-row">无自选股（点击 +股 添加股票）</div>`;
  } else if (query && !matchCount) {
    html = '<div class="group-row">无匹配结果</div>';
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
  const lines = [`分组：${displayName}`, `时间：${timestamp}`, '个股名称\t涨跌幅\t价格'];
  if (members.length) {
    members.forEach((quote) => {
      lines.push(`${quote.name}\t${sign(quote.percent)}${quote.percent.toFixed(2)}%\t${fmtPrice(quote.price, quote.decimals)}`);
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
      uiState.collapsed[WARNING_GROUP] = true;
      saveUIState();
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
    if (code === 'errors') continue;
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
    ctx.strokeStyle = document.body.classList.contains('light-background') ? 'rgba(0,0,0,0.25)' : 'rgba(255,255,255,0.25)';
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

/** 返回可见标的代码；搜索时临时展开折叠分组，供缩略图拉取。 */
function visibleStockCodes() {
  const visible = new Set();
  cfg.groups.forEach((gname, gi) => {
    if (uiState.collapsed[gname] && !listSearchQuery) return;
    (cfg.groupStocks[gi] || []).forEach((c) => visible.add(c));
  });
  if (!uiState.collapsed['__rest__'] || listSearchQuery) {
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
      fetchQuotes(codes).then((items) => {
        updateOneMinuteSpeeds(items);
        return items;
      }),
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
  if (uiState.groupSortMode !== 'default') return;
  const isPinned = uiState.pinned.includes(name);
  if (isPinned) {
    const index = uiState.pinned.indexOf(name);
    const target = direction === 'up' ? index - 1 : index + 1;
    if (target < 0 || target >= uiState.pinned.length) return;
    [uiState.pinned[index], uiState.pinned[target]] = [uiState.pinned[target], uiState.pinned[index]];
    persistPinnedGroups().then(() => {
      if (lastQuotes) render(lastQuotes);
    });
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
      persistPinnedGroups().then(() => {
        if (lastQuotes) render(lastQuotes);
      });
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
      showConfirm(stockDeleteAction(group), stockRow.dataset.code, stockRow.dataset.name, group);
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
    openChart(stockRow.dataset.code, stockRow.dataset.name, stockRow.dataset.group);
    return;
  }
  const row = e.target.closest('.group-header');
  if (!row) return;
  if (listSearchQuery) return;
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
function stockDeleteAction(group) {
  return group && group !== '__rest__' ? 'stock-in-group' : 'stock';
}
function showConfirm(type, code, name, group) {
  pendingDelete = { type, code, name, group };
  if (type === 'group') {
    confirmText.textContent = `删除分组「${name}」？（组内不再属于其他组的股票将一并删除）`;
  } else if (type === 'stock-in-group') {
    confirmText.textContent = `从「${group}」删除 ${name}（${code}）？若无其他分组，将彻底删除。`;
  } else {
    confirmText.textContent = `从自选股彻底删除 ${name}（${code}）？`;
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
function directionKey(event) {
  if (event.ctrlKey || event.altKey || event.shiftKey || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName) || event.target.isContentEditable) return null;
  return { w: 'ArrowUp', a: 'ArrowLeft', s: 'ArrowDown', d: 'ArrowRight' }[event.key.toLowerCase()] || event.key;
}
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    openListSearch();
    return;
  }
  const direction = directionKey(e);
  if (chartView.classList.contains('show') && (direction === 'ArrowUp' || direction === 'ArrowDown')) {
    e.preventDefault();
    switchChartStock(direction === 'ArrowDown' ? 1 : -1);
    return;
  }
  if (chartView.classList.contains('show') && (direction === 'ArrowLeft' || direction === 'ArrowRight')) {
    e.preventDefault();
    switchChartPeriod(direction === 'ArrowRight' ? 1 : -1);
    return;
  }
  if ((direction === 'ArrowUp' || direction === 'ArrowDown') && document.getElementById('list').style.display !== 'none' && addPanel.style.display !== 'block') {
    e.preventDefault();
    document.getElementById('list').scrollBy({ top: direction === 'ArrowUp' ? -48 : 48, behavior: 'auto' });
    return;
  }
  if (e.key === 'Escape') {
    if (settingsPanelEl.classList.contains('show')) {
      closeSettingsPanel();
    } else if (alertPanelEl.style.display === 'block') {
      closeAlertPanel();
    } else if (helpPanelEl.style.display === 'block') {
      helpPanelEl.style.display = 'none';
      document.getElementById('list').style.display = '';
      syncSearchBar();
      if (lastQuotes) render(lastQuotes);
    } else if (chartCode) {
      closeChart();
    } else if (addPanel.style.display === 'block') {
      closeAddPanel();
    } else if (listSearchOpen) {
      closeListSearch();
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
    obj.alerts = (obj.alerts || []).filter((alert) => alert.code !== code);
  }).then(() => tick());
}

function removeStockFromGroup(code, groupName) {
  writeLeekConfig((obj) => {
    const groups = obj.groups || [];
    const gi = groups.indexOf(groupName);
    if (gi < 0) return;
    const arrs = obj.groupStocks || [];
    arrs[gi] = (arrs[gi] || []).filter((c) => c !== code);
    obj.groupStocks = arrs;
    if (!arrs.some((arr) => (arr || []).includes(code))) {
      obj.stocks = (obj.stocks || []).filter((c) => c !== code);
      obj.alerts = (obj.alerts || []).filter((alert) => alert.code !== code);
    }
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
    uiState.pinned = uiState.pinned.filter((group) => group !== name);
    obj.pinnedGroups = uiState.pinned.slice();
    obj.alerts = (obj.alerts || []).map((a) =>
      a.autoGroup === name ? { ...a, autoGroup: '' } : a
    );
    delete uiState.collapsed[name];
    saveUIState();
  }).then(() => tick());
}

// 分组和个股都可按默认顺序、日涨跌幅或近 1 分钟涨速排序。
const btnGroupSort = document.getElementById('btnGroupSort');
const btnStockSort = document.getElementById('btnStockSort');
function syncSortButtons() {
  btnGroupSort.classList.toggle('active', uiState.groupSortMode !== 'default');
  btnStockSort.classList.toggle('active', uiState.stockSortMode !== 'default');
  btnGroupSort.textContent = uiState.groupSortMode === 'speed1m' ? '组m' : (uiState.groupSortMode === 'percent' ? '组%' : '组');
  btnStockSort.textContent = uiState.stockSortMode === 'speed1m' ? '1m' : (uiState.stockSortMode === 'percent' ? '%' : '股');
  const labels = { default: '默认顺序', percent: '日涨跌幅降序', speed1m: '近1分钟涨速降序（首次需约1分钟采样）' };
  btnGroupSort.title = `分组排序：${uiState.groupSortMode === 'default' ? labels.default : `组内平均${labels[uiState.groupSortMode]}`}；点击切换`;
  btnStockSort.title = `个股排序：${labels[uiState.stockSortMode]}；点击切换`;
}
function setGroupSortMode(mode) {
  if (!SORT_MODES.includes(mode)) return;
  uiState.groupSortMode = mode;
  saveUIState();
  syncSortButtons();
  document.getElementById('settingsGroupSort').value = mode;
  if (lastQuotes) render(lastQuotes);
}
btnGroupSort.addEventListener('click', () => {
  const index = SORT_MODES.indexOf(uiState.groupSortMode);
  setGroupSortMode(SORT_MODES[(index + 1) % SORT_MODES.length]);
});
function setStockSortMode(mode) {
  if (!SORT_MODES.includes(mode)) return;
  uiState.stockSortMode = mode;
  saveUIState();
  syncSortButtons();
  document.getElementById('settingsStockSort').value = mode;
  if (lastQuotes) render(lastQuotes);
}
btnStockSort.addEventListener('click', () => {
  const index = SORT_MODES.indexOf(uiState.stockSortMode);
  setStockSortMode(SORT_MODES[(index + 1) % SORT_MODES.length]);
});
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
    cfg.pinnedGroups = Array.isArray(obj.pinnedGroups) ? obj.pinnedGroups : [];
    cfg.alerts = obj.alerts || [];
  });
  return writeQueue;
}
function persistPinnedGroups() {
  const pinnedGroups = uiState.pinned.slice();
  saveUIState();
  return writeLeekConfig((obj) => { obj.pinnedGroups = pinnedGroups; });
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
  syncSearchBar();
  addInput.focus();
  if (initialValue) addInput.select();
}
function closeAddPanel() {
  addPanel.style.display = 'none';
  syncSearchBar();
  addInput.value = '';
  addResults.innerHTML = '';
}

const ALLOWED_MARKETS = new Set(['sh', 'sz', 'bj', 'hk', 'em2']);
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
      const hint = document.createElement('div');
      hint.className = 'add-hint';
      hint.textContent = `搜索失败：${String(err && err.message ? err.message : err).slice(0, 100)}`;
      hint.title = String(err && err.message ? err.message : err);
      addResults.replaceChildren(hint);
    }
  }, 300);
});

addInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.stopPropagation();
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
        uiState.collapsed[name] = true;
        saveUIState();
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
      obj.pinnedGroups = uiState.pinned.slice();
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
  syncSearchBar();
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
function syncBackgroundSettings() {
  document.getElementById('settingsBackgroundMode').value = uiState.backgroundMode;
  document.getElementById('settingsBackgroundColor').value = uiState.backgroundColor;
  document.getElementById('settingsBackgroundCustom').style.display = uiState.backgroundMode === 'custom' ? 'flex' : 'none';
}
function openSettingsPanel() {
  settingsReturnChart = !!chartCode;
  settingsPanelEl.classList.add('show');
  document.getElementById('list').style.display = 'none';
  syncSearchBar();
  document.getElementById('addPanel').style.display = 'none';
  document.getElementById('alertPanel').style.display = 'none';
  document.getElementById('helpPanel').style.display = 'none';
  document.getElementById('confirmBar').style.display = 'none';
  if (settingsReturnChart) chartView.classList.remove('show');
  document.getElementById('settingsOpacity').value = document.getElementById('opacitySlider').value;
  document.getElementById('settingsOpacityV').textContent = `${document.getElementById('settingsOpacity').value}%`;
  document.getElementById('settingsBw').checked = uiState.bw;
  syncBackgroundSettings();
  document.getElementById('settingsGroupSort').value = uiState.groupSortMode;
  document.getElementById('settingsStockSort').value = uiState.stockSortMode;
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
  syncSearchBar();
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
document.getElementById('settingsBackgroundMode').addEventListener('change', (e) => {
  if (!BACKGROUND_MODES.includes(e.target.value)) return;
  uiState.backgroundMode = e.target.value;
  saveUIState();
  applyBackgroundTheme();
  syncBackgroundSettings();
  if (lastQuotes) render(lastQuotes);
  if (chartCode && lastChartData) renderChart();
});
document.getElementById('settingsBackgroundColor').addEventListener('input', (e) => {
  uiState.backgroundColor = normalizeColor(e.target.value, DEFAULT_BACKGROUND_COLOR);
  uiState.backgroundMode = 'custom';
  saveUIState();
  applyBackgroundTheme();
  syncBackgroundSettings();
  if (lastQuotes) render(lastQuotes);
  if (chartCode && lastChartData) renderChart();
});
document.getElementById('settingsBw').addEventListener('change', (e) => {
  uiState.bw = e.target.checked;
  saveUIState();
  syncBw();
});
document.getElementById('settingsGroupSort').addEventListener('change', (e) => {
  setGroupSortMode(e.target.value);
});
document.getElementById('settingsStockSort').addEventListener('change', (e) => {
  setStockSortMode(e.target.value);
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
  syncSearchBar();
  if (alertReturnChart) chartView.classList.remove('show');
}
function closeAlertPanel() {
  alertPanelEl.style.display = 'none';
  if (alertReturnChart && chartCode) chartView.classList.add('show');
  else document.getElementById('list').style.display = '';
  syncSearchBar();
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
const volumeComparisonEl = document.getElementById('volumeComparison');
const volumeComparisonCanvas = document.getElementById('volumeComparisonCanvas');
const volumeChangeCanvas = document.getElementById('volumeChangeCanvas');
const volumeRateCanvas = document.getElementById('volumeRateCanvas');
const volumeComparisonSummary = document.getElementById('volumeComparisonSummary');
const minuteCrosshairEl = document.getElementById('minuteCrosshair');
const chartTitleEl = document.getElementById('chartTitle');
const chartLegendEl = document.getElementById('chartLegend');
const chartInfoEl = document.getElementById('chartInfo');
const footerEl = document.getElementById('footer');
const footerCurrentPriceEl = document.getElementById('footerCurrentPrice');
const rangeStatsEl = document.getElementById('rangeStats');
const rangeStatsTextEl = document.getElementById('rangeStatsText');

function setFooterCurrentPrice(price, decimals, changePct) {
  if (!Number.isFinite(price)) {
    clearFooterCurrentPrice();
    return;
  }
  const changeLabel = Number.isFinite(changePct) ? ` · ${sign(changePct)}${changePct.toFixed(2)}%` : '';
  const changeClass = Number.isFinite(changePct) ? clsOf(changePct) : 'flat';
  footerCurrentPriceEl.textContent = `现价 ${fmtPrice(price, decimals)}${changeLabel}`;
  footerCurrentPriceEl.className = `footer-current-price ${changeClass}`;
  footerEl.classList.add('has-current-price');
}

function clearFooterCurrentPrice() {
  footerCurrentPriceEl.textContent = '';
  footerCurrentPriceEl.className = 'footer-current-price';
  footerEl.classList.remove('has-current-price');
}

let chartCode = null;
let chartName = '';
let chartMode = 'minute';
let chartGroupItems = []; // 打开图表时的组内顺序，避免行情刷新改变上下切换顺序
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
let rangeSelection = { mode: null, date: null, startKey: null, endKey: null };
let rangeDragState = null;
const chartCache = new Map(); // cached chart data by code and period
const minuteHistoryCache = new Map();
const chartLoading = new Set();

const MINUTE_K_PERIODS = new Set(['m1', 'm5', 'm15', 'm30', 'm60', 'm120']);
let C_UP = DEFAULT_UP_COLOR; // 涨色
let C_DOWN = DEFAULT_DOWN_COLOR; // 跌色
let C_AVG = '#e8e8e8'; // 均价线=白（与涨色区分）
let C_GRID = 'rgba(255,255,255,0.10)';
let C_TEXT = '#b8b8b8';
let C_MA5 = '#ff9f43';
let C_MA10 = '#4dd0e1';
let C_MA20 = '#c88fff';

function colorBrightness(color) {
  const normalized = normalizeColor(color, '#000000').slice(1);
  const r = parseInt(normalized.slice(0, 2), 16);
  const g = parseInt(normalized.slice(2, 4), 16);
  const b = parseInt(normalized.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

function readableOnLightBackground(color) {
  const normalized = normalizeColor(color, '#000000');
  const brightness = colorBrightness(normalized);
  if (brightness < 0.55) return normalized;
  const factor = brightness > 0.72 ? 0.55 : 0.68;
  const channels = normalized.slice(1).match(/.{2}/g).map((part) => Math.round(parseInt(part, 16) * factor));
  return `#${channels.map((part) => part.toString(16).padStart(2, '0')).join('')}`;
}

function applyBackgroundTheme() {
  const mode = uiState.backgroundMode;
  const background = mode === 'black'
    ? 'rgba(16,16,20,0.82)'
    : mode === 'white'
      ? '#ffffff'
      : mode === 'transparent'
        ? 'transparent'
        : normalizeColor(uiState.backgroundColor, DEFAULT_BACKGROUND_COLOR);
  const light = mode === 'white' || (mode === 'custom' && colorBrightness(background) >= 0.52);
  document.documentElement.style.setProperty('--panel-background', background);
  document.documentElement.style.setProperty('--panel-border', light ? 'rgba(0,0,0,0.18)' : 'rgba(255,255,255,0.08)');
  document.body.classList.toggle('light-background', light);
  C_GRID = light ? 'rgba(0,0,0,0.14)' : 'rgba(255,255,255,0.10)';
  C_TEXT = light ? '#555555' : '#b8b8b8';
  C_AVG = light ? '#555555' : '#e8e8e8';
  C_MA5 = light ? '#a95700' : '#ff9f43';
  C_MA10 = light ? '#00778a' : '#4dd0e1';
  C_MA20 = light ? '#7d4fa3' : '#c88fff';
  applyTradeColors();
}

function applyTradeColors() {
  const selectedUp = normalizeColor(uiState.upColor, DEFAULT_UP_COLOR);
  const selectedDown = normalizeColor(uiState.downColor, DEFAULT_DOWN_COLOR);
  const light = document.body.classList.contains('light-background');
  C_UP = light ? readableOnLightBackground(selectedUp) : selectedUp;
  C_DOWN = light ? readableOnLightBackground(selectedDown) : selectedDown;
  document.documentElement.style.setProperty('--up-color', C_UP);
  document.documentElement.style.setProperty('--down-color', C_DOWN);
  const upInput = document.getElementById('settingsUpColor');
  const downInput = document.getElementById('settingsDownColor');
  if (upInput) upInput.value = selectedUp;
  if (downInput) downInput.value = selectedDown;
  const upValue = document.getElementById('settingsUpColorV');
  const downValue = document.getElementById('settingsDownColorV');
  if (upValue) upValue.textContent = selectedUp;
  if (downValue) downValue.textContent = selectedDown;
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
applyBackgroundTheme();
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
  // 缓存保鲜：分时 5s、1分钟K 15s、5/15/30分钟K 30s、其余 60s
  const ttl =
    mode === 'minute' ? POLL_INTERVAL :
    mode === 'm1' ? 15000 :
    mode === 'm5' || mode === 'm15' || mode === 'm30' ? 30000 : 60000;
  if (cached && Date.now() - cached.time < ttl) {
    return cached.data;
  }
  let data = null;
  if (mode === 'minute') {
    // 分时走主进程 IPC（web.ifzq.gtimg.cn 的 minute 端点已下线返回 501，主进程用 ifzq.gtimg.cn）
    const raw = await ipcRenderer.invoke('fetch-minute', [code]);
    const body = raw[code];
    if (!body) {
      const reason = raw.errors && raw.errors[code];
      throw new Error(reason || '分时接口没有返回数据');
    }
    const stock = body && body.data && body.data[code];
    const list = (stock && stock.data && stock.data.data) || [];
    const qt = (stock && stock.qt && stock.qt[code]) || [];
    const prevClose = parseFloat(qt[4]);
    const points = [];
    list.forEach((line) => {
      const parts = String(line).split(/\s+/);
      if (parts.length >= 2) {
        const price = parseFloat(parts[1]);
        if (/^\d{4}$/.test(parts[0]) && Number.isFinite(price) && price > 0) {
          points.push({
            time: parts[0],
            price,
            volume: parseFloat(parts[2]) || 0,
            amount: Number(parts[3]),
          });
        }
      }
    });
    // 指数的成交额/量是成分股汇总值，不能用它们的比值计算指数均价。
    const isIndex = /^(?:(?:sh000|sz399)\d{3}|em2\d{6})$/i.test(code) || !!(stock && stock.introduce);
    const averages = calcMinuteAverages(points, isIndex);
    points.forEach((point, i) => { point.avgPrice = averages[i]; });
    data = { prevClose, points, date: (stock && stock.data && stock.data.date) || '', dec: priceDec(points.length ? list[points.length - 1].split(/\s+/)[1] : '', code, chartName) };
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
    data.dec = priceDec(rows.length ? rows[rows.length - 1][2] : '', code, chartName);
  } else {
    // 日/周/月K线（前复权，主进程 IPC）
    const body = await ipcRenderer.invoke('fetch-kline', { code, period: mode });
    const stock = body && body.data && body.data[code];
    const adjustedRows = stock && stock[`qfq${mode}`];
    const rows = (Array.isArray(adjustedRows) && adjustedRows.length ? adjustedRows : (stock && stock[mode]) || adjustedRows) || [];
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
    data.dec = priceDec(rows.length ? rows[rows.length - 1][2] : '', code, chartName);
  }
  chartCache.set(key, { time: Date.now(), data });
  return data;
}

function setupCanvas(canvas = chartCanvas) {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, rect.width, rect.height);
  ctx.font = '10px "Microsoft YaHei", sans-serif';
  return { ctx, w: rect.width, h: rect.height };
}

function parseMinuteHistory(days, date) {
  return days
    .filter((day) => /^\d{8}$/.test(day.date) && day.date < date && Array.isArray(day.data))
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((day) => {
      const points = new Map();
      day.data.forEach((line) => {
        const [time, , volumeText, amountText] = String(line).trim().split(/\s+/);
        const volume = Number(volumeText);
        if (/^\d{4}$/.test(time) && Number.isFinite(volume) && volume >= 0) {
          points.set(time, { volume, amount: Number(amountText) });
        }
      });
      return { date: day.date, points };
    })
    .filter((day) => day.points.size)
    .slice(0, 4);
}

function loadMinuteHistory(code, date) {
  if (!/^\d{8}$/.test(date)) return;
  const cached = minuteHistoryCache.get(code);
  if (cached?.date === date && (cached.days?.length || Date.now() - cached.time < 60000)) return;
  const entry = { date, time: Date.now(), days: null };
  minuteHistoryCache.set(code, entry);
  ipcRenderer.invoke('fetch-minute-history', code).then((days) => {
    entry.days = parseMinuteHistory(days, date);
  }).catch(() => {
    entry.days = [];
  }).finally(() => {
    if (chartCode === code && chartMode === 'minute' && lastChartData?.date === date &&
        minuteHistoryCache.get(code) === entry) renderChart();
  });
}

function volumeChangePercent(volume, previousVolume) {
  return Number.isFinite(volume) && previousVolume > 0 ? (volume / previousVolume - 1) * 100 : null;
}

function volumeChangeRate(point, pct, priorPoint, priorPct) {
  if (!priorPoint || !Number.isFinite(pct) || !Number.isFinite(priorPct)) return null;
  const toMinute = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(2));
  return toMinute(point.time) - toMinute(priorPoint.time) === 1 ? pct - priorPct : null;
}

function volumeComparisonLabel(latest, previous, currency) {
  const time = `${latest.time.slice(0, 2)}:${latest.time.slice(2)}`;
  if (!previous) return `${time} 较上日同期暂无数据`;
  const pct = volumeChangePercent(latest.volume, previous.volume);
  const change = pct === null ? '量变化不可算' :
    pct === 0 ? '成交量持平' : `${pct > 0 ? '放量' : '缩量'} ${Math.abs(pct).toFixed(2)}%`;
  const amount = latest.amount - previous.amount;
  const difference = Number.isFinite(amount) ?
    ` · 成交额 ${amount < 0 ? '−' : '+'}${(Math.abs(amount) / 1e8).toFixed(2)} 亿${currency}` : '';
  return `${time} 较上日 ${change}${difference}`;
}

function drawVolumeComparison(data, visible, toX, code, start) {
  const cached = minuteHistoryCache.get(code);
  const history = cached?.date === data.date ? cached.days : null;
  const hoverIndex = chartHover ? chartIndexAtX(chartHover.x, lastGeom, chartCanvas.clientWidth) : -1;
  const point = visible[hoverIndex] || data.points[data.points.length - 1];
  const previous = history?.[0]?.points;
  const hk = /^hk/i.test(code);
  const unit = hk ? '股' : '手';
  volumeComparisonSummary.textContent = history?.length ?
    volumeComparisonLabel(point, previous.get(point.time), hk ? '港元' : '元') :
    (history || !/^\d{8}$/.test(data.date) ? '暂无历史分时量' : '正在加载历史分时量…');
  const changes = visible.map((point) => volumeChangePercent(point.volume, previous?.get(point.time)?.volume));
  const priorPoint = data.points[start - 1];
  const priorPct = priorPoint && volumeChangePercent(priorPoint.volume, previous?.get(priorPoint.time)?.volume);
  const rates = visible.map((point, i) => volumeChangeRate(
    point, changes[i], i > 0 ? visible[i - 1] : priorPoint, i > 0 ? changes[i - 1] : priorPct
  ));
  const change = setupCanvas(volumeChangeCanvas);
  if (change.h > 8) {
    drawVolumeChangeCurve(change.ctx, changes, hoverIndex, toX, 3, change.h - 2, 10, change.w - 10);
  }
  const rate = setupCanvas(volumeRateCanvas);
  const timeAxisHeight = 12;
  if (rate.h > 10) {
    const value = rates[hoverIndex < 0 ? rates.length - 1 : hoverIndex];
    rate.ctx.fillStyle = C_TEXT;
    const label = Number.isFinite(value) ? `${value > 0 ? '+' : ''}${value.toFixed(2)}` : '—';
    rate.ctx.fillText(`速率 ${label} 个百分点/分钟`, 10, 10);
  }
  if (rate.h > timeAxisHeight + 15) {
    drawVolumeChangeCurve(rate.ctx, rates, hoverIndex, toX, 13, rate.h - timeAxisHeight, 10, rate.w - 10, true);
    const labelTime = (time) => `${time.slice(0, 2)}:${time.slice(2)}`;
    const startLabel = labelTime(visible[0].time);
    const endLabel = labelTime(visible[visible.length - 1].time);
    rate.ctx.fillStyle = C_TEXT;
    rate.ctx.fillText(startLabel, toX(0), rate.h - 2);
    if (visible.length > 1) {
      rate.ctx.fillText(endLabel, toX(visible.length - 1) - rate.ctx.measureText(endLabel).width, rate.h - 2);
    }
  } else if (rate.h > 17) {
    drawVolumeChangeCurve(rate.ctx, rates, hoverIndex, toX, 11, rate.h - 2, 10, rate.w - 10, true);
  }
  const { ctx, w, h } = setupCanvas(volumeComparisonCanvas);
  if (w < 40 || h < 19) return;
  const times = visible.map((point) => point.time);
  const series = [
    { label: '本日', color: C_UP, values: visible.map((point) => point.volume) },
  ];
  if (previous) {
    series.push({ label: '上日', color: C_DOWN, values: times.map((time) => previous.get(time)?.volume) });
    if (history.length > 1) {
      series.push({
        label: `近${history.length}日均量`, color: C_TEXT, dash: [3, 2],
        values: times.map((time) => {
          const volumes = history.map((day) => day.points.get(time)?.volume);
          if (volumes.every(Number.isFinite)) return volumes.reduce((sum, volume) => sum + volume, 0) / volumes.length;
        }),
      });
    }
  }
  const top = 15;
  const bottom = h - 3;
  if (bottom <= top) return;
  const left = 10;
  const right = w - 10;
  const max = Math.max(1, ...series.flatMap((line) => line.values.filter(Number.isFinite)));
  const y = (value) => bottom - (bottom - top) * value / max;
  ctx.strokeStyle = C_GRID;
  [top, y(max / 2), bottom].forEach((level) => {
    ctx.beginPath();
    ctx.moveTo(left, level);
    ctx.lineTo(right, level);
    ctx.stroke();
  });
  let legendX = left;
  series.forEach(({ label, color, dash, values }) => {
    ctx.fillStyle = color;
    const selected = values[hoverIndex];
    const legend = hoverIndex < 0 ? label :
      `${label} ${Number.isFinite(selected) ? formatRangeQuantity(selected) + unit : '—'}`;
    ctx.fillText(legend, legendX, 11);
    legendX += ctx.measureText(legend).width + 12;
    ctx.strokeStyle = color;
    ctx.setLineDash(dash || []);
    ctx.beginPath();
    // 各日按时间对齐，缺少的时间点不作零量处理。
    let started = false;
    values.forEach((value, index) => {
      if (!Number.isFinite(value)) return;
      if (started) ctx.lineTo(toX(index), y(value));
      else ctx.moveTo(toX(index), y(value));
      started = true;
    });
    ctx.stroke();
    const markerIndex = hoverIndex >= 0 ? hoverIndex : times.length === 1 ? 0 : -1;
    if (Number.isFinite(values[markerIndex])) {
      ctx.beginPath();
      ctx.arc(toX(markerIndex), y(values[markerIndex]), 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
  });
  ctx.setLineDash([]);
  ctx.fillStyle = C_TEXT;
  const maxLabel = `${max >= 10000 ? `${(max / 10000).toFixed(1)}万` : Math.ceil(max)}${unit}`;
  const maxLabelWidth = ctx.measureText(maxLabel).width;
  if (right - maxLabelWidth >= legendX) ctx.fillText(maxLabel, right - maxLabelWidth, 11);
}

function drawVolumeChangeCurve(ctx, changes, hoverIndex, toX, top, bottom, left, right, isRate = false) {
  const values = changes.filter(Number.isFinite);
  if (!values.length) return;
  const step = isRate ? 0.1 : 5;
  const maxAbs = Number((Math.ceil(Math.max(step, ...values.map(Math.abs)) / step) * step).toFixed(1));
  const zeroY = (top + bottom) / 2;
  const toY = (pct) => zeroY - pct / maxAbs * (bottom - top) / 2;
  const stroke = (x1, y1, x2, y2, color) => {
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  };
  ctx.save();
  ctx.setLineDash([2, 3]);
  stroke(left, zeroY, right, zeroY, C_TEXT);
  ctx.setLineDash([]);
  ctx.lineWidth = 2;
  const color = (pct) => pct > 0 ? C_UP : pct < 0 ? C_DOWN : C_TEXT;
  changes.forEach((value, index) => {
    if (!Number.isFinite(value)) return;
    const prev = changes[index - 1];
    const x = toX(index);
    const y = toY(value);
    if (Number.isFinite(prev)) {
      const prevX = toX(index - 1);
      const prevY = toY(prev);
      if (prev * value < 0) {
        const crossX = prevX + (x - prevX) * prev / (prev - value);
        stroke(prevX, prevY, crossX, zeroY, color(prev));
        stroke(crossX, zeroY, x, y, color(value));
      } else {
        stroke(prevX, prevY, x, y, color(value || prev));
      }
    }
    if (index === hoverIndex || (!Number.isFinite(prev) && !Number.isFinite(changes[index + 1]))) {
      ctx.fillStyle = color(value);
      ctx.beginPath();
      ctx.arc(x, y, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
  });
  ctx.fillStyle = C_TEXT;
  ctx.textAlign = 'right';
  const suffix = isRate ? '' : '%';
  if (bottom - top >= 28) ctx.fillText(`+${maxAbs}${suffix}`, right, top + 9);
  if (!isRate || bottom - top >= 15) ctx.fillText(isRate ? '0' : '同期 0%', right, zeroY - 2);
  if (bottom - top >= 28) ctx.fillText(`−${maxAbs}${suffix}`, right, bottom - 2);
  ctx.restore();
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

function calcMinuteAverages(points, isIndex) {
  if (isIndex) {
    let total = 0;
    return points.map((point, i) => {
      total += point.price;
      return total / (i + 1);
    });
  }
  const lotFactor = calcLotFactor(points);
  return points.map((point) => lotFactor && point.volume > 0 && point.amount > 0
    ? point.amount / point.volume / lotFactor : null);
}

function drawMinute(ctx, w, h, data, points, prevVol, dec) {
  const { prevClose } = data;
  const padL = 10;
  const padR = 10;
  const padT = 10;
  const volH = Math.round(h * 0.18);
  const chartH = Math.max(1, h - padT - volH - 22);
  const pcts = points.map((p) => (p.price / prevClose - 1) * 100);
  const prices = data.points.map((point) => point.price);
  const high = Math.max(...prices);
  const low = Math.min(...prices);
  const flatPadding = high === low ? 10 ** -dec : 0;
  const axisHigh = high + flatPadding;
  const axisLow = low - flatPadding;
  const scale = chartH / (axisHigh - axisLow);
  const toX = (i) => padL + (i / Math.max(points.length - 1, 1)) * (w - padL - padR);
  const toY = (price) => padT + (axisHigh - price) * scale;

  ctx.strokeStyle = C_GRID;
  ctx.lineWidth = 1;
  [0.25, 0.5, 0.75].forEach((fraction) => {
    const y = padT + chartH * fraction;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
  });
  const showPrevClose = prevClose >= axisLow && prevClose <= axisHigh;
  if (showPrevClose) {
    const y = toY(prevClose);
    ctx.strokeStyle = C_TEXT;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
  }

  // 均价线（黄色）
  const avgPcts = new Array(points.length).fill(null);
  if (points.some((point) => Number.isFinite(point.avgPrice))) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, padT, w - padL - padR, chartH);
    ctx.clip();
    ctx.strokeStyle = C_AVG;
    ctx.lineWidth = 1;
    ctx.beginPath();
    let started = false;
    points.forEach((p, i) => {
      if (!Number.isFinite(p.avgPrice)) return;
      const avgPct = (p.avgPrice / prevClose - 1) * 100;
      avgPcts[i] = avgPct;
      if (!started) {
        ctx.moveTo(toX(i), toY(p.avgPrice));
        started = true;
      } else {
        ctx.lineTo(toX(i), toY(p.avgPrice));
      }
    });
    ctx.stroke();
    ctx.restore();
  }

  // 价格折线（按段涨跌着色）
  ctx.lineWidth = 1.4;
  for (let i = 0; i < points.length - 1; i++) {
    ctx.strokeStyle = pcts[i + 1] >= pcts[i] ? C_UP : C_DOWN;
    ctx.beginPath();
    ctx.moveTo(toX(i), toY(points[i].price));
    ctx.lineTo(toX(i + 1), toY(points[i + 1].price));
    ctx.stroke();
  }
  const lastPct = pcts[pcts.length - 1];
  const currentPrice = points[points.length - 1].price;
  const currentPriceY = toY(currentPrice);
  const currentPriceColor = lastPct >= 0 ? C_UP : C_DOWN;
  setFooterCurrentPrice(currentPrice, dec, lastPct);
  ctx.save();
  ctx.strokeStyle = currentPriceColor;
  ctx.globalAlpha = 0.75;
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(padL, currentPriceY);
  ctx.lineTo(w - padR, currentPriceY);
  ctx.stroke();
  ctx.restore();

  ctx.fillStyle = lastPct >= 0 ? C_UP : C_DOWN;
  ctx.beginPath();
  ctx.arc(toX(points.length - 1), currentPriceY, 2.2, 0, Math.PI * 2);
  ctx.fill();

  // 左侧标注 MAX/MIN/0
  ctx.fillStyle = C_TEXT;
  const maxPct = (high / prevClose - 1) * 100;
  const minPct = (low / prevClose - 1) * 100;
  ctx.fillText(`MAX ${sign(maxPct)}${maxPct.toFixed(2)}%`, padL, Math.max(8, toY(high) - 4));
  ctx.fillText(`MIN ${sign(minPct)}${minPct.toFixed(2)}%`, padL, Math.min(h - volH - 12, toY(low) + 10));
  if (showPrevClose) ctx.fillText('0%', padL, Math.min(h - volH - 12, toY(prevClose) + 10));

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

  chartLegendEl.textContent = `显示 ${points.length}/${data.points.length} · 昨收 ${fmtPrice(prevClose, dec)}  ${lastPct >= 0 ? '+' : ''}${lastPct.toFixed(2)}%`;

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
    valueOfY: (y) => axisHigh - (y - padT) / scale,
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

function drawSubchart(ctx, type, bars, indicators, x, y, width, height, toX, bw) {
  const title = type === 'macd' ? 'MACD' : type === 'kdj' ? 'KDJ' : 'VOL';
  const frame = drawPanelFrame(ctx, x, y, width, height, title);
  const top = frame.top;
  const bottom = frame.bottom;
  const innerH = Math.max(bottom - top, 1);
  if (type === 'volume') {
    const maxVolume = Math.max(...bars.map((b) => b.volume), 1);
    const barWidth = Math.max(bw * 0.64, 2);
    bars.forEach((bar, i) => {
      const barH = Math.max(1, (bar.volume / maxVolume) * (innerH - 3));
      ctx.fillStyle = bar.close >= bar.open ? C_UP : C_DOWN;
      ctx.globalAlpha = 0.7;
      ctx.fillRect(toX(i) - barWidth / 2, bottom - barH, barWidth, barH);
      ctx.globalAlpha = 1;
    });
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
    drawSubchart(ctx, type, bars, indicators, padL, y, w - padL - padR, subH, toX, bw);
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
      settings.maPeriods.forEach((period, maIndex) => lines.push(`MA${period} ${fmtPrice(indicators.ma[maIndex][i], dec)}`));
      lines.push(`DIF ${indicators.macd.dif[i].toFixed(3)} DEA ${indicators.macd.dea[i].toFixed(3)} MACD ${indicators.macd.hist[i].toFixed(3)}`);
      lines.push(`K ${indicators.kdj.k[i].toFixed(2)} D ${indicators.kdj.d[i].toFixed(2)} J ${indicators.kdj.j[i].toFixed(2)}`);
      return lines;
    },
  };
}

function resetRangeSelection() {
  rangeSelection = { mode: null, date: null, startKey: null, endKey: null };
  rangeDragState = null;
  rangeStatsEl.style.display = 'none';
}

function chartIndexAtX(x, geom, width) {
  const plotWidth = Math.max(width - geom.padL - geom.padR, 1);
  const index = geom.mode === 'minute'
    ? Math.round(((x - geom.padL) / plotWidth) * (geom.n - 1))
    : Math.floor(((x - geom.padL) / plotWidth) * geom.n);
  return Math.max(0, Math.min(geom.n - 1, index));
}

function rangePointKey(point, mode) {
  return String(mode === 'minute' ? point.time : point.date);
}

function rangePointLabel(point, mode) {
  if (mode === 'minute') return `${point.time.slice(0, 2)}:${point.time.slice(2, 4)}`;
  const date = String(point.date);
  if (/^\d{12}$/.test(date)) return `${date.slice(4, 6)}-${date.slice(6, 8)} ${date.slice(8, 10)}:${date.slice(10, 12)}`;
  if (/^\d{8}$/.test(date)) return `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
  return date;
}

function formatRangeQuantity(value) {
  if (!Number.isFinite(value)) return '--';
  if (Math.abs(value) >= 1e8) return `${(value / 1e8).toFixed(2)}亿`;
  if (Math.abs(value) >= 1e4) return `${(value / 1e4).toFixed(2)}万`;
  return String(Number(value.toFixed(2)));
}

function calculateRangeStats(data, mode, startIndex, endIndex) {
  const items = mode === 'minute' ? data.points : data;
  const start = items[startIndex];
  const end = items[endIndex];
  const first = Math.min(startIndex, endIndex);
  const last = Math.max(startIndex, endIndex);
  const selected = items.slice(first, last + 1);
  const startPrice = mode === 'minute' ? start.price : start.close;
  const endPrice = mode === 'minute' ? end.price : end.close;
  const high = Math.max(...selected.map((item) => mode === 'minute' ? item.price : (Number.isFinite(item.high) ? item.high : item.close)));
  const low = Math.min(...selected.map((item) => mode === 'minute' ? item.price : (Number.isFinite(item.low) ? item.low : item.close)));
  const basePrice = mode === 'minute' ? items[first].price : items[first].close;
  const volume = mode === 'minute'
    ? Math.max(0, items[last].volume - (first > 0 ? items[first - 1].volume : 0))
    : selected.reduce((sum, item) => sum + item.volume, 0);
  return {
    startLabel: rangePointLabel(start, mode),
    endLabel: rangePointLabel(end, mode),
    count: selected.length,
    startPrice,
    endPrice,
    change: endPrice - startPrice,
    percent: startPrice > 0 ? (endPrice / startPrice - 1) * 100 : 0,
    high,
    low,
    amplitude: basePrice > 0 ? (high - low) / basePrice * 100 : 0,
    volume,
  };
}

function drawRangeSelection(ctx, width, data, mode) {
  if (rangeSelection.startKey == null) {
    rangeStatsEl.style.display = 'none';
    return;
  }
  if (rangeSelection.mode !== mode || (mode === 'minute' && rangeSelection.date !== String(data.date || ''))) {
    resetRangeSelection();
    return;
  }
  const items = mode === 'minute' ? data.points : data;
  const start = items.findIndex((item) => rangePointKey(item, mode) === rangeSelection.startKey);
  const end = rangeSelection.endKey == null ? null : items.findIndex((item) => rangePointKey(item, mode) === rangeSelection.endKey);
  if (start < 0 || end === -1) {
    resetRangeSelection();
    return;
  }
  const geom = lastGeom;
  const viewStart = geom.viewStart;
  const viewEnd = viewStart + geom.n - 1;
  ctx.save();
  if (end != null) {
    const firstVisible = Math.max(Math.min(start, end), viewStart);
    const lastVisible = Math.min(Math.max(start, end), viewEnd);
    if (firstVisible <= lastVisible) {
      const x1 = geom.toX(firstVisible - viewStart);
      const x2 = geom.toX(lastVisible - viewStart);
      const halfBar = mode === 'minute' ? 0 : (width - geom.padL - geom.padR) / geom.n / 2;
      ctx.fillStyle = 'rgba(240,200,40,0.12)';
      ctx.fillRect(Math.max(geom.padL, x1 - halfBar), geom.padT, Math.max(2, x2 - x1 + halfBar * 2), geom.chartH);
    }
  }
  [start, end].forEach((index, marker) => {
    if (index == null || index < viewStart || index > viewEnd) return;
    const x = geom.toX(index - viewStart);
    ctx.strokeStyle = '#f0c828';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x, geom.padT);
    ctx.lineTo(x, geom.padT + geom.chartH);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#f0c828';
    ctx.fillRect(x - 7, geom.padT, 14, 14);
    ctx.fillStyle = '#101014';
    ctx.fillText(String(marker + 1), x - 3, geom.padT + 10);
  });
  ctx.restore();
  if (end == null) {
    rangeStatsTextEl.textContent = `起点 ${rangePointLabel(items[start], mode)} · 按住 Shift 拖到终点`;
  } else {
    const stats = calculateRangeStats(data, mode, start, end);
    const dec = data.dec === undefined ? 2 : data.dec;
    const change = `${stats.change >= 0 ? '+' : ''}${stats.change.toFixed(dec)}`;
    const percent = `${stats.percent >= 0 ? '+' : ''}${stats.percent.toFixed(2)}%`;
    rangeStatsTextEl.textContent = `${stats.startLabel} → ${stats.endLabel} · ${stats.count}${mode === 'minute' ? '点' : '根'}\n` +
      `${mode === 'minute' ? '价' : '收'} ${fmtPrice(stats.startPrice, dec)} → ${fmtPrice(stats.endPrice, dec)} · ${change} (${percent})\n` +
      `高 ${fmtPrice(stats.high, dec)} 低 ${fmtPrice(stats.low, dec)} · 振幅 ${stats.amplitude.toFixed(2)}%\n` +
      `量 ${formatRangeQuantity(stats.volume)}`;
  }
  rangeStatsEl.style.display = 'block';
}

/** 十字坐标轴（跟随鼠标，吸附最近的点，左侧标价 + 底部坐标栏显示数据） */
function drawCrosshair(ctx, w, h) {
  const g = lastGeom;
  minuteCrosshairEl.hidden = true;
  if (!g || !chartHover) {
    chartInfoEl.textContent = '';
    return;
  }
  const i = chartIndexAtX(chartHover.x, g, w);
  const cx = g.toX(i);
  const yTop = g.padT;
  const yBot = g.padT + g.chartH;
  // 竖线延伸到量柱基线（与成交量柱区域连通）
  const vLineEnd = g.volBase && g.volBase > yBot ? g.volBase : yBot;

  if (g.mode === 'minute') {
    const top = chartCanvas.offsetTop + yTop;
    const rateHeight = volumeRateCanvas.clientHeight;
    const bottom = volumeRateCanvas.offsetTop + volumeRateCanvas.clientTop + rateHeight - (rateHeight > 27 ? 12 : 2);
    minuteCrosshairEl.style.left = `${chartCanvas.offsetLeft + cx}px`;
    minuteCrosshairEl.style.top = `${top}px`;
    minuteCrosshairEl.style.height = `${Math.max(vLineEnd, bottom - top)}px`;
    minuteCrosshairEl.hidden = false;
  }
  chartInfoEl.textContent = g.infoLines(i).join(' ');
  if (chartHover.inVolumeComparison) return;
  const cy = Math.min(Math.max(chartHover.y, yTop), yBot);

  ctx.save();
  ctx.strokeStyle = document.body.classList.contains('light-background') ? 'rgba(0,0,0,0.48)' : 'rgba(255,255,255,0.55)';
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  if (g.mode !== 'minute') {
    ctx.beginPath();
    ctx.moveTo(cx, yTop);
    ctx.lineTo(cx, vLineEnd);
    ctx.stroke();
  }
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

}

async function drawChart() {
  const code = chartCode;
  const mode = chartMode;
  if (!code) return;
  const requestKey = `${code}:${mode}`;
  if (chartLoading.has(requestKey)) return;
  chartLoading.add(requestKey);
  let data;
  try {
    data = await fetchChartData(code, mode);
  } catch (err) {
    if (chartCode !== code || chartMode !== mode) return;
    console.error('图表数据获取失败', err.message);
    lastChartData = null;
    volumeComparisonEl.hidden = true;
    rangeStatsEl.style.display = 'none';
    const { ctx, w } = setupCanvas();
    ctx.fillStyle = C_TEXT;
    ctx.fillText('数据获取失败', 10, 20);
    const detail = String(err.message || '').replace(/\s+/g, ' ').slice(0, 100);
    if (detail) ctx.fillText(detail, 10, 36, Math.max(0, w - 20));
    return;
  } finally {
    chartLoading.delete(requestKey);
  }
  if (chartCode !== code || chartMode !== mode) return;
  if (!data || (mode === 'minute' && (!data.points || !data.points.length)) || (mode !== 'minute' && !data.length)) {
    lastChartData = null;
    volumeComparisonEl.hidden = true;
    rangeStatsEl.style.display = 'none';
    const { ctx } = setupCanvas();
    ctx.fillStyle = C_TEXT;
    ctx.fillText('暂无数据', 10, 20);
    return;
  }
  lastChartData = data;
  if (mode === 'minute') loadMinuteHistory(code, data.date);
  renderChart();
}
function renderChart() {
  if (!chartCode || !lastChartData) return;
  const mode = chartMode;
  const data = lastChartData;
  // 数据与当前周期类型不匹配（切换/打开期间的陈旧数据）→ 不绘制，避免崩溃
  if (mode === 'minute') {
    if (!data.points || !data.points.length) return;
  } else {
    if (!Array.isArray(data) || !data.length) return;
  }
  volumeComparisonEl.hidden = mode !== 'minute';
  rangeStatsEl.style.bottom = `${22 + volumeComparisonEl.offsetHeight}px`;
  const { ctx, w, h } = setupCanvas();
  if (mode === 'minute') {
    minuteMax = data.points.length;
    if (minuteCount === 0 || minuteCount > minuteMax) minuteCount = minuteMax;
    minuteOffset = Math.min(minuteOffset, Math.max(0, minuteMax - minuteCount));
    const end = data.points.length - minuteOffset;
    const start = Math.max(0, end - minuteCount);
    const prevVol = start > 0 ? data.points[start - 1].volume || 0 : 0;
    const visible = data.points.slice(start, end);
    drawMinute(ctx, w, h, data, visible, prevVol, data.dec);
    lastGeom.viewStart = start;
    drawVolumeComparison(data, visible, lastGeom.toX, chartCode, start);
  } else {
    clearFooterCurrentPrice();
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
    lastGeom.viewStart = start;
  }
  drawRangeSelection(ctx, w, data, mode);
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

function chartItemsForGroup(groupName) {
  let members;
  if (groupName === '__rest__') {
    const grouped = new Set(cfg.groupStocks.flatMap((codes) => Array.isArray(codes) ? codes : []));
    members = (lastQuotes || []).filter((quote) => !grouped.has(quote.code));
    if (uiState.stockSortMode !== 'default') members.sort(compareStocks);
  } else {
    const group = currentGroups.find((item) => item.name === groupName);
    members = group ? group.members : [];
  }
  return members.map(({ code, name }) => ({ code, name }));
}

function adjacentChartItem(items, code, step) {
  if (items.length < 2) return null;
  const index = items.findIndex((item) => item.code === code);
  return index < 0 ? null : items[(index + step + items.length) % items.length];
}

function switchChartStock(step) {
  const next = adjacentChartItem(chartGroupItems, chartCode, step);
  if (next) openChart(next.code, next.name);
}

function setChartPeriod(mode) {
  if (!CHART_PERIODS.includes(mode)) return;
  clearFooterCurrentPrice();
  resetRangeSelection();
  chartMode = mode;
  volumeComparisonEl.hidden = true;
  uiState.chartPeriod = mode;
  saveUIState();
  minuteOffset = 0;
  klineOffset = 0;
  chartHover = null;
  lastChartData = null;
  chartInfoEl.textContent = '';
  syncChartTabs();
  chartView.focus({ preventScroll: true });
  drawChart();
}

function switchChartPeriod(step) {
  const index = CHART_PERIODS.indexOf(chartMode);
  if (index < 0) return;
  setChartPeriod(CHART_PERIODS[(index + step + CHART_PERIODS.length) % CHART_PERIODS.length]);
}

function openChart(code, name, groupName) {
  volumeComparisonEl.hidden = true;
  resetRangeSelection();
  clearFooterCurrentPrice();
  if (groupName !== undefined) {
    chartGroupItems = chartItemsForGroup(groupName);
    chartMode = uiState.chartPeriod || 'minute';
  }
  chartCode = code;
  chartName = name;
  chartTitleEl.textContent = `${name} ${code}`;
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
  syncSearchBar();
  chartView.classList.add('show');
  chartView.focus({ preventScroll: true });
  drawChart();
}

function closeChart() {
  resetRangeSelection();
  clearFooterCurrentPrice();
  chartView.classList.remove('show');
  document.getElementById('list').style.display = '';
  chartCode = null;
  chartGroupItems = [];
  syncSearchBar();
  chartHover = null;
  chartInfoEl.textContent = '';
  if (lastQuotes) render(lastQuotes);
}

document.getElementById('chartBack').addEventListener('click', closeChart);
document.getElementById('chartPeriod').addEventListener('change', (e) => {
  if (!chartCode) return;
  e.target.blur();
  setChartPeriod(e.target.value);
});
window.addEventListener('resize', () => {
  if (chartCode) drawChart();
});

// 十字坐标轴 + 拖拽平移：pointerdown 记录起点，拖动按像素换算平移量，松开结束
document.getElementById('rangeClear').addEventListener('click', () => {
  resetRangeSelection();
  if (lastChartData && chartCode) renderChart();
});

chartCanvas.addEventListener('pointerdown', (e) => {
  if (e.shiftKey && e.button === 0) {
    e.preventDefault();
    const geom = lastGeom;
    if (!geom || !lastChartData) return;
    const rect = chartCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (x < geom.padL || x > rect.width - geom.padR || y < geom.padT || y > geom.padT + geom.chartH) return;
    const items = chartMode === 'minute' ? lastChartData.points : lastChartData;
    const item = items[geom.viewStart + chartIndexAtX(x, geom, rect.width)];
    if (!item) return;
    const key = rangePointKey(item, chartMode);
    const date = chartMode === 'minute' ? String(lastChartData.date || '') : null;
    const canCompleteExistingStart = rangeSelection.startKey != null && rangeSelection.endKey == null &&
      rangeSelection.mode === chartMode && (chartMode !== 'minute' || rangeSelection.date === date);
    if (!canCompleteExistingStart) {
      rangeSelection = { mode: chartMode, date, startKey: key, endKey: null };
    } else {
      rangeSelection.endKey = key;
    }
    rangeDragState = { pointerId: e.pointerId, mode: chartMode, date, startKey: rangeSelection.startKey };
    chartHover = { x, y };
    chartCanvas.setPointerCapture(e.pointerId);
    renderChart();
    return;
  }
  dragState = {
    startX: e.clientX,
    minuteOffset,
    klineOffset,
  };
  chartCanvas.setPointerCapture(e.pointerId);
});
chartCanvas.addEventListener('pointermove', (e) => {
  if (rangeDragState) {
    if (!e.shiftKey) {
      finishRangeDrag();
      return;
    }
    const geom = lastGeom;
    if (!geom || !lastChartData || chartMode !== rangeDragState.mode) {
      finishRangeDrag();
      return;
    }
    const rect = chartCanvas.getBoundingClientRect();
    const x = Math.max(geom.padL, Math.min(rect.width - geom.padR, e.clientX - rect.left));
    const y = Math.max(geom.padT, Math.min(geom.padT + geom.chartH, e.clientY - rect.top));
    const items = chartMode === 'minute' ? lastChartData.points : lastChartData;
    const item = items[geom.viewStart + chartIndexAtX(x, geom, rect.width)];
    if (item) {
      rangeSelection.endKey = rangePointKey(item, chartMode);
      chartHover = { x, y };
      renderChart();
    }
    return;
  }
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
function finishRangeDrag() {
  if (!rangeDragState) return;
  const pointerId = rangeDragState.pointerId;
  rangeDragState = null;
  try {
    if (chartCanvas.hasPointerCapture(pointerId)) chartCanvas.releasePointerCapture(pointerId);
  } catch (err) {
    /* ignore */
  }
  if (lastChartData && chartCode) renderChart();
}
const endDrag = (e) => {
  finishRangeDrag();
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
window.addEventListener('keyup', (e) => {
  if (e.key === 'Shift') finishRangeDrag();
});
window.addEventListener('blur', finishRangeDrag);
function clearChartHover() {
  if (!dragState && !rangeDragState && chartHover) {
    chartHover = null;
    if (lastChartData && chartCode) renderChart();
  }
}
chartCanvas.addEventListener('pointerleave', clearChartHover);
for (const canvas of [volumeComparisonCanvas, volumeChangeCanvas, volumeRateCanvas]) {
  canvas.addEventListener('pointermove', (e) => {
    if (!chartCode || !lastChartData || chartMode !== 'minute') return;
    chartHover = { x: e.clientX - chartCanvas.getBoundingClientRect().left, inVolumeComparison: true };
    renderChart();
  });
  canvas.addEventListener('pointerleave', clearChartHover);
}

// 图表打开期间跟随轮询刷新（分时实时更新，K线走缓存重绘）
setInterval(() => {
  if (chartCode) drawChart();
}, POLL_INTERVAL);

setInterval(tick, POLL_INTERVAL);
