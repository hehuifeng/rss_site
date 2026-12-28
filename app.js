// Paper Tracker — 前端逻辑
// 数据库加载:多源候选(OSS → 同源 gz → 备用线路),流式下载 + DecompressionStream 解压;
// Service Worker 负责壳与数据库缓存(sw.js);筛选状态同步到 URL query。

// ===== 配置 =====
// 阿里云 OSS 主数据源(每日 06:00 cron 上传;bucket 公共读,CORS 限定两个站点来源)
const OSS_DB_URL = 'https://paper-tracker-data.oss-cn-shanghai.aliyuncs.com/rss_state/rss_state.db.gz';
const FALLBACK_DB_URL = 'https://paper.huifeng.he.cn/data/rss_state.db.gz';
// sql.js 引擎(654KB wasm)也从 OSS 拉:paper.huifeng.he.cn 同源路径前置 CF 免费版,
// 晚高峰国际链路拥堵时 654KB 会卡死在「正在初始化数据库引擎」(OSS 上海直连毫秒级)
const OSS_ENGINE_BASE = 'https://paper-tracker-data.oss-cn-shanghai.aliyuncs.com/engine/';

let db, SQL;
let PAGE = 1,
  PAGE_SIZE = 30;
let TOTAL_PAGES = 1;

const state = {
  bilingual: false,
  sort: 'date-desc',
};

// 类型归一化:同一含义的变体在下拉中合并显示,筛选时展开为 IN 查询
const TYPE_CANON = {
  'News And Views': 'News & Views',
  'Research Briefings': 'Research Briefing',
};

// ===== 主题切换(自动 / 浅色 / 深色 三态,记住选择) =====
const THEME_KEY = 'pt_theme';
const THEME_ICONS = {
  auto: '<svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M10 2a8 8 0 100 16 8 8 0 000-16zm0 2a6 6 0 000 12V4z" fill-rule="evenodd"/></svg>',
  light:
    '<svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M10 2a1 1 0 011 1v1a1 1 0 11-2 0V3a1 1 0 011-1zm4.95 2.05a1 1 0 010 1.41l-.7.71a1 1 0 11-1.42-1.42l.71-.7a1 1 0 011.41 0zM18 9a1 1 0 110 2h-1a1 1 0 110-2h1zm-2.75 4.24a1 1 0 011.42 1.42l-.71.7a1 1 0 01-1.41-1.41l.7-.71zM10 15a1 1 0 011 1v1a1 1 0 11-2 0v-1a1 1 0 011-1zm-4.24-1.34l-.71.71a1 1 0 01-1.41-1.42l.7-.7a1 1 0 011.42 1.41zM4 10a1 1 0 01-1 1H2a1 1 0 110-2h1a1 1 0 011 1zm.34-4.24a1 1 0 011.42-1.42l.7.71A1 1 0 015.05 6.46l-.71-.7zM10 6a4 4 0 100 8 4 4 0 000-8z" clip-rule="evenodd"/></svg>',
  dark: '<svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M17.29 14.4A8 8 0 016.6 3.7a8.02 8.02 0 1010.7 10.7z"/></svg>',
};
const THEME_NAMES = { auto: '跟随系统', light: '浅色', dark: '深色' };

function themeMode() {
  try {
    return localStorage.getItem(THEME_KEY) || 'auto';
  } catch {
    return 'auto';
  }
}

function applyTheme(mode) {
  const dark =
    mode === 'dark' || (mode === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? '#1c1b18' : '#fcfaf5');
  const btn = document.getElementById('theme-toggle');
  if (btn) {
    btn.innerHTML = THEME_ICONS[mode] || THEME_ICONS.auto;
    const label = `主题：${THEME_NAMES[mode]}（点击切换）`;
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
}

function setupThemeToggle() {
  applyTheme(themeMode());
  // 「跟随系统」模式下,系统切换时实时响应
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if (themeMode() === 'auto') applyTheme('auto');
  });
  const btn = document.getElementById('theme-toggle');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const order = ['auto', 'light', 'dark'];
    const next = order[(order.indexOf(themeMode()) + 1) % order.length];
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {}
    applyTheme(next);
  });
}

// ===== 自包含 sql.js 加载 =====
// 引擎 wasm(654KB):优先 OSS(上海直连,毫秒级;paper 站同源路径前置 CF 免费版,
// 晚高峰国际链路拥堵会卡死),失败回落同源副本(仓库自带,无 CORS 问题)
async function loadEngineBinary() {
  // 本地开发(localhost/127.0.0.1)不在 OSS CORS 白名单,直接走同源省一次无谓报错
  const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  const candidates = isLocal ? ['./sql-wasm.wasm'] : [OSS_ENGINE_BASE + 'sql-wasm.wasm', './sql-wasm.wasm'];
  for (const url of candidates) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.arrayBuffer();
    } catch (_) {}
  }
  throw new Error('sql-wasm.wasm 加载失败(OSS 与同源均不可达)');
}
async function ensureSqlJs() {
  if (typeof initSqlJs === 'function') return;
  await new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = './sql-wasm.js';
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('fallback CDN sql.js 加载失败'));
    document.head.appendChild(s);
  });
  if (typeof initSqlJs !== 'function') {
    throw new Error('initSqlJs 未定义，请确认 sql-wasm.js/sql-wasm.wasm 放在站点根目录或网络可达');
  }
}

// ===== 访问统计(服务端) =====
const _M = 'https://paper.huifeng.he.cn/api/metrics';

function getUvId() {
  const LS = window.localStorage;
  const KEY = 'uv_id';
  let id = LS.getItem(KEY);
  if (!id) {
    id = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    LS.setItem(KEY, id);
  }
  return id;
}

async function _post(url, obj, signal) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(obj),
    keepalive: true,
    signal,
  });
}

function trackClick(action) {
  _post(`${_M}/click`, { a: action }).catch(() => {});
}

// /visit already returns both totals. Never replay a write after an ambiguous timeout.
async function readStats(recordVisit) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = recordVisit
      ? await _post(`${_M}/visit`, { uv_id: getUvId() }, controller.signal)
      : await fetch(`${_M}/stats`, { signal: controller.signal, cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const pv = recordVisit ? data.pv_total : data.pv;
    const uv = recordVisit ? data.uv_total : data.uv;
    if (![pv, uv].every((n) => Number.isSafeInteger(n) && n >= 0)) throw new Error('Invalid stats');
    return `浏览 ${pv} · 访客 ${uv}`;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSiteStats(recordVisit = false) {
  const bar = document.getElementById('site-stats');
  if (!bar) return;
  bar.textContent = '正在读取访问统计…';
  try {
    bar.textContent = await readStats(recordVisit);
  } catch {
    // Includes disabled localStorage, which prevents creating the visit identifier.
    if (recordVisit) return fetchSiteStats();
    const retry = document.createElement('button');
    retry.id = 'stats-retry';
    retry.textContent = '重试';
    retry.setAttribute('aria-label', '重新读取访问统计');
    bar.textContent = '暂时无法读取访问统计　';
    bar.append(retry);
    function refresh() {
      window.removeEventListener('online', refresh);
      fetchSiteStats();
    }
    retry.onclick = refresh;
    window.addEventListener('online', refresh, { once: true });
  }
}

function trackVisits() {
  return fetchSiteStats(true);
}
window.trackVisits = trackVisits;

// ===== 工具函数 =====
function fmtDate(s) {
  if (!s) return '';
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (!m) return '';
  const day = new Date(m[1] + 'T00:00:00Z');
  return Number.isFinite(day.getTime()) && day.toISOString().startsWith(m[1]) ? m[1] : '';
}
function escapeHtml(str) {
  return (str || '').replace(
    /[&<>"']/g,
    (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' })[m],
  );
}

function query(sql, params = {}) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}
function parseTags(raw) {
  if (!raw) return [];
  const s = String(raw).trim();
  if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('"') && s.endsWith('"'))) {
    try {
      const parsed = JSON.parse(s);
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      return Array.from(new Set(arr.map((x) => String(x).trim()).filter(Boolean)));
    } catch (_) {
      /* 退回到普通切分 */
    }
  }
  return Array.from(
    new Set(
      s
        .split(/[,;｜|，；/]+|\s+/g)
        .map((t) => t.replace(/^"+|"+$/g, '').trim())
        .filter(Boolean),
    ),
  );
}
function todayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${da}`;
}
function fmtLocalDateTime(input) {
  if (!input) return '';
  let d;
  if (/^\d{13}$/.test(String(input))) {
    d = new Date(Number(input));
  } else if (/^\d{10}$/.test(String(input))) {
    d = new Date(Number(input) * 1000);
  } else {
    d = new Date(String(input));
  }
  if (isNaN(d)) return String(input);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${da} ${hh}:${mm}`;
}

// 库信息 + 「今日更新 N 篇」角标
function renderLastUpdated() {
  try {
    const row = query(`SELECT COUNT(*) AS n, MAX(last_updated_at) AS ts FROM articles`)[0];
    const today = query(`SELECT COUNT(*) AS n FROM articles WHERE substr(last_updated_at,1,10) = :today`, {
      ':today': todayStr(),
    })[0];
    const el = document.getElementById('db-updated');
    if (el && row) {
      const todayN = today ? Number(today.n) : 0;
      el.innerHTML =
        ` · 更新于 ${escapeHtml(fmtLocalDateTime(row.ts))}` +
        (todayN > 0 ? ` <span class="today-badge">今日更新 ${todayN}</span>` : '');
    }
  } catch (e) {
    console.warn('获取最近更新时间失败：', e);
  }
}

// ===== 数据库加载管线 =====
function buildCandidates() {
  const cands = [];
  if (OSS_DB_URL && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) {
    cands.push({ url: OSS_DB_URL, label: '阿里云 OSS', ttfb: 8000, stall: 20000, hard: 90000 });
  }
  cands.push({
    url: new URL('./data/rss_state.db.gz', location.href).href,
    // 注意:自建域名前置 Cloudflare 免费版,国内访问绕海外回源,TTFB 可能 5-10s,
    // 预算需放宽(stall 看门狗只看相邻 chunk 间隔,持续慢速下载不会被误杀)
    label: '同源镜像',
    ttfb: 12000,
    stall: 25000,
    hard: 120000,
  });
  cands.push({
    url: FALLBACK_DB_URL,
    label: '备用线路',
    ttfb: 20000,
    stall: 30000,
    hard: 180000,
  });
  // 老浏览器(无 DecompressionStream):追加未压缩同源文件(仅自建部署存在)
  if (!('DecompressionStream' in window)) {
    cands.push({
      url: new URL('./data/rss_state.db', location.href).href,
      label: '同源(未压缩)',
      ttfb: 8000,
      stall: 30000,
      hard: 150000,
    });
  }
  return cands;
}

function summarizeErr(err) {
  const reason = String((err && err.message) || err || '');
  if (/ttfb/i.test(reason)) return '响应超时';
  if (/stall/i.test(reason)) return '传输中断';
  if (/hard/i.test(reason)) return '总超时';
  if (/HTTP \d+/.test(reason)) return reason;
  if (/Failed to fetch|NetworkError|CORS/i.test(reason)) return '网络不可达';
  return reason || '未知错误';
}

async function loadDb(onProgress) {
  const attempts = [];
  for (const c of buildCandidates()) {
    try {
      const buf = await fetchDbWithProgress(c, onProgress);
      console.info(`[db] loaded from ${c.label} (${buf.length} bytes)`);
      return buf;
    } catch (err) {
      attempts.push({ label: c.label, err: summarizeErr(err) });
      console.warn(`[db] ${c.label} failed:`, err);
    }
  }
  const e = new Error('所有数据源均失败');
  e.attempts = attempts;
  throw e;
}

function makeCounter(onBytes) {
  return new TransformStream({
    transform(chunk, ctrl) {
      onBytes(chunk.length);
      ctrl.enqueue(chunk);
    },
  });
}

// 把魔数嗅探时读走的首块拼回流头
function prependChunk(firstChunk, body) {
  return new ReadableStream({
    async start(ctrl) {
      ctrl.enqueue(firstChunk);
      const r = body.getReader();
      try {
        while (true) {
          const { done, value } = await r.read();
          if (done) break;
          ctrl.enqueue(value);
        }
        ctrl.close();
      } catch (e) {
        ctrl.error(e);
      }
    },
  });
}

async function fetchDbWithProgress(cand, onProgress) {
  const ac = new AbortController();
  let timer = setTimeout(() => ac.abort('ttfb'), cand.ttfb);
  const hardTimer = setTimeout(() => ac.abort('hard'), cand.hard);
  const armStall = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ac.abort('stall'), cand.stall);
  };

  let res;
  try {
    res = await fetch(cand.url, { signal: ac.signal, cache: 'no-cache' });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    clearTimeout(hardTimer);
    ac.abort(); // 释放连接,不读 body
    throw new Error(`HTTP ${res.status}`);
  }

  const total = parseInt(res.headers.get('Content-Length') || '', 10) || 0;
  let received = 0;
  const headReader = res.body.getReader();
  const head = await headReader.read();
  headReader.releaseLock(); // 解锁,让 prependChunk 能重新 getReader
  if (head.done || !head.value || !head.value.length) throw new Error('空响应');
  // 魔数嗅探:是 gzip 才解压;对「服务器已透明解压/未压缩源」免疫
  const isGz = head.value[0] === 0x1f && head.value[1] === 0x8b;

  let stream = prependChunk(head.value, res.body).pipeThrough(
    makeCounter((n) => {
      armStall();
      received += n;
      onProgress(received, total);
    }),
  );
  if (isGz) {
    if (!('DecompressionStream' in window)) throw new Error('浏览器不支持 gzip 解压');
    stream = stream.pipeThrough(new DecompressionStream('gzip'));
  }
  try {
    return await readAllIntoGrowingBuffer(stream.getReader());
  } finally {
    clearTimeout(hardTimer);
    clearTimeout(timer);
  }
}

// 预扩容缓冲:16MB 起步 ×1.6 增长,避免 chunks 数组 + 二次拼接拷贝
async function readAllIntoGrowingBuffer(reader) {
  let cap = 16 << 20,
    len = 0;
  let buf = new Uint8Array(cap);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (len + value.length > cap) {
      while (len + value.length > cap) cap = Math.ceil(cap * 1.6);
      const nb = new Uint8Array(cap);
      nb.set(buf.subarray(0, len));
      buf = nb;
    }
    buf.set(value, len);
    len += value.length;
  }
  return buf.subarray(0, len);
}

// 等待 SW 接管(上限 1.2s):让首次访问的 db 下载也流经 SW 入缓存
function waitSwControlOrTimeout(ms) {
  if (!('serviceWorker' in navigator)) return Promise.resolve();
  if (navigator.serviceWorker.controller) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      navigator.serviceWorker.removeEventListener('controllerchange', done);
      resolve();
    }
    navigator.serviceWorker.addEventListener('controllerchange', done);
  });
}

// SW 通知:数据库有更新
function showDbUpdateToast() {
  let toast = document.getElementById('update-toast');
  if (!toast) {
    toast = document.createElement('button');
    toast.id = 'update-toast';
    toast.className = 'update-toast';
    toast.textContent = '数据库已更新 · 点击刷新';
    document.body.appendChild(toast);
    toast.addEventListener('click', () => location.reload());
  }
  toast.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => toast.classList.remove('show'), 15000);
}
window.__showDbUpdateToast = showDbUpdateToast;

// ===== 入口 =====
async function init() {
  const progressEl = document.getElementById('db-loading-progress');

  if (progressEl) progressEl.textContent = '正在加载数据库引擎(~0.7MB)...';
  await ensureSqlJs();
  const wasmBinary = await loadEngineBinary();
  SQL = await initSqlJs({ wasmBinary });

  await waitSwControlOrTimeout(1200);
  await initFromLoadStage();
}

// 数据阶段(重试时从这里局部重入,WASM 引擎已就绪)
let stageInitialized = false; // 防止重试路径重复绑定事件/重复填充下拉

async function initFromLoadStage() {
  const overlay = document.getElementById('db-loading-overlay');
  const progressEl = document.getElementById('db-loading-progress');

  if (progressEl) {
    progressEl.textContent = '正在下载论文数据库...';
    progressEl.hidden = false;
  }
  const buf = await loadDb((received, total) => {
    if (!progressEl) return;
    const mb = (n) => (n / 1048576).toFixed(1);
    if (total > 0) {
      const pct = Math.round((received / total) * 100);
      progressEl.textContent = `正在下载论文数据库... ${pct}%（${mb(received)} / ${mb(total)} MB）`;
    } else {
      progressEl.textContent = `正在下载论文数据库... 已下载 ${mb(received)} MB`;
    }
  });

  if (progressEl) progressEl.textContent = '正在解压并打开数据库...';
  db = new SQL.Database(buf);

  if (!stageInitialized) {
    await populateFilters();
    bindSearch();
    stageInitialized = true;
  }
  renderLastUpdated();
  applyStateFromUrl();
  runSearch();
  overlay.remove();
  id('search').inert = false;
  positionInk();
  navigator.storage?.persist?.().catch(() => {});
}
function showLoadError(err) {
  const card = document.querySelector('.db-loading-card');
  const errBox = document.getElementById('db-load-error');
  const ul = document.getElementById('db-load-error-list');
  const progressEl = document.getElementById('db-loading-progress');
  if (!card || !errBox || !ul) throw err;

  card.classList.add('is-error');
  if (progressEl) progressEl.textContent = '';
  const attempts = (err && err.attempts) || [{ label: '加载', err: summarizeErr(err) }];
  ul.innerHTML = attempts
    .map((a) => `<li><strong>${escapeHtml(a.label)}</strong>：${escapeHtml(a.err)}</li>`)
    .join('');
  errBox.hidden = false;

  const retry = document.getElementById('db-retry');
  if (retry)
    retry.onclick = async () => {
      card.classList.remove('is-error');
      errBox.hidden = true;
      try {
        await (SQL ? initFromLoadStage() : init());
      } catch (e2) {
        showLoadError(e2);
      }
    };
}

// ===== 全局按钮点击追踪 =====
function setupClickTracking() {
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn || btn.closest('#footprints, .marker, #clear-compare, #stats-retry')) return;

    let action;
    if (btn.classList.contains('tab')) action = 'tab';
    else if (btn.classList.contains('tag-btn')) action = 'tag';
    else if (btn.classList.contains('range-btn')) action = 'range';
    else if (['prev', 'next'].includes(btn.id)) action = 'page';
    else if (btn.id === 'goto-btn') action = 'goto';
    else if (btn.id === 'bilingual-toggle-float') action = 'bilingual';
    else if (btn.id === 'reset-all') action = 'reset_all';
    else if (btn.id === 'reset') action = 'reset_search';
    else if (btn.id === 'back-to-top') action = 'back_top';
    else if (btn.id === 'empty-reset') action = 'reset_empty';
    else if (btn.classList.contains('copy-doi')) action = 'copy_doi';
    else if (btn.id === 'db-retry') action = 'db_retry';
    else if (btn.id === 'update-toast') action = 'db_toast_refresh';
    else action = btn.id || 'other';

    trackClick(action);
  });
}

async function populateFilters() {
  // journals(带计数)
  const journals = query(`
    SELECT journal AS j, COUNT(*) c
    FROM articles
    WHERE journal IS NOT NULL AND TRIM(journal) <> ''
    GROUP BY journal
    ORDER BY c DESC, j ASC
  `);
  const selJ = document.getElementById('journal');
  journals.forEach(({ j, c }) => {
    const opt = document.createElement('option');
    opt.value = j;
    opt.textContent = `${j} (${Number(c).toLocaleString()})`;
    selJ.appendChild(opt);
  });

  // types(归一化合并 + 计数)
  const typeRows = query(`
    SELECT type AS t, COUNT(*) c
    FROM articles
    WHERE t IS NOT NULL AND TRIM(t) <> ''
    GROUP BY type
  `);
  const canonCounts = new Map();
  typeRows.forEach(({ t, c }) => {
    const canon = TYPE_CANON[t] || t;
    canonCounts.set(canon, (canonCounts.get(canon) || 0) + Number(c));
  });
  const typeSelector = document.getElementById('type-selector');
  while (typeSelector.children.length > 1) {
    typeSelector.removeChild(typeSelector.lastChild);
  }
  Array.from(canonCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .forEach(([t, c]) => {
      const opt = document.createElement('option');
      opt.value = t;
      opt.textContent = `${t} (${c.toLocaleString()})`;
      typeSelector.appendChild(opt);
    });

  // tags(带计数)
  const rows = query(`
    SELECT topic_tag FROM articles
    WHERE topic_tag IS NOT NULL AND TRIM(topic_tag) <> ''
  `);
  const tagCount = new Map();
  rows.forEach((r) => parseTags(r.topic_tag).forEach((t) => tagCount.set(t, (tagCount.get(t) || 0) + 1)));

  const tags = Array.from(tagCount.keys());
  tags.sort((a, b) => {
    if (a === '生命科学') return -1;
    if (b === '生命科学') return 1;
    if (a === '其他') return 1;
    if (b === '其他') return -1;
    return a.localeCompare(b, 'zh-Hans-CN');
  });

  const container = document.getElementById('tag-buttons');
  container.innerHTML = '';
  tags.forEach((t) => {
    const btn = document.createElement('button');
    btn.className = 'btn tag-btn';
    btn.type = 'button';
    btn.innerHTML = `${escapeHtml(t)} <span>${tagCount.get(t).toLocaleString()}</span>`;
    if (topicHues.has(t)) btn.style.setProperty('--hue', topicHues.get(t));
    btn.setAttribute('data-tag', t);
    btn.setAttribute('aria-pressed', 'false');
    btn.title = `筛选标签：${t}`;

    btn.addEventListener('click', () => {
      const tag = btn.getAttribute('data-tag');
      const willPress = btn.getAttribute('aria-pressed') !== 'true';

      // 主题标签互斥
      if (EXCLUSIVE_TAGS.has(tag) && willPress) {
        document.querySelectorAll('.tag-btn.is-active').forEach((b) => {
          const other = b.getAttribute('data-tag');
          if (other && EXCLUSIVE_TAGS.has(other) && other !== tag) {
            b.classList.remove('is-active');
            b.setAttribute('aria-pressed', 'false');
          }
        });
      }

      btn.setAttribute('aria-pressed', String(willPress));
      btn.classList.toggle('is-active', willPress);

      PAGE = 1;
      runSearch();
    });

    container.appendChild(btn);
  });
}
const EXCLUSIVE_TAGS = new Set(['生命科学', '人工智能', '3D打印和增材制造', '其他']);

// 复制 DOI(事件委托)
function setupCopy() {
  const listEl = id('list');
  if (listEl)
    listEl.addEventListener('click', async (e) => {
      const btn = e.target.closest('.copy-doi');
      if (!btn) return;
      const doi = btn.getAttribute('data-doi');
      if (!doi) return;
      try {
        await navigator.clipboard.writeText(doi);
        const original = '复制 DOI';
        clearTimeout(btn._copy);
        btn.textContent = '✓ 已复制';
        btn.classList.add('copied');
        btn._copy = setTimeout(() => {
          btn.textContent = original;
          btn.classList.remove('copied');
        }, 1500);
      } catch (_) {
        clearTimeout(btn._copy);
        btn.textContent = '复制失败';
        window.prompt('请手动复制 DOI', doi);
        btn._copy = setTimeout(() => {
          btn.textContent = '复制 DOI';
        }, 1500);
      }
    });
}
function debounce(fn, wait = 200) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn.apply(null, args), wait);
  };
}

function buildSearchParams() {
  const getVal = (id) => (document.getElementById(id)?.value ?? '').trim();
  const p = new URLSearchParams();
  if (getVal('q')) p.set('q', getVal('q'));
  if (getVal('date_from')) p.set('from', getVal('date_from'));
  if (getVal('date_to')) p.set('to', getVal('date_to'));
  if (getVal('journal')) p.set('journal', getVal('journal'));
  if (getVal('type-selector')) p.set('type', getVal('type-selector'));
  const tags = Array.from(document.querySelectorAll('.tag-btn.is-active'))
    .map((b) => b.getAttribute('data-tag'))
    .filter(Boolean);
  if (tags.length) p.set('tags', tags.join(','));
  if (PAGE > 1) p.set('page', String(PAGE));
  if (state.bilingual) p.set('bi', '1');
  if (state.sort !== 'date-desc') p.set('sort', state.sort);
  if (currentTab() !== 'search') p.set('tab', currentTab());
  return p;
}

function applyStateFromUrl() {
  const p = new URLSearchParams(location.search);
  const $ = (id) => document.getElementById(id);
  const v = (k) => (p.get(k) || '').trim();

  if (v('q')) $('q').value = v('q');
  if (/^\d{4}-\d{2}-\d{2}$/.test(v('from'))) $('date_from').value = v('from');
  if (/^\d{4}-\d{2}-\d{2}$/.test(v('to'))) $('date_to').value = v('to');

  const optOk = (sel, val) => val && [...$(sel).options].some((o) => o.value === val);
  if (optOk('journal', v('journal'))) $('journal').value = v('journal');
  if (optOk('type-selector', v('type'))) $('type-selector').value = v('type');
  if (optOk('sort', v('sort') || 'date-desc')) {
    $('sort').value = v('sort') || 'date-desc';
    state.sort = $('sort').value;
  }

  const valid = new Set([...document.querySelectorAll('.tag-btn')].map((b) => b.dataset.tag));
  document.querySelectorAll('.tag-btn.is-active').forEach((b) => {
    b.classList.remove('is-active');
    b.setAttribute('aria-pressed', 'false');
  });
  v('tags')
    .split(',')
    .map((s) => s.trim())
    .filter((t) => valid.has(t))
    .forEach((t) => {
      const b = document.querySelector(`.tag-btn[data-tag="${CSS.escape(t)}"]`);
      if (b) {
        b.classList.add('is-active');
        b.setAttribute('aria-pressed', 'true');
      }
    });

  const pg = parseInt(v('page'), 10);
  PAGE = Number.isFinite(pg) && pg >= 1 ? pg : 1;

  state.bilingual = v('bi') === '1';
}
function orderByClause() {
  return state.sort === 'date-asc'
    ? 'ORDER BY pub_date ASC, fetched_at ASC, uid ASC'
    : 'ORDER BY pub_date DESC, fetched_at DESC, uid DESC';
}

function buildWhere() {
  const getVal = (id) => (document.getElementById(id)?.value ?? '').trim();

  const kwRaw = getVal('q');
  const journal = getVal('journal');
  const df = getVal('date_from');
  const dt = getVal('date_to');

  // 关键词:逗号或空白分隔,AND;与高亮分词规则一致
  const kwTerms = kwRaw ? kwRaw.split(/[,，\s]+/).filter(Boolean) : [];

  const selectedTags = Array.from(document.querySelectorAll('.tag-btn.is-active'))
    .map((b) => b.getAttribute('data-tag'))
    .filter(Boolean);

  const typeSelector = document.getElementById('type-selector');
  const selectedType = typeSelector && typeSelector.value ? typeSelector.value : '';

  const clauses = [];
  const params = {};

  kwTerms.forEach((term, i) => {
    const k = `:kw${i}`;
    clauses.push(
      '(' +
        'title_en    LIKE ' +
        k +
        ' OR ' +
        'title_cn    LIKE ' +
        k +
        ' OR ' +
        'abstract_en LIKE ' +
        k +
        ' OR ' +
        'abstract_cn LIKE ' +
        k +
        ' OR ' +
        'doi         LIKE ' +
        k +
        ')',
    );
    params[k] = `%${term}%`;
  });

  if (journal) {
    clauses.push('journal = :journal');
    params[':journal'] = journal;
  }

  if (df) {
    clauses.push('(pub_date >= :df)');
    params[':df'] = df;
  }
  if (dt) {
    clauses.push('(pub_date <= :dt)');
    params[':dt'] = dt;
  }

  selectedTags.forEach((t, i) => {
    const kj = `:tgjson${i}`;
    const kp = `:tgplain${i}`;
    clauses.push(`(topic_tag LIKE ${kj} OR topic_tag LIKE ${kp})`);
    params[kj] = `%"${t}"%`;
    params[kp] = `%${t}%`;
  });

  // 类型:选中归一化类型时,展开为所有原始变体的 IN 查询
  if (selectedType) {
    const variants = [];
    for (const [raw, canon] of Object.entries(TYPE_CANON)) {
      if (canon === selectedType) variants.push(raw);
    }
    variants.push(selectedType);
    const ph = variants.map((_, i) => `:ty${i}`);
    clauses.push(`(type IN (${ph.join(', ')}))`);
    variants.forEach((t, i) => {
      params[`:ty${i}`] = t;
    });
  }

  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  return { where, params, kw: kwRaw };
}

function runSearch() {
  const { where, params, kw } = buildWhere();

  const cntRow = query(`SELECT COUNT(*) AS n FROM articles ${where}`, params)[0];
  const total = cntRow ? cntRow.n : 0;

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (PAGE > totalPages) PAGE = totalPages; // 分享链接页码越界:静默修正

  const offset = (PAGE - 1) * PAGE_SIZE;

  const rows = query(
    `
    SELECT
      uid,
      journal,
      type,
      topic_tag,
      pub_date,
      doi,
      article_url,
      title_en, title_cn,
      abstract_en, abstract_cn
    FROM articles
    ${where}
    ${orderByClause()}
    LIMIT :limit OFFSET :offset
  `,
    { ...params, ':limit': PAGE_SIZE, ':offset': offset },
  );

  TOTAL_PAGES = totalPages;
  if (
    activeTab === 'search' &&
    scrollY > id('search').offsetTop &&
    matchMedia('(min-width: 861px)').matches
  )
    scrollTo(0, 0);
  updateControls(total);
  id('stats').textContent = '共 ' + total.toLocaleString() + ' 条';
  id('empty-state').hidden = total > 0;
  id('pager').hidden = totalPages === 1;
  id('prev').disabled = PAGE <= 1;
  id('next').disabled = PAGE >= totalPages;
  id('goto-page').value = PAGE;
  id('goto-page').max = totalPages;
  id('pages').textContent = totalPages;
  render(rows, kw);
  syncUrl();
}

const id = (key) => document.getElementById(key);
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const tabOffsets = new Map();
let loadingStarted = false;
let activeTab = '';

function currentTab() {
  return activeTab;
}
function syncUrl() {
  const p = stageInitialized ? buildSearchParams() : new URLSearchParams(location.search);
  if (activeTab === 'search') p.delete('tab');
  else p.set('tab', activeTab);
  const target = location.pathname + (p.toString() ? '?' + p : '');
  if (location.pathname + location.search !== target) history.replaceState(null, '', target);
}

function positionInk() {
  const tab = document.querySelector('.tab[aria-current]');
  if (tab) id('ink').style.transform = 'translateX(' + tab.offsetLeft + 'px)';
}
function openTab(requested) {
  const next = ['about', 'footprints'].includes(requested) ? requested : 'search';
  if (activeTab === next) return;
  if (activeTab) tabOffsets.set(activeTab, scrollY);
  activeTab = next;
  document.querySelectorAll('.view').forEach((el) => (el.hidden = el.id !== next));
  document.querySelectorAll('.tab').forEach((btn) => {
    if (btn.dataset.target === next) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  positionInk();
  const overlay = id('db-loading-overlay');
  if (overlay) overlay.hidden = next !== 'search';
  if (next === 'footprints') Footprints.open();
  if (next === 'search' && !loadingStarted) {
    loadingStarted = true;
    init().catch(showLoadError);
  }
  syncUrl();
  scrollTo(0, tabOffsets.get(next) || 0);
}

function dateRange(days) {
  const start = new Date();
  start.setDate(start.getDate() - days + 1);
  return [fmtLocalDateTime(start).slice(0, 10), todayStr()];
}
function updateControls(total) {
  const from = id('date_from').value,
    to = id('date_to').value;
  const invalid = from && to && from > to;
  id('dateError').hidden = !invalid;
  id('empty-state').querySelector('span').textContent = invalid ? '请调整起止日期。' : '没有匹配的论文。';
  document.querySelectorAll('.range-btn').forEach((btn) => {
    const [a, b] = dateRange(+btn.dataset.n);
    btn.setAttribute('aria-pressed', String(from === a && to === b));
  });
  id('close-panel').textContent = '查看 ' + total.toLocaleString() + ' 条结果';
  id('bilingual-toggle-float').setAttribute('aria-pressed', String(state.bilingual));
  document.body.classList.toggle('both', state.bilingual);
  const group = id('conditions');
  group.replaceChildren();
  function chip(text, reset) {
    const btn = document.createElement('button');
    btn.textContent = text;
    btn.onclick = () => {
      reset();
      PAGE = 1;
      runSearch();
    };
    group.append(btn);
  }
  if (from || to)
    chip((from || '不限') + ' — ' + (to || '不限') + ' ×', () => {
      id('date_from').value = id('date_to').value = '';
    });
  for (const name of ['journal', 'type-selector']) {
    const el = id(name);
    if (el.value) chip(el.value + ' ×', () => (el.value = ''));
  }
  document.querySelectorAll('.tag-btn.is-active').forEach((btn) => {
    chip(btn.dataset.tag + ' ×', () => {
      btn.classList.remove('is-active');
      btn.setAttribute('aria-pressed', 'false');
    });
  });
  // The search field already has a clear button. A keyword alone needs no extra row.
  if (group.childElementCount) chip('全部重置', clearFilters);
}

function clearFilters() {
  for (const key of ['q', 'date_from', 'date_to', 'journal', 'type-selector']) id(key).value = '';
  document.querySelectorAll('.tag-btn.is-active').forEach((b) => {
    b.classList.remove('is-active');
    b.setAttribute('aria-pressed', 'false');
  });
}
function jump(page) {
  if (!Number.isInteger(page) || page < 1 || page > TOTAL_PAGES || page === PAGE) {
    id('goto-page').value = PAGE;
    return;
  }
  PAGE = page;
  runSearch();
  id('tools').focus({ preventScroll: true });
  scrollTo(0, 0);
}

function foldPanel(open) {
  id('panel').classList.toggle('open', open);
  id('filter').setAttribute('aria-expanded', String(open));
  id('filter').textContent = open ? '收起 ▴' : '筛选 ▾';
  if (!open) id('filter').focus({ preventScroll: true });
}
function bindSearch() {
  setupCopy();
  const resetPage = () => {
    PAGE = 1;
    runSearch();
  };
  const delayed = debounce((value) => {
    if (id('q').value === value) resetPage();
  }, 150);
  id('q').oninput = (e) => {
    if (!e.isComposing) delayed(e.target.value);
  };
  id('q').oncompositionend = (e) => delayed(e.target.value);
  for (const name of ['date_from', 'date_to', 'journal', 'type-selector']) id(name).onchange = resetPage;
  id('sort').onchange = () => {
    state.sort = id('sort').value;
    resetPage();
  };
  id('empty-reset').onclick = id('reset-all').onclick = () => {
    clearFilters();
    resetPage();
  };
  id('filter').onclick = () => foldPanel(!id('panel').classList.contains('open'));
  id('close-panel').onclick = () => {
    foldPanel(false);
    scrollTo(0, 0);
  };
  document.querySelectorAll('.range-btn').forEach(
    (btn) =>
      (btn.onclick = () => {
        const [a, b] = btn.getAttribute('aria-pressed') === 'true' ? ['', ''] : dateRange(+btn.dataset.n);
        id('date_from').value = a;
        id('date_to').value = b;
        resetPage();
      }),
  );
  id('bilingual-toggle-float').onclick = () => {
    state.bilingual = !state.bilingual;
    id('bilingual-toggle-float').setAttribute('aria-pressed', String(state.bilingual));
    document.body.classList.toggle('both', state.bilingual);
    syncUrl();
  };
  id('list').addEventListener('click', (e) => {
    const btn = e.target.closest('.toggle-abstract');
    if (!btn) return;
    const expanded = btn.getAttribute('aria-expanded') !== 'true';
    btn.setAttribute('aria-expanded', String(expanded));
    btn.querySelector('span').textContent = expanded ? '收起摘要' : '摘要';
    const panel = id(btn.getAttribute('aria-controls'));
    panel.inert = !expanded;
    panel.classList.toggle('expanded', expanded);
  });
  id('goto-btn').onclick = () => jump(id('goto-page').valueAsNumber);
  id('goto-page').onkeydown = (e) => {
    if (e.key === 'Enter') id('goto-btn').click();
  };
  id('prev').onclick = () => jump(PAGE - 1);
  id('next').onclick = () => jump(PAGE + 1);
  document.addEventListener('keydown', (e) => {
    if (
      activeTab !== 'search' ||
      e.target.closest('input,select,textarea,[contenteditable]') ||
      e.isComposing ||
      e.altKey ||
      e.ctrlKey ||
      e.metaKey
    )
      return;
    if (e.key === '/') {
      e.preventDefault();
      id('q').focus();
    }
    if (e.key === 'ArrowRight') jump(PAGE + 1);
    if (e.key === 'ArrowLeft') jump(PAGE - 1);
  });
  id('back-to-top').onclick = () => scrollTo({ top: 0, behavior: motion.matches ? 'instant' : 'smooth' });
  window.addEventListener('scroll', () => (id('back-to-top').hidden = scrollY < 450), { passive: true });
}

// Fixed hues keep the same journal recognizable across searches and pages.
const journalHues = new Map([
  ['Nature', 23],
  ['Nature Machine Intelligence', 293],
  ['Nature Cancer', 350],
  ['Nature Communications', 236],
  ['Nature Methods', 174],
  ['Nature Biotechnology', 132],
  ['Nature Protocols', 72],
  ['Nature Computational Science', 263],
  ['Nature Reviews Molecular Cell Biology', 193],
  ['Nature Reviews Genetics', 319],
  ['Nature Reviews Cancer', 46],
]);
const topicHues = new Map([
  ['生命科学', 153],
  ['人工智能', 273],
  ['3D打印和增材制造', 52],
]);

// Use a small palette for type families. Exact matching uses the full canonical name.
function typeHue(type) {
  if (/correction|retraction|concern|addendum/i.test(type)) return 20;
  if (
    /^News & Views|perspective|comment|editorial|viewpoint|world view|correspondence|matters arising|essay/i.test(
      type,
    )
  )
    return 309;
  if (/briefing|highlight|spotlight/i.test(type)) return 61;
  if (/review|analysis|journal club/i.test(type)) return 178;
  if (/protocol|method|technical|resource|tools of the trade/i.test(type)) return 133;
  if (/^Article$|report|brief communication/i.test(type)) return 248;
  if (/news|feature|podcast|video|career/i.test(type)) return 38;
  return null;
}

function marker(kind, value, hue) {
  if (!value) return '';
  const label = { journal: '期刊', type: '论文类型', topic: '主题' }[kind];
  const text = escapeHtml(value);
  const style = hue == null ? '' : `style="--hue:${hue}"`;
  return `<button class="marker ${kind}" data-kind="${kind}" data-value="${text}" ${style}
    aria-label="${label}：${text}，高亮本页相同${label}" aria-pressed="false"
    title="点击高亮本页相同${label}，再次点击取消">${text}</button>`;
}

function metadata(row) {
  const type = TYPE_CANON[row.type] || row.type;
  const topics = parseTags(row.topic_tag).map((t) => marker('topic', t, topicHues.get(t)));
  return `<div class="paper-meta">
    ${marker('journal', row.journal, journalHues.get(row.journal))}
    <div class="classification">
      ${marker('type', type, typeHue(type))}
      ${topics.length ? `<div class="topics">${topics.join('')}</div>` : ''}
    </div>
  </div>`;
}

// Compare in place. Pointer previews and pinned matches never rerun the SQL query.
function setupComparison() {
  const list = id('list');
  const clear = id('clear-compare');
  const tags = id('tag-buttons');
  let shown = null;
  let pinned = false;
  const same = (a, b) => a?.kind === b?.kind && a?.value === b?.value;

  function show(next, fixed = false) {
    if (same(shown, next) && pinned === fixed) return;
    shown = next;
    pinned = fixed;
    let count = 0;
    for (const btn of list.querySelectorAll('.marker')) {
      const match = same(btn.dataset, next);
      btn.classList.toggle('match', match);
      btn.setAttribute('aria-pressed', String(pinned && match));
      if (match) count++;
    }
    for (const btn of tags.children) {
      btn.classList.toggle('related', next?.kind === 'topic' && btn.dataset.tag === next.value);
    }
    if (!clear) return; // A cached page can still have the previous toolbar.
    clear.hidden = !pinned;
    if (pinned) {
      const group = { journal: '同刊', type: '同类型', topic: '同主题' }[next.kind];
      clear.textContent = `${group} · 本页 ${count} 篇 ×`;
      clear.setAttribute('aria-label', `取消${group}高亮，本页 ${count} 篇`);
    }
  }

  const reset = () => show(null);
  function preview(e) {
    if (pinned) return;
    if (e.type === 'pointerover' && e.pointerType !== 'mouse') return;
    if (e.type === 'focusin' && !e.target.matches(':focus-visible')) return;
    const data = e.target.closest('.marker,.tag-btn')?.dataset;
    show(data?.tag ? { kind: 'topic', value: data.tag } : data);
  }
  const endPreview = () => {
    if (!pinned) reset();
  };
  for (const el of [list, tags]) {
    el.addEventListener('pointerover', preview);
    el.addEventListener('pointerleave', endPreview);
    el.addEventListener('focusin', preview);
    el.addEventListener('focusout', endPreview);
  }
  list.addEventListener('click', (e) => {
    const btn = e.target.closest('.marker');
    if (!btn) return;
    if (pinned && same(btn.dataset, shown)) return reset();
    show(btn.dataset, true);
  });
  clear?.addEventListener('click', reset);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activeTab === 'search') reset();
  });
  return reset;
}

function publicationDate(date) {
  if (!date) return '<span class="pub-date">发表日期未知</span>';
  return `<time class="pub-date" datetime="${date}" aria-label="发表日期 ${date}" title="发表日期">
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round">
      <rect x="1.5" y="3" width="13" height="11.5" rx="2"/><path d="M5 1.5v3m6-3v3M2 7h12"/>
    </svg>${date}</time>`;
}

function articleHtml(row, idx, terms, date) {
  const esc = escapeHtml;
  const fields = [row.title_en, row.title_cn, row.abstract_en, row.abstract_cn, row.doi].map(
    (x) => x || '',
  );
  const [en, cn, ab, zh, doi] = fields;
  const url = /^https?:\/\//i.test(row.article_url) ? row.article_url : doi ? 'https://doi.org/' + doi : '';
  const title = esc(en || cn || '(无标题)');
  const hits = terms
    .map((k) => {
      const f = fields.findIndex((v) => v.toLowerCase().includes(k));
      if (f < 0) return '';
      const s = fields[f],
        i = s.toLowerCase().indexOf(k);
      return (
        ['标题', '译名', '摘要', '译文', 'DOI'][f] +
        ' · ' +
        (i > 20 ? '…' : '') +
        esc(s.slice(Math.max(0, i - 20), i)) +
        '<mark>' +
        esc(s.slice(i, i + k.length)) +
        '</mark>' +
        esc(s.slice(i + k.length, i + k.length + 30)) +
        (s.length > i + k.length + 30 ? '…' : '')
      );
    })
    .filter(Boolean)
    .join('<br>');
  const translation = (val) =>
    val ? `<div class="reveal translation"><div><div class="zh">${esc(val)}</div></div></div>` : '';
  return `<article>
    ${metadata(row)}
    <h3 lang="${en ? 'en' : 'zh'}">${url ? `<a href="${esc(url)}" target="_blank" rel="noopener" title="在新窗口打开原文">${title}&#160;<span>↗</span></a>` : title}</h3>
    ${translation(en && cn)}
    ${hits ? `<p class="matches">${hits}</p>` : ''}
    <div class="actions">
      ${ab || zh ? `<button class="toggle-abstract" aria-expanded="false" aria-controls="abstract-${idx}"><span>摘要</span></button>` : ''}
      ${publicationDate(date)}
      ${doi ? `<button class="copy-doi" data-doi="${esc(doi)}" title="${esc(doi)}">复制 DOI</button>` : ''}
    </div>
    ${
      ab || zh
        ? `<div class="reveal abstract" id="abstract-${idx}" inert><div>
       <div lang="${ab ? 'en' : 'zh'}">${esc(ab || zh)}</div>${translation(ab && zh)}
       ${doi ? `<a class="doi" href="https://doi.org/${esc(doi)}" target="_blank" rel="noopener">DOI　${esc(doi)}</a>` : ''}
    </div></div>`
        : ''
    }
  </article>`;
}

// 数据提交不依赖动画回调，连续筛选时不会写回旧结果。
function render(rows, kw) {
  const terms = [
    ...new Set(
      kw
        .toLowerCase()
        .split(/[,，\s]+/)
        .filter(Boolean),
    ),
  ];
  let last = '',
    out = '';
  rows.forEach((row, i) => {
    const date = fmtDate(row.pub_date);
    const group = date || '日期未知';
    if (last !== group) {
      if (last) out += '</section>';
      out += '<section><h2>' + group + '</h2>';
      last = group;
    }
    out += articleHtml(row, i, terms, date);
  });
  resetComparison();
  id('list').innerHTML = out + (last ? '</section>' : '');
}

const resetComparison = setupComparison();
setupThemeToggle();
setupClickTracking();
document.querySelectorAll('.tab').forEach((btn) => (btn.onclick = () => openTab(btn.dataset.target)));
window.addEventListener('resize', positionInk);
window.addEventListener('popstate', () => {
  if (stageInitialized) {
    clearFilters();
    applyStateFromUrl();
  }
  openTab(new URLSearchParams(location.search).get('tab'));
  if (stageInitialized) runSearch();
});
openTab(new URLSearchParams(location.search).get('tab'));
trackVisits();
