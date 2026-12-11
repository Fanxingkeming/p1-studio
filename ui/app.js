/**
 * Metaphyuni玄熊猫P1管理器 — UI controller.
 *
 * Everything here talks to the Rust side through `invoke`; there is no WebHID and
 * no polling of the browser. Two rules shape the code:
 *
 *  1. Never show a value the device did not report. Missing data renders as "—".
 *  2. Never claim a write succeeded. `apply` returns the snapshot the device gave
 *     back, and any mismatch surfaces as an error the user can read.
 */

const tauri = window.__TAURI__?.core;
const invoke = (cmd, args) => tauri.invoke(cmd, args);
const tauriEvent = window.__TAURI__?.event;

const $ = (id) => document.getElementById(id);

/** Firmware files are tens of KiB; 8 MiB rejects a wrong pick before IPC. */
const MAX_FIRMWARE_BYTES = 8 * 1024 * 1024;

/** Escape every value that came from a file header or a backend error. */
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

const PAGE_META = {
  overview: ['概览', '设备状态与快捷操作'],
  dpi: ['DPI', '档位数值与当前档位'],
  buttons: ['按键', '六个物理键的功能分配'],
  performance: ['性能', '防抖、修正与传感器选项'],
  connection: ['连接', '2.4G 重新配对与蓝牙连接'],
  firmware: ['固件', '当前版本、固件包校验与升级通道'],
  diagnostics: ['关于', '版本、配置块与恢复出厂'],
};

// Report-rate codes, in the order the device stores them.
//
// These six came from the FerrisPulse Metapanda adapter, which captured them
// from the official driver and then confirmed each one on a real 4K receiver
// by writing it and reading it back. They are not an encoding of the Hz
// number, so 8000 Hz cannot be derived from them — an unmeasured code stays
// "unknown" here rather than being guessed at from 4000.
const REPORT_RATE = {
  8: '125 Hz',
  4: '250 Hz',
  2: '500 Hz',
  1: '1000 Hz',
  16: '2000 Hz',
  32: '4000 Hz',
};

const state = {
  info: null,
  caps: null,
  snapshot: null,
  draft: {},
  busy: false,
  online: false,
  /** Consecutive polls that found nothing; drives the poll back-off. */
  missed: 0,
  connection: null,
  /** Receiver archive from `receivers`: { receivers: [], boundKey: null }. */
  receiverStore: { receivers: [], boundKey: null },
  lastRaw: '',
  /** True while the pairing window is open; suspends the normal 600 ms poll. */
  pairing: false,
  /** Last successful/failed write per card, kept on screen instead of a toast. */
  lastWrite: {},
  /** Recent writes this run, newest first, for 关于 → 最近写入. */
  writes: [],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── theme modes ──────────────────────────────────────────────────────────
// Three modes: 跟随系统 / 浅色 / 深色. The Rust settings file is the source of
// truth (it survives a cleared WebView profile); localStorage is only the
// instant cache the inline <head> script reads before first paint.

const THEME_KEY = 'theme.mode';
const THEME_MODES = ['system', 'light', 'dark'];
const themeMedia = window.matchMedia('(prefers-color-scheme: dark)');

/** `system` resolves through the OS; the other two are literal. */
function resolvedTheme(mode) {
  const dark = mode === 'dark' || (mode !== 'light' && themeMedia.matches);
  return dark ? 'dark' : 'light';
}

function applyTheme(mode) {
  document.documentElement.dataset.theme = resolvedTheme(mode);
  for (const btn of document.querySelectorAll('.theme-switch button')) {
    const on = btn.dataset.mode === mode;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-checked', String(on));
  }
}

async function setTheme(mode) {
  if (!THEME_MODES.includes(mode)) return;
  try { localStorage.setItem(THEME_KEY, mode); } catch {}
  applyTheme(mode);
  // Persisting is best-effort: the UI must switch even if the settings file
  // cannot be written (read-only dir, etc.).
  try {
    await invoke('save_settings', { theme: mode });
  } catch (e) {
    logLine(`主题设置保存失败：${e}`);
  }
}

async function initTheme() {
  // The settings file wins; localStorage fills in when Rust is not there
  // (page opened outside the app) or the file has no theme yet.
  let mode = null;
  if (tauri) {
    try {
      const s = await invoke('load_settings');
      if (s && THEME_MODES.includes(s.theme)) mode = s.theme;
    } catch {}
  }
  if (!mode) {
    try { mode = localStorage.getItem(THEME_KEY); } catch {}
  }
  applyTheme(THEME_MODES.includes(mode) ? mode : 'system');

  // Only the auto mode reacts to OS switches — an explicit choice should not
  // be overridden by the user changing their Windows colour scheme.
  themeMedia.addEventListener('change', () => {
    let current = null;
    try { current = localStorage.getItem(THEME_KEY); } catch {}
    if ((current || 'system') === 'system') applyTheme('system');
  });

  for (const btn of document.querySelectorAll('.theme-switch button')) {
    btn.addEventListener('click', () => setTheme(btn.dataset.mode));
  }
}

// ── small helpers ────────────────────────────────────────────────────────

function toast(kind, message) {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast ${kind}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.add('hidden'), kind === 'err' ? 9000 : 3200);
}

function logLine(text) {
  const el = $('log');
  const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  el.textContent = `${stamp}  ${text}\n${el.textContent}`.slice(0, 6000);
}

function banner(text, isError = false, action = null) {
  const el = $('banner');
  const textEl = $('banner-text');
  const actionEl = $('banner-action');
  if (!text) {
    el.classList.add('hidden');
    actionEl.classList.add('hidden');
    return;
  }
  textEl.textContent = text;
  el.className = `banner${isError ? ' err' : ''}`;
  if (action) {
    actionEl.textContent = action.label;
    actionEl.onclick = action.run;
    actionEl.classList.remove('hidden');
  } else {
    actionEl.classList.add('hidden');
  }
}

const WAKE_HINT =
  '接收器没有回应：可能是鼠标在待机（动一下就好），也可能它已经切到蓝牙档 —— ' +
  '蓝牙档下本软件本来就收不到数据，属正常。';

/** Wake the receiver, then reload everything. */
async function wakeAndReload() {
  banner('正在唤醒设备，最多需要十几秒…');
  logLine('主动唤醒…');
  const ok = await invoke('wake');
  logLine(ok ? '唤醒成功' : '唤醒失败：设备仍无响应');
  if (!ok) {
    banner('仍然没有响应。请按一下鼠标按键再试，或重新插拔接收器。', true, {
      label: '重试',
      run: wakeAndReload,
    });
    return;
  }
  banner('正在读取设备…');
  await loadDevice();
  await loadConfig();
}

const rateLabel = (byte) => {
  if (byte === null || byte === undefined) return '—';
  const known = REPORT_RATE[byte];
  return known ? known : `未知 (0x${byte.toString(16).padStart(2, '0')})`;
};

// ── draft bookkeeping ───────────────────────────────────────────────────

const EDITABLE = ['dpiStages', 'stageCount', 'activeStage', 'debounce', 'sensorMode', 'motionSync', 'rippleControl', 'angleSnapping', 'lod', 'dpiLightMode', 'dpiLightBrightness', 'dpiLightSpeed'];
/// How many DPI stages are stored on the device; the record count at 0x0080
/// decides how many of them the DPI button actually cycles through.
const MAX_STAGES = 8;
// CPI grid every control shares: step 50, ceiling 26000. One definition so a
// slider, a number field and the resize heuristic cannot drift apart.
const CPI_MIN = 50;
const CPI_MAX = 26000;
const CPI_STEP = 50;

/** Snap a raw value to the device's legal grid and clamp it into range. */
function normalizeCpi(value) {
  return Math.min(
    CPI_MAX,
    Math.max(CPI_MIN, Math.round((Number(value) || CPI_MIN) / CPI_STEP) * CPI_STEP),
  );
}

/**
 * Adopt a freshly read snapshot.
 *
 * The DPI indicator light arrives nested (`dpiLight: {mode, brightness,
 * speed}`) because that is how the block decodes, but the draft and the patch
 * both speak flat keys — flattening once, here, keeps `pending()` a plain
 * key-by-key compare instead of a mix of the two shapes.
 */
function adoptSnapshot(snapshot) {
  state.snapshot = {
    ...snapshot,
    dpiLightMode: snapshot.dpiLight?.mode ?? 0,
    dpiLightBrightness: snapshot.dpiLight?.brightness ?? 5,
    dpiLightSpeed: snapshot.dpiLight?.speed ?? 3,
  };
  // Pending key bindings belong to the snapshot they were chosen against. Once
  // the device reports a different one — a profile switch, a refresh, a write
  // from elsewhere — those choices no longer describe anything, and applying
  // them would stamp the old profile's intent onto the new one.
  state.keyDraft = {};
}

function pending() {
  const out = {};
  for (const key of EDITABLE) {
    if (state.draft[key] === undefined) continue;
    if (JSON.stringify(state.draft[key]) !== JSON.stringify(state.snapshot?.[key])) out[key] = state.draft[key];
  }
  return out;
}

let lastPendingKeys = '';

/**
 * The cards that own draft keys and carry an inline apply bar.
 *
 * One list drives three things: which keys a card writes, what its bar says, and
 * where the top-bar counter jumps to. Before this, the same draft was written by
 * a global button in the top bar, so a change made on the DPI page had to be
 * found and confirmed somewhere else on screen.
 */
const CARD_SCOPES = [
  {
    key: 'dpi',
    label: 'DPI 档位',
    card: 'card-dpi',
    pending: 'pending-dpi',
    apply: 'btn-dpi-apply',
    revert: 'btn-dpi-revert',
    keys: ['stageCount', 'dpiStages', 'activeStage'],
  },
  {
    key: 'sensor',
    label: '传感器',
    card: 'card-sensor',
    pending: 'pending-sensor',
    apply: 'btn-sensor-apply',
    revert: 'btn-sensor-revert',
    keys: ['sensorMode', 'debounce', 'motionSync', 'rippleControl', 'angleSnapping', 'lod'],
  },
  {
    key: 'dpil',
    label: 'DPI 指示灯',
    card: 'card-dpil',
    pending: 'pending-dpil',
    apply: 'btn-dpil-apply',
    revert: 'btn-dpil-revert',
    keys: ['dpiLightMode', 'dpiLightBrightness', 'dpiLightSpeed'],
  },
];

/** Draft keys that belong to one card, already filtered against the snapshot. */
function pendingIn(keys) {
  const all = pending();
  const out = {};
  for (const key of keys) {
    if (all[key] !== undefined) out[key] = all[key];
  }
  return out;
}

const scopeOf = (key) => CARD_SCOPES.find((s) => s.key === key);

/** The rate picker writes on its own command, so its "dirty" is a value compare. */
/** Rates the connected endpoint offers for writing, or none. */
const reportRates = () => (state.info && state.info.reportRates) || [];

function rateDirty() {
  if (!state.online || !state.snapshot) return false;
  const rates = reportRates();
  const value = Number($('in-rate').value);
  if (!rates.includes(value)) return false;
  return value !== state.snapshot.rateHz;
}

/** Same for the receiver LED: compare the three colours and the mode. */
function rgbDirty() {
  const cur = state.rgbOriginal;
  if (!state.online || !cur) return false;
  return Number($('in-rgb-mode').value) !== cur.mode
    || $('in-rgb-1').value !== cur.color1
    || $('in-rgb-2').value !== cur.color2
    || $('in-rgb-3').value !== cur.color3;
}

const keysDirty = () => Object.keys(state.keyDraft).length;

/** Write "n 项未应用" into a card bar and enable/disable its two buttons. */
function paintBar(scope, count) {
  const btn = $(scope.pending);
  if (btn) {
    btn.textContent = count ? `${count} 项未应用` : '无未应用改动';
    btn.classList.toggle('dirty', count > 0);
    btn.disabled = count === 0;
  }
  const blocked = state.busy || !state.online || count === 0;
  const apply = $(scope.apply);
  const revert = $(scope.revert);
  if (apply) apply.disabled = blocked;
  if (revert) revert.disabled = blocked;
  if (!scope.key) return;
  // Nothing left to preview: fold the diff away and drop the "written" stamp,
  // since it would sit next to a card the user has just edited again.
  if (count === 0) {
    const box = $(`diff-${scope.key}`);
    if (box) box.classList.add('hidden');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  } else {
    const box = $(`diff-${scope.key}`);
    if (box && !box.classList.contains('hidden')) renderDiff(scope.key);
  }
  paintStamp(scope.key, count);
}

/**
 * One pass over every writing card: counts, button states and the top-bar chip.
 *
 * Called from `edit()`, from the periodic poll, and after every read or write —
 * so it only ever reads state and never writes to the device itself.
 */
function refreshApplyButton() {
  const all = pending();
  let total = Object.keys(all).length;

  for (const scope of CARD_SCOPES) {
    paintBar(scope, scope.keys.filter((k) => all[k] !== undefined).length);
  }

  const rate = rateDirty();
  const rgb = rgbDirty();
  const keys = keysDirty();
  if (rate) total += 1;
  if (rgb) total += 1;
  total += keys;

  paintBar(
    { key: 'rate', pending: 'pending-rate', apply: 'btn-rate-apply', revert: 'btn-rate-revert' },
    rate ? 1 : 0,
  );
  paintBar(
    { key: 'rgb', pending: 'pending-rgb', apply: 'btn-rgb-apply', revert: 'btn-rgb-revert' },
    rgb ? 1 : 0,
  );
  paintBar(
    { key: 'keys', pending: 'pending-keys', apply: 'btn-keys-apply', revert: 'btn-keys-revert' },
    keys,
  );
  // These three have their own wording ("应用修改"), so only the count is shared.
  const keysBtn = $('btn-keys-apply');
  if (keysBtn) keysBtn.textContent = keys ? `应用修改 (${keys})` : '应用修改';

  const chip = $('btn-pending');
  if (chip) {
    chip.textContent = total ? `${total} 项待应用` : '无待应用改动';
    chip.disabled = total === 0;
    chip.classList.toggle('dirty', total > 0);
    chip.title = total ? '跳到下一个有待应用改动的卡片' : '没有未应用的改动';
  }

  renderTodo();

  // Logged only on change: a pending key nobody edited is a bug, and this is the
  // only place it would show up outside a dev console.
  const sig = Object.keys(all).join(',');
  if (sig !== lastPendingKeys) {
    lastPendingKeys = sig;
    if (sig) {
      logLine(`待应用：${sig} → ${JSON.stringify(all)}`);
    }
  }
}

// ── diff preview, write stamps and the pending-work list ────────────────

/** Human names for the draft keys, used by the diff rows and the history. */
const FIELD_LABEL = {
  dpiStages: 'DPI 档位',
  stageCount: '生效档位数',
  activeStage: '当前档',
  sensorMode: '性能模式',
  debounce: '防抖',
  motionSync: '运动同步',
  rippleControl: '波纹控制',
  angleSnapping: '角度修正',
  lod: 'LOD',
  dpiLightMode: '灯效模式',
  dpiLightBrightness: '亮度',
  dpiLightSpeed: '呼吸速度',
};

const SENSOR_MODE_LABEL = { 0: '出厂', 1: '竞技', 2: '未定义 (2)' };
const LIGHT_MODE_LABEL = { 0: '关闭', 1: '常亮', 2: '呼吸' };
const LOD_LABEL = { 1: '中', 2: '高', 3: '低' };

const SCOPE_LABEL = { rate: '回报率', rgb: '接收器指示灯', keys: '按键分配' };
const scopeLabel = (key) => scopeOf(key)?.label ?? SCOPE_LABEL[key] ?? key;

/** One stored value as the user reads it, not as the byte is written. */
function showValue(key, value) {
  switch (key) {
    case 'dpiStages':
      return (value || []).join(' / ');
    case 'stageCount':
      return `${value} 档`;
    case 'activeStage':
      return `第 ${Number(value) + 1} 档`;
    case 'debounce':
      return `${value} ms`;
    case 'sensorMode':
      return SENSOR_MODE_LABEL[value] ?? `值 ${value}`;
    case 'lod':
      return LOD_LABEL[value] ?? `值 ${value}`;
    case 'dpiLightMode':
      return LIGHT_MODE_LABEL[value] ?? `值 ${value}`;
    case 'motionSync':
    case 'rippleControl':
    case 'angleSnapping':
      return value ? '开' : '关';
    default:
      return String(value);
  }
}

/**
 * What pressing 应用 would actually change, as `old → new` rows.
 *
 * The card bar used to show only a count; the values behind it were in the
 * diagnostics log. Writing to flash without showing the before/after is the one
 * place this app asked for blind trust.
 */
function diffRows(scopeKey) {
  const rows = [];
  if (scopeKey === 'rate') {
    const from = state.snapshot?.rateHz;
    const to = Number($('in-rate').value);
    if (from !== to) rows.push({ name: '上报频率', from: from ? `${from} Hz` : '—', to: `${to} Hz` });
    return rows;
  }
  if (scopeKey === 'rgb') {
    const cur = state.rgbOriginal;
    if (!cur) return rows;
    const mode = Number($('in-rgb-mode').value);
    if (mode !== cur.mode) {
      rows.push({ name: '灯效模式', from: String(cur.mode), to: String(mode) });
    }
    ['1', '2', '3'].forEach((n) => {
      const key = `color${n}`;
      const now = $(`in-rgb-${n}`).value;
      if (now !== cur[key]) rows.push({ name: `颜色 ${n}`, from: cur[key], to: now });
    });
    return rows;
  }
  if (scopeKey === 'keys') {
    const unverified = keyGroups().unverified;
    for (const [index, action] of Object.entries(state.keyDraft)) {
      const row = keyRows()[Number(index)];
      if (!row) continue;
      // A combo/macro draft is an object; its preview text is what the user
      // picked, and "undefined" in the diff list tells nobody anything.
      const to = typeof action === 'string'
        ? action
        : (action.macro ? macroPreview(action) : comboPreview(action));
      rows.push({
        name: row.name,
        from: row.action,
        to,
        warn: typeof action === 'string' && unverified.includes(action)
          ? '未在本机验证，可能无反应'
          : '',
      });
    }
    return rows;
  }
  const scope = scopeOf(scopeKey);
  if (!scope) return rows;
  const patch = pendingIn(scope.keys);
  for (const [key, value] of Object.entries(patch)) {
    rows.push({
      name: FIELD_LABEL[key] ?? key,
      from: showValue(key, state.snapshot?.[key]),
      to: showValue(key, value),
      // Worth saying out loud before the write, not after.
      warn: key === 'dpiLightMode' && Number(value) === 0 ? '灯会熄灭' : '',
    });
  }
  return rows;
}

function renderDiff(scopeKey) {
  const box = $(`diff-${scopeKey}`);
  if (!box) return;
  box.textContent = '';
  const rows = diffRows(scopeKey);
  if (!rows.length) {
    const li = document.createElement('li');
    li.textContent = '与设备一致，没有差异。';
    box.append(li);
    return;
  }
  for (const row of rows) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'diff-name';
    name.textContent = row.name;
    const from = document.createElement('span');
    from.className = 'diff-from';
    from.textContent = row.from;
    const arrow = document.createElement('span');
    arrow.textContent = '→';
    const to = document.createElement('span');
    to.className = 'diff-to';
    to.textContent = row.to;
    li.append(name, from, arrow, to);
    if (row.warn) {
      const warn = document.createElement('span');
      warn.className = 'diff-warn';
      warn.textContent = row.warn;
      li.append(warn);
    }
    box.append(li);
  }
}

function toggleDiff(scopeKey) {
  const btn = $(`pending-${scopeKey}`);
  const box = $(`diff-${scopeKey}`);
  if (!btn || !box) return;
  const willOpen = box.classList.contains('hidden');
  if (willOpen) renderDiff(scopeKey);
  box.classList.toggle('hidden', !willOpen);
  btn.setAttribute('aria-expanded', String(willOpen));
}

/** "已写入 22:41 · 回读一致" stays on the card; a toast is gone in 2 s. */
function paintStamp(scopeKey, count) {
  const el = $(`stamp-${scopeKey}`);
  if (!el) return;
  const rec = state.lastWrite[scopeKey];
  if (!rec || count > 0) {
    el.textContent = '';
    el.className = 'write-stamp';
    return;
  }
  el.textContent = rec.ok ? `已写入 ${rec.at} · 回读一致` : `写入失败 ${rec.at}`;
  el.className = `write-stamp${rec.ok ? '' : ' failed'}`;
}

function recordWrite(scopeKey, patch, ok) {
  const at = new Date().toLocaleTimeString('zh-CN', { hour12: false }).slice(0, 5);
  state.lastWrite[scopeKey] = { at, ok };
  state.writes.unshift({ at, scope: scopeKey, patch, ok });
  state.writes = state.writes.slice(0, 8);
  renderHistory();
  paintStamp(scopeKey, 0);
  return at;
}

function renderHistory() {
  const card = $('card-history');
  const list = $('history-list');
  if (!card || !list) return;
  card.classList.toggle('hidden', state.writes.length === 0);
  list.textContent = '';
  for (const item of state.writes) {
    const li = document.createElement('li');
    li.className = 'todo-row';
    const time = document.createElement('span');
    time.className = 'todo-name';
    time.textContent = item.at;
    const name = document.createElement('span');
    const keys = Object.keys(item.patch || {});
    name.textContent = `${scopeLabel(item.scope)} · ${item.ok ? '已写入' : '失败'} · ${keys.length} 项`;
    li.append(time, name);
    // Only draft-shaped writes can be put back into the UI; the rate and the
    // receiver LED are written by their own commands.
    if (item.ok && keys.length && keys.every((k) => EDITABLE.includes(k))) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn ghost tiny';
      btn.textContent = '回填';
      btn.style.marginLeft = 'auto';
      btn.addEventListener('click', () => {
        for (const [k, v] of Object.entries(item.patch)) state.draft[k] = v;
        renderAll();
        refreshApplyButton();
        toast('ok', '已回填到草稿，未写入设备');
      });
      li.append(btn);
    }
    list.append(li);
  }
}

/**
 * Cards that currently hold unsaved edits, in screen order, each with its
 * label and draft count. One collector — pendingCards, renderTodo and
 * firstPendingCard each walked CARD_SCOPES + the three special cards before.
 */
function dirtyCards() {
  const all = pending();
  const out = [];
  const push = (label, card, count) => {
    if (count > 0 && card) out.push({ label, card, count });
  };
  for (const scope of CARD_SCOPES) {
    push(scope.label, $(scope.card), scope.keys.filter((k) => all[k] !== undefined).length);
  }
  push(SCOPE_LABEL.rate, $('in-rate').closest('.card'), rateDirty() ? 1 : 0);
  push(SCOPE_LABEL.rgb, $('card-rgb'), rgbDirty() ? 1 : 0);
  push(SCOPE_LABEL.keys, $('card-keys'), keysDirty());
  return out;
}

/** Cards that currently hold unsaved edits, in screen order. */
function pendingCards() {
  return dirtyCards().map((d) => d.card);
}

let todoSig = '';

/** Overview: which cards are holding edits, and how many each. */
function renderTodo() {
  const card = $('card-todo');
  const list = $('todo-list');
  if (!card || !list) return;
  const items = dirtyCards().map((d) => ({ label: d.label, count: `${d.count} 项`, card: d.card }));

  card.classList.toggle('hidden', items.length === 0);
  const count = $('todo-count');
  if (count) count.textContent = items.length ? `${items.length} 张卡片` : '—';

  // Rebuilding on every 500 ms poll would drop keyboard focus from a row.
  const sig = items.map((i) => `${i.label}:${i.count}`).join('|');
  if (sig === todoSig) return;
  todoSig = sig;
  list.textContent = '';
  for (const item of items) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'todo-row';
    const name = document.createElement('span');
    name.className = 'todo-name';
    name.textContent = item.label;
    const num = document.createElement('span');
    num.className = 'todo-count';
    num.textContent = item.count;
    row.append(name, num);
    row.addEventListener('click', () => revealCard(item.card));
    list.append(row);
  }
}

/**
 * Import overwrites the whole 192-byte block, so show what moves first.
 *
 * The old gate was a one-line confirm: "this writes all 192 bytes". True, and
 * useless — it never said which bytes.
 */
async function askImportConfirm(hex) {
  const clean = String(hex).replace(/\s+/g, '').toLowerCase();
  if (!/^[0-9a-f]+$/.test(clean) || clean.length !== 384) {
    toast('err', `文件不是 192 字节的配置块（读到 ${clean.length / 2} 字节）`);
    return false;
  }
  let current = '';
  try {
    current = (await invoke('export_block')).hex;
  } catch (e) {
    toast('err', `读取当前配置失败：${e}`);
    return false;
  }
  const changed = [];
  for (let i = 0; i < 192; i += 1) {
    const before = current.slice(i * 2, i * 2 + 2);
    const after = clean.slice(i * 2, i * 2 + 2);
    if (before !== after) changed.push(`0x${i.toString(16).padStart(2, '0').toUpperCase()}  ${before} → ${after}`);
  }
  if (!changed.length) {
    toast('ok', '文件和设备当前配置完全一致，没有写入任何内容');
    return false;
  }
  const preview = changed.slice(0, 8);
  if (changed.length > preview.length) preview.push(`…另有 ${changed.length - preview.length} 个字节不同`);
  return askConfirm({
    title: '导入配置',
    text: `整块 192 字节写入，其中 ${changed.length} 个字节会变：`,
    items: preview,
    confirmLabel: '覆盖设备配置',
    danger: true,
  });
}

// ── in-app confirmation ─────────────────────────────────────────────────

/**
 * Ask before something irreversible, inside the app.
 *
 * `window.confirm` / `prompt` in WebView2 are OS dialogs: they print the page
 * origin, ignore the light/dark theme, block painting, and cannot be driven by
 * the tests. This returns a promise so callers read like the old code.
 */
function askConfirm({
  title,
  text = '',
  items = [],
  expect = '',
  confirmLabel = '确定',
  danger = false,
} = {}) {
  const dlg = $('ask');
  $('ask-title').textContent = title;
  const body = $('ask-text');
  body.textContent = '';
  if (text) {
    const p = document.createElement('p');
    p.style.margin = '0';
    p.textContent = text;
    body.append(p);
  }
  if (items.length) {
    const ul = document.createElement('ul');
    for (const line of items) {
      const li = document.createElement('li');
      li.textContent = line;
      ul.append(li);
    }
    body.append(ul);
  }

  const ok = $('ask-ok');
  const cancel = $('ask-cancel');
  const wrap = $('ask-field-wrap');
  const field = $('ask-field');
  const needTyped = Boolean(expect);

  wrap.classList.toggle('hidden', !needTyped);
  $('ask-field-label').textContent = needTyped ? `请输入「${expect}」继续` : '';
  field.value = '';
  ok.textContent = confirmLabel;
  ok.classList.toggle('danger', danger);
  ok.classList.toggle('primary', !danger);
  ok.disabled = needTyped;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      ok.removeEventListener('click', onOk);
      cancel.removeEventListener('click', onCancel);
      field.removeEventListener('input', onInput);
      dlg.removeEventListener('cancel', onCancel);
      if (typeof dlg.close === 'function' && dlg.open) dlg.close();
      else dlg.removeAttribute('open');
      resolve(value);
    };
    const onOk = (event) => {
      event.preventDefault();
      if (ok.disabled) return;
      finish(true);
    };
    const onCancel = (event) => {
      event.preventDefault();
      finish(false);
    };
    const onInput = () => {
      ok.disabled = field.value.trim() !== expect;
    };

    ok.addEventListener('click', onOk);
    cancel.addEventListener('click', onCancel);
    if (needTyped) field.addEventListener('input', onInput);
    // Esc fires `cancel` on the element; treat it exactly like 取消.
    dlg.addEventListener('cancel', onCancel);

    try {
      if (typeof dlg.showModal === 'function') dlg.showModal();
      else dlg.setAttribute('open', '');
    } catch {
      dlg.setAttribute('open', '');
    }
    (needTyped ? field : ok).focus();
  });
}


/** Drop one card's draft edits and repaint everything from the device snapshot. */
function revertScope(key) {
  const scope = scopeOf(key);
  if (!scope) return;
  for (const field of scope.keys) delete state.draft[field];
  renderAll();
  refreshApplyButton();
  toast('ok', `已撤销「${scope.label}」的未应用改动`);
}

/** Highlight a card, switching to its page first when it lives on another one. */
function revealCard(card) {
  if (!card) return;
  const page = card.closest('.page');
  if (page && !page.classList.contains('active')) {
    switchPage(page.id.replace(/^page-/, ''));
  }
  card.scrollIntoView({ block: 'center', behavior: 'smooth' });
  card.classList.remove('flash');
  void card.offsetWidth;
  card.classList.add('flash');
}

/** The card the top-bar counter points at: first one with anything pending. */
function firstPendingCard() {
  return dirtyCards()[0]?.card ?? null;
}

let pendingCursor = 0;

/**
 * Each click moves on to the next card with pending work, wrapping at the end.
 * Always jumping to the first one made the button useless past the first card.
 */
function jumpToPending() {
  const cards = pendingCards();
  if (!cards.length) return;
  const card = cards[pendingCursor % cards.length];
  pendingCursor = (pendingCursor + 1) % cards.length;
  revealCard(card);
}

function edit(key, value) {
  state.draft[key] = value;
  // DPI stages and the active index travel together, exactly like the vendor app.
  if (key === 'dpiStages' || key === 'activeStage') {
    state.draft.dpiStages = effectiveStages();
    state.draft.activeStage = effectiveStage();
  }
  refreshApplyButton();
}

const effectiveStages = () => state.draft.dpiStages ?? state.snapshot?.dpiStages ?? [];
const effectiveStage = () => state.draft.activeStage ?? state.snapshot?.activeStage ?? 0;
const effectiveCount = () =>
  state.draft.stageCount ?? state.snapshot?.stageCount ?? effectiveStages().length;

/**
 * Grow or shrink the live stage list, filling new slots from a ladder.
 *
 * The eight records always exist in flash; this only changes how many of them
 * the mouse cycles through. New slots get `last * 2` like the vendor presets
 * (400/800/1600/3200 …) rather than a duplicate, so stepping the count up and
 * pressing the DPI button lands on a sensitivity that is actually different.
 */
function resizeStages(n) {
  const count = Math.min(MAX_STAGES, Math.max(1, n));
  const stages = [...effectiveStages()];
  while (stages.length < count) {
    const last = stages[stages.length - 1] ?? 400;
    stages.push(normalizeCpi(last * 2));
  }
  stages.length = count;
  state.draft.stageCount = count;
  state.draft.dpiStages = stages;
  state.draft.activeStage = Math.min(effectiveStage(), count - 1);
  return count;
}

// ── device art ──────────────────────────────────────────────────────────
// The overview card shows the real product render instead of generic line
// art. Images come from assets/devices.json; a mouse that is not in the
// manifest keeps the built-in SVG.
let deviceImages = null;

async function loadDeviceImages() {
  if (deviceImages) return deviceImages;
  try {
    deviceImages = await (await fetch('assets/devices.json')).json();
  } catch {
    deviceImages = { devices: [] };
  }
  return deviceImages;
}

/** Match the reported device name against the manifest (case-insensitive). */
function pickDeviceImage(name) {
  const hay = (name || '').toLowerCase();
  for (const entry of deviceImages?.devices ?? []) {
    if ((entry.match || []).some((key) => hay.includes(String(key).toLowerCase()))) {
      return entry;
    }
  }
  return null;
}

async function applyDeviceArt(name) {
  const img = $('device-img');
  const svg = $('device-svg');
  const entry = pickDeviceImage(name);
  if (!entry) {
    img.classList.add('hidden');
    svg.classList.remove('hidden');
    return;
  }
  img.src = entry.image;
  img.classList.remove('hidden');
  svg.classList.add('hidden');
}

// ── data flow ───────────────────────────────────────────────────────────

async function loadDevice() {
  try {
    const info = await invoke('device_info');
    state.info = info;
    state.online = true;
    // The rail header names whatever is actually plugged in. It used to be a
    // hard-coded "玄派 · P1 Ultra 4K" in the HTML, so a P1 Pro Max receiver
    // never changed it.
    const full = `${info.brand} · ${info.name}`;
    const rail = $('brand-device');
    rail.textContent = full;
    rail.title = `${full} · ${info.mode} · PID 0x${info.productId.toString(16).toUpperCase()} · 回报率上限 ${info.maxRateHz} Hz`;
    $('dev-name').textContent = full;
    $('dev-mode').textContent = info.mode;
    const pairDevice = $('pair-device');
    if (pairDevice) {
      pairDevice.textContent =
        `当前接收器：${full} · ${info.mode}（PID 0x${info.productId.toString(16).toUpperCase()}）`;
    }
    $('m-fw-mouse').textContent = info.firmwareMouse ?? '—';
    $('m-fw-dongle').textContent = info.firmwareDongle ?? '—';
    $('conn-dot').className = 'dot on';
    $('conn-text').textContent = info.receiver ? `${info.name} 接收器已连接` : '已连接';
    setEmptyState(false);
    renderFirmwareInfo(info);
    renderDongleRgb(info);
    renderLongRange(info);
    renderProfiles(info);
    await rememberCurrentReceiver(info);
    await applyDeviceArt(info.name);
    logLine(`已连接 ${info.name}（PID 0x${info.productId.toString(16)}）`);
  } catch (e) {
    await markOffline(String(e));
  }
}

/** The firmware page mirrors the versions plus the ids a firmware image is checked against. */
function renderFirmwareInfo(info) {
  $('fw-mouse').textContent = info.firmwareMouse ?? '—';
  $('fw-dongle').textContent = info.firmwareDongle ?? '—';
  $('fw-mcu-mouse').textContent = info.mcuMouse || '—';
  $('fw-mcu-dongle').textContent = info.mcuDongle || '—';
  $('fw-ids').textContent = info.cid != null ? `${info.cid} / ${info.mid}` : '—';
}

async function loadConfig(quick = false) {
  try {
    const snapshot = await invoke('read_all', { quick });
    adoptSnapshot(snapshot);
    state.draft = {};
    renderAll();
    banner('');
    logLine(`读取配置成功：${snapshot.dpiStages.length} 档 DPI`);
  } catch (e) {
    const message = `${e}`;
    logLine(`读取配置失败：${message}`);
    banner(/待机|没有响应|没有应答|停在下|stopped|asleep|not answer/i.test(message) ? WAKE_HINT : message, true, {
      label: '唤醒设备',
      run: wakeAndReload,
    });
  }
}

async function loadConnection() {
  // Kept for the pairing flow, which asks `state.connection.online` to choose
  // its wording. The two cards that used to render this are gone: the rail
  // badge already says whether the receiver can see the mouse.
  try {
    state.connection = await invoke('connection');
  } catch (e) {
    state.connection = null;
    logLine(`读取连接状态失败：${e}`);
  }
}

// ── receiver archive (beta) ──────────────────────────────────────────────
//
// Each dongle this machine has seen is remembered by `pid:cid:mid` — the same
// numbers the pairing payload needs. Swapping dongles then becomes "plug it
// in, click the row": the row that lights up is the one that is plugged in,
// and 切换 runs the usual 0x05 re-pair with the ids already right.

/** The store key the Rust side builds (`receiver_key` in lib.rs). */
function receiverKey(info) {
  if (!info || info.cid == null || info.mid == null) return null;
  return `${info.productId.toString(16)}:${info.cid.toString(16).padStart(2, '0')}:${info.mid
    .toString(16)
    .padStart(2, '0')}`;
}

/** A profile shows the user's nickname when it has one, the model otherwise. */
const receiverLabel = (r) => (r.label || '').trim() || r.model;

/** Refresh the archive from disk and repaint the card. Never throws. */
async function loadReceivers() {
  try {
    state.receiverStore = (await invoke('receivers')) ?? { receivers: [], boundKey: null };
  } catch (e) {
    logLine(`读取接收器档案失败：${e}`);
    state.receiverStore = { receivers: [], boundKey: null };
  }
  renderReceivers();
}

/** Record a sighting of whatever is plugged in. Called on every connect. */
async function rememberCurrentReceiver(info) {
  const key = receiverKey(info);
  if (!key) return; // ids unknown: there is nothing to pair with later either
  try {
    state.receiverStore =
      (await invoke('receiver_remember', {
        pid: info.productId,
        cid: info.cid,
        mid: info.mid,
        brand: info.brand,
        model: info.name,
        mode: info.mode,
        fwDongle: info.firmwareDongle ?? null,
      })) ?? state.receiverStore;
  } catch (e) {
    logLine(`记录接收器失败：${e}`);
  }
  renderReceivers();
}

/**
 * Paint the archive. The plugged-in receiver sorts first and gets the
 * highlight; its action button is 切换 unless the mouse is already answering
 * through it (then there is nothing to switch to).
 */
function renderReceivers() {
  const list = $('receiver-list');
  const hint = $('receiver-hint');
  if (!list) return;
  const store = state.receiverStore ?? { receivers: [], boundKey: null };
  const rows = [...(store.receivers ?? [])];
  // Current first, then most recently seen.
  const currentKey = state.online ? receiverKey(state.info) : null;
  rows.sort(
    (a, b) => (b.key === currentKey) - (a.key === currentKey) || b.lastSeen - a.lastSeen
  );

  list.innerHTML = '';
  for (const r of rows) {
    const isCurrent = r.key === currentKey;
    const isBound = store.boundKey === r.key;
    const li = document.createElement('li');
    li.className = `receiver-row${isCurrent ? ' current' : ''}`;

    const body = document.createElement('div');
    body.className = 'receiver-body';
    const title = document.createElement('div');
    title.className = 'receiver-title';
    const name = document.createElement('b');
    name.textContent = receiverLabel(r);
    title.append(name);
    if (isCurrent) {
      const badge = document.createElement('span');
      badge.className = 'pill';
      badge.textContent = '当前插入';
      title.append(badge);
    }
    if (isBound) {
      const badge = document.createElement('span');
      badge.className = 'pill';
      badge.textContent = '已配对';
      title.append(badge);
    }
    const label = document.createElement('input');
    label.className = 'receiver-label';
    label.value = r.label || '';
    label.placeholder = '备注名';
    label.dataset.key = r.key;
    title.append(label);
    body.append(title);

    const meta = document.createElement('div');
    meta.className = 'receiver-meta';
    const seen = new Date(r.lastSeen * 1000);
    const seenText = Number.isFinite(seen.getTime())
      ? `${seen.getFullYear()}-${String(seen.getMonth() + 1).padStart(2, '0')}-${String(
          seen.getDate()
        ).padStart(2, '0')}`
      : '—';
    meta.textContent =
      `PID 0x${r.pid.toString(16).toUpperCase()} · CID/MID ${r.cid}/${r.mid}` +
      ` · 固件 ${r.fwDongle ?? '—'}` +
      ` · 上次使用 ${seenText}` +
      (r.lastPaired ? ` · 上次配对 ${new Date(r.lastPaired * 1000).toLocaleDateString()}` : '');
    body.append(meta);
    li.append(body);

    const actions = document.createElement('div');
    actions.className = 'receiver-actions';
    const switchBtn = document.createElement('button');
    switchBtn.className = `btn ${isCurrent && !isBound ? 'primary' : 'ghost'}`;
    switchBtn.dataset.key = r.key;
    if (!isCurrent) {
      switchBtn.textContent = '未插入';
      switchBtn.disabled = true;
      switchBtn.title = '把这台接收器插到电脑上，这一行会变成「当前插入」，再点即可切换';
    } else if (isBound && state.online) {
      switchBtn.textContent = '已连接';
      switchBtn.disabled = true;
      switchBtn.title = '鼠标正通过这个接收器工作，无需切换';
    } else {
      switchBtn.textContent = '切换到此接收器';
      switchBtn.dataset.act = 'switch';
    }
    actions.append(switchBtn);

    const forgetBtn = document.createElement('button');
    forgetBtn.className = 'btn ghost';
    forgetBtn.textContent = '忘记';
    forgetBtn.dataset.act = 'forget';
    forgetBtn.dataset.key = r.key;
    if (isCurrent) {
      forgetBtn.disabled = true;
      forgetBtn.title = '正在使用的接收器不能忘记';
    }
    actions.append(forgetBtn);
    li.append(actions);
    list.append(li);
  }

  if (hint) {
    if (!rows.length) {
      hint.textContent = '还没有记住任何接收器；插上接收器并连上后会自动记入。';
    } else if (currentKey) {
      const cur = rows.find((r) => r.key === currentKey);
      const bound = rows.find((r) => r.key === store.boundKey);
      if (cur && bound && cur.key !== bound.key) {
        hint.textContent =
          `当前插入的是「${receiverLabel(cur)}」，但鼠标上次配对的是「${receiverLabel(bound)}」。` +
          '点当前行的「切换到此接收器」，再按住 左键+中键+右键 3 秒即可完成切换。';
      } else {
        hint.textContent = '换接收器时把它插上，点对应行的「切换到此接收器」即可。';
      }
    } else {
      hint.textContent = '未检测到接收器（或接收器没有身份信息）。';
    }
  }
}

/**
 * Bluetooth mode lives outside the 2.4 GHz receiver entirely: the mouse shows
 * up as its own HID-over-GATT device, so this scan is independent of whether
 * the dongle answers. It is the only way to see the mouse while the bottom
 * switch sits on the Bluetooth position — and the battery service is the one
 * reading available there.
 *
 * It walks the radio, so it is not cheap: cache it for a while and let the
 * polling loop reuse the result instead of rescanning on every miss.
 */
/**
 * Bluetooth mode lives outside the 2.4 GHz receiver entirely: the mouse shows up
 * as its own HID-over-GATT device. The offline path uses this to tell "mouse is
 * on Bluetooth" apart from "mouse is gone" — it walks the radio, so the result
 * is cached and reused by the polling loop.
 */
const BLE_SCAN_TTL = 20000;
async function bluetoothSnapshot(force = false) {
  const now = Date.now();
  if (!force && state.bluetooth && now - (state.bleAt ?? 0) < BLE_SCAN_TTL) {
    return state.bluetooth;
  }
  const devices = await invoke('bluetooth');
  state.bluetooth = devices ?? [];
  state.bleAt = now;
  return state.bluetooth;
}

// How long we keep watching. The receiver itself counts down from 23 s, so a
// little more than that covers the whole window without over-running it.
const PAIR_WINDOW_MS = 26000;

/**
 * Re-pairing is destructive: opening the window drops the live link, and a
 * mouse that never answers it may not come back on its own. So the user gets
 * the whole plan up front, and the app then waits through the receiver's own
 * countdown instead of declaring "failed" 300 ms after pressing the button.
 */
async function startPairing(profile = null) {
  if (state.pairing) return;
  const note = $('pair-note');
  const wasOnline = state.connection?.online === true;
  // The archive's 切换 button passes the profile it came from, so the dialog
  // can name the receiver being switched to instead of "this one".
  const target = profile ? `「${receiverLabel(profile)}」` : '这个接收器';
  const ok = await askConfirm({
    title: profile ? `切换到 ${target}` : '重新配对接收器',
    text: wasOnline
      ? '鼠标现在正通过这个接收器正常工作。重新配对会先断开它几秒；如果它俩本来就是一对，不需要重新配对。'
      : `接收器会打开约 23 秒的对码窗口，期间鼠标暂时失去响应。${profile ? `目标：${target}。` : ''}`,
    items: [
      '只保留要配对的那一个接收器（1K 与 4K 不能混用）',
      '鼠标底部开关拨到 2.4G 档',
      '按住左键 + 中键 + 右键约 3 秒，直到对码指示灯快闪',
      '把鼠标靠近接收器，再点下面的按钮',
    ],
    confirmLabel: profile ? '切换' : '开始配对',
    danger: wasOnline,
  });
  if (!ok) return;

  const btn = $('btn-pair');
  btn.disabled = true;
  btn.textContent = '配对中…';
  state.pairing = true;
  logLine('打开配对窗口…');

  let bonded = false;
  // State 2 means "bonded"; it is the success tell the vendor's own dialog
  // uses. Waiting for the countdown to be interrupted (the old condition) made
  // a 4K receiver that reports the bond only after the window closes look like
  // a timeout. The window still has to have been open first, so a bond that
  // existed before this attempt cannot be mistaken for a new one.
  let opened = false;
  let sawMouse = false;
  try {
    const start = await invoke('pair_begin');
    opened = start.window === true;
    logLine(
      `配对指令已发送（CID 0x${start.cid.toString(16)} MID 0x${start.mid.toString(16)}，` +
        `载荷 ${start.variant}${opened ? '，对码窗口已打开' : ''}）`
    );
    note.textContent = opened
      ? '接收器已进入对码状态，正在等待鼠标…' +
        '（若鼠标的对码灯已经不闪了，请再长按一次 左键+中键+右键 3 秒）'
      : '配对指令已被接收器接受，正在等它打开对码窗口…' +
        '（若鼠标的对码灯已经不闪了，请再长按一次 左键+中键+右键 3 秒）';
    const deadline = Date.now() + PAIR_WINDOW_MS;
    while (Date.now() < deadline) {
      await sleep(600);
      const poll = await invoke('pair_poll');
      if (!opened && poll.state === 1) {
        opened = true;
        note.textContent = '接收器正在等待鼠标，请让鼠标保持快闪并靠近接收器。';
        logLine('配对状态：配对中');
      }
      if (opened && poll.state === 2) {
        bonded = true;
        logLine('接收器报告已绑定（0x06 状态 2）');
        break;
      }
      if (opened && poll.online) {
        sawMouse = true;
        bonded = true;
        break;
      }
      if (poll.left > 0) {
        btn.textContent = `配对中…${poll.left}s`;
      }
    }

    if (bonded) {
      const how = sawMouse ? '鼠标已应答接收器' : '接收器报告已绑定';
      note.textContent = `配对成功：${how}。鼠标几秒内会连回来，可以直接移动它试试。`;
      logLine(`配对成功（${how}）`);
      toast('ok', '配对成功');
      // The archive keeps "which receiver is the mouse on" — only a pair that
      // actually landed may move that mark.
      const boundKey = receiverKey(state.info);
      if (boundKey) {
        try {
          state.receiverStore =
            (await invoke('receiver_bound', { key: boundKey })) ?? state.receiverStore;
        } catch (e) {
          logLine(`更新接收器档案失败：${e}`);
        }
      }
    } else if (!opened) {
      note.textContent =
        '接收器接受了配对指令，但一直没有报告对码窗口。请只保留要配对的这一个接收器，' +
        '换一个 USB 口直接插在电脑上（不要经过 USB 集线器）后再试。';
      logLine('配对失败：接收器没有打开对码窗口');
      toast('err', '接收器没有进入对码状态');
    } else {
      note.textContent =
        '对码窗口已关闭，期间没有鼠标应答。请确认鼠标在 2.4G 档、有电、靠近接收器，' +
        '并长按 左键+中键+右键 到指示灯快闪后再试一次；4K 接收器配对成功后可能需要重启鼠标。';
      logLine('配对超时：对码窗口内没有鼠标应答');
      toast('err', '这次没有等到鼠标');
    }
  } catch (e) {
    note.textContent = `无法进入配对模式：${e}`;
    logLine(`配对失败：${e}`);
    toast('err', `配对失败：${e}`);
  } finally {
    state.pairing = false;
    btn.disabled = false;
    btn.textContent = '开始配对';
    await loadConnection();
    renderReceivers();
  }
}

/** A missing receiver and a sleeping mouse need different instructions. */
const isMissingDevice = (message) =>
  /VID 3554|没有找到|no Metaphyuni|could not be opened|无法打开接收器|没有检测到接收器/i.test(
    message || ''
  );

/**
 * Offline shows a checklist instead of four em dashes.
 *
 * "未检测到设备" on its own left people clicking 重新读取 without knowing what
 * to check; the three causes below are the only ones this device has.
 */
function setEmptyState(offline) {
  const box = $('dev-empty');
  const metrics = document.querySelector('#page-overview .metrics');
  if (box) box.classList.toggle('hidden', !offline);
  if (metrics) metrics.classList.toggle('hidden', offline);
}

async function markOffline(reason) {
  state.online = false;
  offlineSince = Date.now();
  renderReceivers();
  $('conn-dot').className = 'dot off';
  $('conn-text').textContent = '未连接';
  const pairDevice = $('pair-device');
  if (pairDevice) {
    pairDevice.textContent = '当前接收器：未检测到（请只插要配对的那一个接收器）';
  }
  // Nothing to write to while the link is down.
  $('btn-rate-apply').disabled = true;
  $('btn-rgb-apply').disabled = true;
  $('btn-rgb-revert').disabled = true;
  // Long range, the profile picker and the factory reset all write straight to
  // the device, so nothing should be clickable while the link is down.
  $('in-longrange').disabled = true;
  $('in-profile').disabled = true;
  $('btn-factory-reset').disabled = true;
  // Same for the key table and the indicator light: both write immediately.
  $('btn-keys-apply').disabled = true;
  $('btn-keys-default').disabled = true;

  // The receiver being silent has two very different explanations. If the
  // mouse is sitting on the Bluetooth channel it is still there — just on a
  // different radio — so look for it over BLE before declaring it missing.
  let ble = null;
  try {
    const devices = await bluetoothSnapshot(false);
    ble = devices.find((d) => d.connected) ?? devices[0] ?? null;
  } catch {
    ble = null;
  }

  if (ble) {
    $('dev-name').textContent = ble.name || '玄派鼠标（蓝牙）';
    $('dev-mode').textContent = ble.connected ? '蓝牙 · 已连接' : '蓝牙 · 未连接';
    // The rail follows the device even when it arrives over Bluetooth.
    $('brand-device').textContent = ble.name || '玄派鼠标（蓝牙）';
    $('conn-text').textContent = ble.connected ? '蓝牙已连接' : '蓝牙未连接';
    if (ble.battery != null) {
      $('m-battery').textContent = String(ble.battery);
      $('m-battery-bar').style.width = `${ble.battery}%`;
      $('m-battery-hint').textContent = '来自蓝牙电池服务（0x180F）';
    }
    banner(
      '鼠标正在蓝牙档：蓝牙链路只暴露标准电量服务，DPI／回报率等配置读写需要切回 2.4G 或有线档。',
      true,
      { label: '打开连接页', run: () => switchPage('connection') },
    );
    logLine(`蓝牙模式：${ble.name}（${ble.address}）电量 ${ble.battery ?? '—'}%`);
    // Bluetooth mode has no receiver in the loop: the LED card (and its
    // writes) belong to the 4K dongle and must not pretend otherwise.
    state.mouseOnBt = !!ble.connected;
    updateRgbVisibility();
    return;
  }

  const label = isMissingDevice(reason) ? '未检测到接收器' : '未检测到设备';
  $('dev-name').textContent = label;
  setEmptyState(true);
  $('dev-mode').textContent = '—';
  const rail = $('brand-device');
  rail.textContent = '未连接设备';
  rail.removeAttribute('title');
  // Only the value elements carry an id. Clearing every <span> in a <dd> also
  // wiped the "%" and "CPI" unit labels and the firmware row labels, so select
  // by id and leave the static text alone.
  [...document.querySelectorAll('.metrics [id]')].forEach((el) => {
    el.textContent = '—';
  });
  $('m-battery-bar').style.width = '0%';
  $('m-battery-hint').textContent = '';
  // Nothing can be written while the link is down, so every inline apply bar
  // has to go dead too — not just the four buttons listed above.
  refreshApplyButton();
  const message = reason || WAKE_HINT;
  banner(message, true, {
    label: isMissingDevice(message) ? '重新检测' : '唤醒设备',
    run: isMissingDevice(message) ? redetect : wakeAndReload,
  });
}

/** Drop the cached handle and look for the receiver again from scratch. */
async function redetect() {
  banner('正在重新检测设备…');
  logLine('重新检测设备…');
  try {
    await invoke('forget');
  } catch {
    /* forget only clears the cached handle; failing to do so is harmless */
  }
  await loadDevice();
  await loadConnection();
  try {
    const s = await invoke('status', { full: true });
    if (s.online) {
      state.online = true;
      state.missed = 0;
      banner('');
      renderStatus(s);
      await loadConfig();
      toast('ok', '已找到设备');
      return;
    }
  } catch {
    /* fall through to the offline banner below */
  }
  await markOffline(WAKE_HINT);
}

// Polling discipline: one poll in flight at a time, and the interval stretches
// while the mouse stays silent. A fixed 600 ms tick against a device that needs
// ~0.5 s to time out means the app never idles — which is what made an absent
// mouse look like a hung program.
let pollBusy = false;
let pollCount = 0;
// Wake-up diagnostics. The log records when the link dropped, which call found
// it again, and the gap in milliseconds — so the poke path can be verified from
// the panel itself instead of by watching a stopwatch.
let offlineSince = 0;
let lastPoke = 0;
let pokeSeq = 0;

/** Pure 1-second verdict for the wake-up log; covered by tests/poke-verdict.test.js. */
function pokeVerdict(pokeMs) {
  if (pokeMs == null) return '由定时轮询恢复，本次没有输入探测';
  if (!Number.isFinite(pokeMs) || pokeMs < 0) return '输入耗时无效，需继续排查';
  return pokeMs <= 1000 ? '输入路径通：1 秒内恢复' : '输入路径未达 1 秒目标，需继续排查';
}

async function pollStatus(origin = '定时') {
  // During pairing the receiver is busy negotiating; during flashing the
  // vendor helper owns the device. Polling either time steals replies or
  // contends for the HID handle, so both get the same refusal.
  if (pollBusy || state.pairing || state.flashing) return;
  pollBusy = true;
  try {
    // The battery costs an extra command round trip; the poll only needs to know
    // whether the mouse answers at all.
    const s = await invoke('status', { full: false });
    if (!s.online) {
      // Each miss costs a full read timeout (~470 ms), so jump straight to the
      // slow cadence instead of paying two more fast rounds first.
      state.missed = Math.max((state.missed || 0) + 1, 3);
      if (state.online) await markOffline(WAKE_HINT);
      if (origin === '输入') logLine(`输入探测 #${pokeSeq}：设备仍未应答`);
      return;
    }
    state.missed = 0;
    if (!state.online) {
      // Came back: re-read everything so the panel is not showing stale values.
      const offlineMs = offlineSince ? Date.now() - offlineSince : 0;
      const pokeMs = origin === '输入' && lastPoke ? Date.now() - lastPoke : null;
      logLine(
        `链路恢复：由${origin}探测找到，距断开 ${offlineMs} ms` +
          (pokeMs == null ? '' : `，距输入 ${pokeMs} ms`) +
          ` — ${pokeVerdict(pokeMs)}`,
      );
      state.online = true;
      offlineSince = 0;
      banner('');
      await loadDevice();
      await loadConfig();
      // The quick poll never carries the battery; without one full read here it
      // would stay at "—" until the next manual refresh.
      try {
        renderStatus(await invoke('status', { full: true }));
      } catch {
        /* battery is optional; the next periodic full poll retries */
      }
      return;
    }
    // Every ~15 s pay one extra round trip for the battery so the gauge does
    // not sit on a stale number (or an em dash after a sleepy boot) forever.
    pollCount += 1;
    if (pollCount % 25 === 0) {
      try {
        renderStatus(await invoke('status', { full: true }));
      } catch {
        /* keep the last values */
      }
    }
    renderStatus(s);
  } catch {
    state.missed = (state.missed || 0) + 1;
    /* a single missed poll is normal while the mouse idles */
  } finally {
    pollBusy = false;
  }
}

/** 600 ms while it answers, up to 5 s while it does not. */
function schedulePoll() {
  const missed = state.missed || 0;
  const delay = missed === 0 ? 600 : Math.min(5000, 600 * 2 ** Math.min(missed, 3));
  setTimeout(async () => {
    await pollStatus();
    schedulePoll();
  }, delay);
}

/**
 * While the link is down the poll slows to ~5 s. That keeps a sleeping mouse
 * from being hammered, but it would also make a wake-up feel like a hang — so
 * any pointer or key activity (the user just touched the mouse, or is about to)
 * nudges one poll immediately. Throttled, because pointermove is chatty.
 */
function pokePoll() {
  if (state.online || state.pairing || state.flashing) return;
  const now = Date.now();
  if (now - lastPoke < 800) return;
  lastPoke = now;
  pokeSeq += 1;
  // The log is the proof: it records that input fired and pollStatus logs what
  // that exact read found. No stopwatch and no user observation needed.
  if (pollBusy) {
    logLine(`输入 #${pokeSeq}：已有读取在进行，本次不重复发起`);
    return;
  }
  logLine(`输入 #${pokeSeq}：立即读取设备`);
  void pollStatus('输入');
}
window.addEventListener('pointermove', pokePoll, { passive: true });
window.addEventListener('keydown', pokePoll, { passive: true });

function renderStatus(s) {
  // `status` returns the full Battery struct { level, charging, millivolts };
  // older builds sent a bare number, so both shapes are accepted here.
  const batt = s.battery;
  const level = batt == null ? null : (typeof batt === 'object' ? batt.level : batt);
  // The poll skips the battery round trip on purpose; when it is absent keep the
  // last value rather than blanking the panel on every tick.
  if (level != null) {
    // The device reports charge in 5 % steps, so "85" can sit there while the
    // cell drains. When there is a discharge voltage, the curve estimate is
    // the finer reading; while charging the voltage is meaningless and the
    // device's own level is the honest answer.
    const shown =
      batt && typeof batt === 'object' && batt.estimate != null
        ? Math.round(batt.estimate)
        : level;
    $('m-battery').textContent = shown;
    $('m-battery-bar').style.width = `${shown}%`;
    const notes = [];
    if (batt && typeof batt === 'object') {
      if (batt.charging) {
        notes.push('充电中');
      } else if (batt.estimate != null) {
        notes.push(`设备报告 ${level}%`);
      }
      if (batt.millivolts) notes.push(`${batt.millivolts} mV`);
    }
    $('m-battery-hint').textContent = notes.join(' · ');
  }
  // Same policy as the battery: one failed sub-read while the mouse dozes off
  // must not blank a value that was true a second ago.
  if (s.dpi != null) $('m-dpi').textContent = s.dpi;
  if (s.dpiIndex != null) $('m-stage').textContent = s.dpiIndex;
  if (s.rateByte != null) $('m-rate').textContent = rateLabel(s.rateByte);

  // The device is the authority on the active stage, so follow it live — this is
  // what makes the highlighted row track the physical DPI button.
  if (state.snapshot && s.dpiIndex != null) {
    const stage = s.dpiIndex - 1;
    if (stage !== state.snapshot.activeStage && state.draft.activeStage === undefined) {
      state.snapshot.activeStage = stage;
      renderDpi();
    }
  }

  // The rate the mouse is running now, straight from the header read, so the
  // picker follows the device even before the full block is read again.
  if (s.rateByte != null && state.snapshot) {
    state.snapshot.reportRate = s.rateByte;
    state.snapshot.rateHz = REPORT_RATE[s.rateByte]
      ? Number(REPORT_RATE[s.rateByte].replace(' Hz', ''))
      : null;
    updateRateButton();
  }

  // A mouse that answered this poll is on the receiver link, not Bluetooth;
  // keep the LED card's visibility rule fresh without another scan.
  if (s.online) state.mouseOnBt = false;
  updateRgbVisibility();
}

// ── rendering ───────────────────────────────────────────────────────────

function renderAll() {
  renderOverview();
  renderDpi();
  renderButtons();
  renderPerformance();
  renderSensorMode();
  refreshApplyButton();
}

function renderOverview() {
  const s = state.snapshot;
  const draft = { ...s, ...state.draft };
  if (!s) return;
  $('kv-debounce').textContent = `${draft.debounce ?? '—'} ms`;
  $('kv-motion').textContent = draft.motionSync ? '开' : '关';
  $('kv-ripple').textContent = draft.rippleControl ? '开' : '关';
}

/**
 * Fallback tab colours when the device reports none. Chosen to stay apart at
 * a glance, like the vendor driver's stage tabs.
 */
const STAGE_FALLBACK_COLORS = ['#2f6bff', '#22c55e', '#eab308', '#22d3ee', '#f97316', '#a855f7', '#ef4444'];

function stageColor(index) {
  return state.snapshot?.colors?.[index] ?? STAGE_FALLBACK_COLORS[index % STAGE_FALLBACK_COLORS.length];
}

function isLightColor(css) {
  const value = String(css).trim();
  // Tones arrive as hsl(): lightness is right there, no conversion needed.
  const hsl = /^hsl\(\s*[\d.]+\s*,\s*[\d.]+%\s*,\s*([\d.]+)%\s*\)$/i.exec(value);
  if (hsl) return Number(hsl[1]) > 55;
  const m = /^#?([0-9a-f]{6})$/i.exec(value);
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2] > 0.45;
}

/**
 * ATK-HUB layout, taken from its own stylesheet (dpi-item / dpi-item-active):
 * one neutral card per stage, each carrying its own slider and number field,
 * the active stage marked by a brand-coloured border. No rainbow anywhere —
 * colour lives in a small LED chip, like Synapse's designated-colour swatch.
 */
function renderDpi() {
  const cardsBox = $('dpi-cards');
  const count = effectiveCount();
  const stages = effectiveStages();
  const active = effectiveStage();
  $('dpi-count').textContent = count || '—';

  const select = $('in-stage-count');
  if (select.options.length !== MAX_STAGES) {
    select.innerHTML = '';
    for (let n = 1; n <= MAX_STAGES; n += 1) {
      const opt = document.createElement('option');
      opt.value = String(n);
      opt.textContent = `${n} 档`;
      select.append(opt);
    }
  }
  select.value = String(count);
  select.onchange = () => {
    resizeStages(Number(select.value));
    renderDpi();
    renderOverview();
    refreshApplyButton();
  };

  cardsBox.textContent = '';
  stages.slice(0, count).forEach((cpi, index) => {
    // Uniform full-width rows with four aligned columns (label / slider /
    // value / action). Cards were sparse blobs whose sliders never lined up,
    // and an odd count left a hole in the grid — rows have neither problem.
    const row = document.createElement('div');
    row.className = `dpi-row-item${index === active ? ' current' : ''}`;

    // Style B composition: the value leads (scan anchor), the stage label is
    // a quiet tag after it, and the LED chip travels at the right.
    const ledHex = stageColor(index);

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'dpi-range';
    slider.min = String(CPI_MIN);
    slider.max = String(CPI_MAX);
    slider.step = String(CPI_STEP);
    slider.value = String(cpi);
    slider.setAttribute('aria-label', `第 ${index + 1} 档 CPI`);
    const field = document.createElement('input');
    field.type = 'number';
    field.className = 'dpi-row-num';
    field.min = String(CPI_MIN);
    field.max = String(CPI_MAX);
    field.step = String(CPI_STEP);
    field.value = String(cpi);
    field.setAttribute('aria-label', `第 ${index + 1} 档 CPI 数值`);
    const commitValue = (raw) => {
      const v = normalizeCpi(raw);
      const next = [...effectiveStages()];
      next[index] = v;
      edit('dpiStages', next);
      renderDpi();
      renderOverview();
    };
    // A filled track reads as "how far into the range" — the all-grey rail
    // was the flattest part of the page.
    const paintFill = () => {
      const pct = ((Number(slider.value) - CPI_MIN) / (CPI_MAX - CPI_MIN)) * 100;
      slider.style.setProperty('--fill', `${pct}%`);
    };
    slider.addEventListener('input', () => {
      field.value = slider.value;
      paintFill();
    });
    slider.addEventListener('change', () => commitValue(slider.value));
    paintFill();
    field.addEventListener('change', () => commitValue(field.value));
    const label = document.createElement('span');
    label.className = 'dpi-row-label';
    label.textContent = `DPI ${index + 1}`;
    const chip = document.createElement('span');
    chip.className = `dpi-tab-chip ${isLightColor(ledHex) ? 'on-light' : 'on-dark'}`;
    chip.style.background = ledHex;
    chip.title = `LED 实际颜色 ${ledHex}`;
    row.append(field, label, slider, chip);

    if (state.snapshot?.xyIndependent) {
      const y = document.createElement('span');
      y.className = 'dpi-row-y';
      y.textContent = `× ${state.snapshot.dpiStagesY?.[index] ?? cpi}`;
      y.title = '该档的 Y 轴 CPI（只读：本应用只写 X/Y 相同的档位）';
      row.append(y);
    }

    const action = document.createElement('div');
    action.className = 'dpi-row-action';
    if (index === active) {
      const live = document.createElement('span');
      live.className = 'dpi-card-live';
      live.textContent = '当前';
      action.append(live);
    } else {
      const go = document.createElement('button');
      go.className = 'dpi-card-btn';
      go.type = 'button';
      go.textContent = '设为当前';
      go.disabled = state.busy || !state.online;
      go.addEventListener('click', () => {
        edit('activeStage', index);
        renderDpi();
      });
      action.append(go);
    }
    row.append(action);
    cardsBox.append(row);
  });
}

// ── button assignment ───────────────────────────────────────────────────

/**
 * Pending key assignments: index -> action label. Kept apart from the draft
 * because buttons go out through `set_button`, one write per key with its own
 * left-click guard, not through the whole-block `apply`.
 */
state.keyDraft = {};

/** Marks the row's dropdown choice that opens the combination editor. */
const COMBO_CHOICE = '__combo__';
/** …and the one that opens the macro editor. */
const MACRO_CHOICE = '__macro__';

function keyGroups() {
  const b = state.caps?.buttons ?? {};
  return {
    actions: b.actions ?? ['左键', '右键', '中键', '后退', '前进', 'DPI 循环'],
    unverified: b.unverified ?? [],
    modifiers: b.modifiers ?? [],
    keys: b.keys ?? [],
    consumer: b.consumer ?? [],
  };
}

function keyRows() {
  return state.snapshot?.buttons ?? [];
}

/** The label a row's dropdown should show right now. */
function keyChoice(row) {
  const draft = state.keyDraft[row.index];
  if (draft === undefined) return row.action;
  if (typeof draft === 'string') return draft;
  return draft.macro ? MACRO_CHOICE : COMBO_CHOICE;
}

/** `宏 · 3 步 × 2` — enough to tell two drafts apart in the closed dropdown. */
function macroPreview(entry) {
  if (!entry.macro) return '';
  const name = entry.name ? `${entry.name} · ` : '';
  return `宏：${name}${entry.steps.length} 步`;
}

/** The macro the device holds in this button's slot, from the last full read. */
function storedMacro(index) {
  const list = state.snapshot?.macros ?? [];
  return list.find((m) => m && m.slot === index) ?? null;
}

/**
 * Editor draft from a stored macro.
 *
 * `view.parsed` is the decoder's structured steps — the human-readable lines
 * cannot be turned back into checkboxes and delays, which is exactly why the
 * editor used to open blank on a macro that was already on the device.
 */
function macroDraftFromView(view, row) {
  const g = keyGroups();
  const steps = (view.parsed ?? []).map((p) => ({
    mods: p.modifiers ?? 0,
    usage: p.usage,
    keyboard: p.keyboard !== false,
    delayMs: p.delayMs ?? 100,
  }));
  return {
    macro: true,
    name: view.name ?? '',
    // The repeat count lives in the button record (param_lo), not the macro
    // region, so it comes from the row rather than the view.
    repeat: ((row?.param ?? 0) & 0xff) || 1,
    steps: steps.length
      ? steps
      : [{ mods: 0, usage: g.keys[0]?.usage ?? 0x04, keyboard: true, delayMs: 100 }],
  };
}

/** Draft steps as the decoder returns them, for comparing against the device. */
function macroStepsEqual(a, b) {
  if (a.length !== b.length) return false;
  return a.every((step, i) => {
    const other = b[i];
    return (step.mods ?? 0) === (other.modifiers ?? 0)
      && step.usage === other.usage
      && (step.keyboard !== false) === (other.keyboard !== false)
      && (step.delayMs ?? 0) === (other.delayMs ?? 0);
  });
}

/** `Ctrl+C`, `播放/暂停` … from the numbers the backend expects back. */
function comboText(entry) {
  const g = keyGroups();
  const mods = g.modifiers.filter((m) => entry.mods & m.bit).map((m) => m.label);
  const list = entry.consumer ? g.consumer : g.keys;
  const hit = list.find((k) => k.usage === entry.usage);
  return [...mods, hit ? hit.label : `0x${entry.usage.toString(16)}`].join('+');
}

function comboPreview(entry) {
  if (!entry.combo) return '';
  const label = comboText(entry);
  return label || '尚未选择按键';
}

/**
 * The 修饰键 + 按键 / 多媒体 rows behind a class-5 binding.
 *
 * Kept inline rather than in a dialog: the whole point of this row is which
 * physical button it belongs to, and being able to see all six side by side is
 * what makes "left click is still bound somewhere" obvious.
 */
/**
 * Modifier checkboxes bound to `target.mods`, shared by the combination and
 * macro editors — they were two copies of the same six lines.
 */
function modCheckboxRow(target, onChange) {
  const row = document.createElement('div');
  row.className = 'combo-mods';
  for (const mod of keyGroups().modifiers) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = !!(target.mods & mod.bit);
    input.addEventListener('change', () => {
      target.mods = (target.mods & ~mod.bit) | (input.checked ? mod.bit : 0);
      onChange();
    });
    label.append(input, document.createTextNode(mod.label));
    row.append(label);
  }
  return row;
}

function buildComboEditor(row) {
  const g = keyGroups();
  const entry = state.keyDraft[row.index];
  const box = document.createElement('div');
  box.className = 'key-editor';

  const modRow = modCheckboxRow(entry, () => {
    preview.textContent = comboPreview(entry);
  });

  const keySelect = document.createElement('select');
  const keyGroup = document.createElement('optgroup');
  keyGroup.label = '键盘键';
  for (const key of g.keys) keyGroup.append(new Option(key.label, `k:${key.usage}`));
  const mediaGroup = document.createElement('optgroup');
  mediaGroup.label = '多媒体 / 常用程序';
  for (const key of g.consumer) mediaGroup.append(new Option(key.label, `c:${key.usage}`));
  keySelect.append(keyGroup, mediaGroup);
  keySelect.value = `${entry.consumer ? 'c' : 'k'}:${entry.usage}`;
  keySelect.addEventListener('change', () => {
    const [kind, raw] = keySelect.value.split(':');
    entry.usage = Number(raw);
    entry.consumer = kind === 'c';
    preview.textContent = comboPreview(entry);
  });

  const preview = document.createElement('b');
  preview.className = 'combo-preview';
  preview.textContent = comboPreview(entry);

  const hint = document.createElement('span');
  hint.className = 'note';
  hint.textContent = '本机实测有效：写入后按下这个按键即是该组合。改回普通动作不会留下副作用。';

  const keyRow = document.createElement('div');
  keyRow.className = 'combo-keys';
  keyRow.append(keySelect, preview);
  box.append(modRow, keyRow, hint);
  return box;
}

// ── macros ──────────────────────────────────────────────────────────────

/** Events a step turns into: modifiers are events of their own. */
function macroEvents(steps) {
  return steps.reduce((n, step) => n + (step.mods ? 4 : 2), 0);
}

function macroLimit() {
  return state.caps?.macro ?? { maxEvents: 70, minDelay: 3, maxDelay: 5000, nameChars: 15 };
}

/** Labels for the loop-after-the-last-step choices the firmware knows. */
const MACRO_REPEATS = [
  { value: 1, label: '执行 1 次' },
  { value: 2, label: '执行 2 次' },
  { value: 3, label: '执行 3 次' },
  { value: 5, label: '执行 5 次' },
  { value: 0xfe, label: '按住时循环' },
  { value: 0xff, label: '按任意键停止' },
];

/**
 * The step list behind a class-6 binding.
 *
 * One row per step: which modifiers, which key, how long to hold. Keeping a
 * step to a single key is deliberate — it makes the event count something the
 * user can see (every step is 2 or 4 events of the 70 the firmware stores)
 * instead of a number that fails at write time.
 */
function buildMacroEditor(row) {
  const g = keyGroups();
  const limit = macroLimit();
  const entry = state.keyDraft[row.index];
  const box = document.createElement('div');
  box.className = 'key-editor macro-editor';

  // Name + repeat, side by side.
  const head = document.createElement('div');
  head.className = 'macro-head';
  const name = document.createElement('input');
  name.type = 'text';
  name.placeholder = '宏名称';
  name.maxLength = limit.nameChars;
  name.value = entry.name ?? '';
  name.addEventListener('input', () => { entry.name = name.value; refreshStatus(); });
  const repeat = document.createElement('select');
  for (const option of MACRO_REPEATS) repeat.append(new Option(option.label, String(option.value)));
  repeat.value = String(entry.repeat ?? 1);
  if (repeat.selectedIndex < 0) {
    // A repeat count the menu does not list (the firmware accepts 1–253).
    repeat.append(new Option(`执行 ${entry.repeat} 次`, String(entry.repeat)));
    repeat.value = String(entry.repeat);
  }
  repeat.addEventListener('change', () => { entry.repeat = Number(repeat.value); refreshStatus(); });
  head.append(name, repeat);

  // What the device holds, and whether the draft has drifted from it. Without
  // this line the editor could show steps but never say whether they are the
  // ones that will be overwritten.
  const stored = storedMacro(row.index);
  const status = document.createElement('span');
  status.className = 'note macro-status';
  const refreshStatus = () => {
    if (!stored) {
      status.textContent = '设备里这个键没有绑定宏，这是新建';
      status.classList.remove('dirty');
      return;
    }
    const storedSteps = stored.parsed ?? [];
    const storedTotal = storedSteps.reduce((n, p) => n + (p.delayMs ?? 0), 0);
    const same = macroStepsEqual(entry.steps, storedSteps)
      && (entry.name ?? '') === (stored.name ?? '')
      && (((row.param ?? 0) & 0xff) || 1) === (entry.repeat ?? 1);
    status.textContent = `设备现有 ${storedSteps.length} 步 · 合计 ${storedTotal} ms · ${same ? '与草稿一致' : '已修改'}`;
    status.classList.toggle('dirty', !same);
  };

  const list = document.createElement('div');
  list.className = 'macro-steps';

  const counter = document.createElement('span');
  counter.className = 'note';
  const refreshCount = () => {
    const used = macroEvents(entry.steps);
    counter.textContent = `${entry.steps.length} 步 · ${used} / ${limit.maxEvents} 个事件`;
    counter.classList.toggle('over', used > limit.maxEvents);
    refreshStatus();
  };

  const stepRow = (step, at) => {
    const line = document.createElement('div');
    line.className = 'macro-step';

    const mods = modCheckboxRow(step, refreshCount);

    const key = document.createElement('select');
    const keys = document.createElement('optgroup');
    keys.label = '键盘键';
    for (const k of g.keys) keys.append(new Option(k.label, `k:${k.usage}`));
    const buttons = document.createElement('optgroup');
    buttons.label = '鼠标键';
    for (const [bit, text] of [[0x01, '左键'], [0x02, '右键'], [0x04, '中键'], [0x08, '后退'], [0x10, '前进']]) {
      buttons.append(new Option(text, `m:${bit}`));
    }
    key.append(keys, buttons);
    key.value = `${step.keyboard ? 'k' : 'm'}:${step.usage}`;
    key.addEventListener('change', () => {
      const [kind, raw] = key.value.split(':');
      step.keyboard = kind === 'k';
      step.usage = Number(raw);
      refreshCount();
    });

    const delay = document.createElement('input');
    delay.type = 'number';
    delay.min = String(limit.minDelay);
    delay.max = String(limit.maxDelay);
    delay.step = '10';
    delay.value = String(step.delayMs ?? 100);
    delay.title = '这一步按住多久（毫秒）';
    delay.addEventListener('input', () => {
      step.delayMs = Math.max(limit.minDelay, Number(delay.value) || limit.minDelay);
      refreshCount();
    });

    const unit = document.createElement('span');
    unit.className = 'note';
    unit.textContent = 'ms';

    const drop = document.createElement('button');
    drop.className = 'btn ghost tiny';
    drop.textContent = '×';
    drop.title = '删除这一步';
    drop.disabled = entry.steps.length <= 1;
    drop.addEventListener('click', () => {
      entry.steps.splice(at, 1);
      renderButtons();
    });

    line.append(mods, key, delay, unit, drop);
    return line;
  };

  entry.steps.forEach((step, at) => list.append(stepRow(step, at)));

  const actions = document.createElement('div');
  actions.className = 'macro-actions';
  const add = document.createElement('button');
  add.className = 'btn ghost tiny';
  add.textContent = '＋ 添加一步';
  add.disabled = macroEvents(entry.steps) + 2 > limit.maxEvents;
  add.addEventListener('click', () => {
    entry.steps.push({ mods: 0, usage: g.keys[0]?.usage ?? 0x04, keyboard: true, delayMs: 100 });
    renderButtons();
  });
  // Reads the slot back out of the device and replaces the draft with it —
  // the escape hatch when the snapshot is stale or the user wants to start over.
  const reload = document.createElement('button');
  reload.className = 'btn ghost tiny';
  reload.textContent = '从设备读取';
  reload.title = '丢弃当前草稿，读回设备里这个槽位的宏';
  reload.disabled = !state.online;
  reload.addEventListener('click', async () => {
    reload.disabled = true;
    try {
      const view = await invoke('read_macro', { slot: row.index });
      if (!view || !(view.parsed ?? []).length) {
        toast('err', '设备里这个槽位没有可读的宏');
        return;
      }
      state.keyDraft[row.index] = macroDraftFromView(view, row);
      renderButtons();
      toast('ok', `已读回宏「${view.name || '未命名'}」· ${view.parsed.length} 步`);
    } catch (e) {
      toast('err', `${e}`);
    } finally {
      reload.disabled = false;
    }
  });

  actions.append(add, reload, counter);
  refreshCount();

  const hint = document.createElement('span');
  hint.className = 'note';
  hint.textContent = '宏存在 0x0300 起的独立区域（每槽 384 字节），按键记录用类别 0x06 指向它。'
    + '本机实测有效：把两步 F24 的宏绑到前进键，按下后系统收到两次 F24、间隔与设定的 250 ms 一致 —— '
    + '也就是说延时字段也被采纳。改回普通动作不会留下副作用。';

  box.append(head, status, list, actions, hint);
  return box;
}

function refreshKeysButton() {
  refreshApplyButton();
}

function renderButtons() {
  const table = $('key-table');
  const note = $('keys-note');
  table.textContent = '';
  const rows = keyRows();
  if (!rows.length) {
    note.textContent = '未连接设备，按键表读取中…';
    return;
  }
  const g = keyGroups();
  const allLabels = [...g.actions, ...g.unverified];

  for (const row of rows) {
    const line = document.createElement('div');
    line.className = 'key-row';
    // An assignment this build cannot name is shown but left alone: writing
    // back a dropdown choice would silently replace a vendor macro.
    const custom = row.action.startsWith('自定义');
    if (custom) line.classList.add('key-custom');
    if (state.keyDraft[row.index] !== undefined) line.classList.add('key-dirty');

    const name = document.createElement('span');
    name.className = 'key-name';
    name.textContent = row.name;

    const select = document.createElement('select');
    // Whatever the mouse holds stays selectable, so the dropdown never claims
    // something different from what is stored, and re-saving it is a no-op. A
    // combination is read back out of its own slot, whose label lives beside
    // the buttons rather than in the button record.
    if (!allLabels.includes(row.action)) {
      const ref = (state.snapshot?.shortcuts ?? []).find((s) => s.slot === row.index);
      const text = ref?.label
        ? `组合键 · ${ref.label}（保持不变）`
        : `${row.action}（保持不变）`;
      select.append(new Option(text, row.action));
    }
    const plain = document.createElement('optgroup');
    plain.label = '常用';
    for (const label of g.actions) plain.append(new Option(label, label));
    const extra = document.createElement('optgroup');
    // The plain label was easy to scroll past inside a long dropdown; the
    // consequence has to be in the label itself.
    extra.label = '未在本机验证（可能无反应）';
    for (const label of g.unverified) extra.append(new Option(label, label));
    const special = document.createElement('optgroup');
    special.label = '键盘 / 多媒体 / 宏';
    special.append(new Option('组合键或多媒体键…', COMBO_CHOICE));
    special.append(new Option('宏（多步按键序列）…', MACRO_CHOICE));
    select.append(plain, extra, special);
    if (state.keyDraft[row.index]?.combo) {
      select.append(new Option(comboPreview(state.keyDraft[row.index]), COMBO_CHOICE));
    }
    if (state.keyDraft[row.index]?.macro) select.append(new Option(macroPreview(state.keyDraft[row.index]), MACRO_CHOICE));
    select.value = keyChoice(row);
    select.disabled = !state.online;
    select.addEventListener('change', () => {
      if (select.value === row.action) {
        delete state.keyDraft[row.index];
      } else if (select.value === COMBO_CHOICE) {
        state.keyDraft[row.index] = {
          combo: true, mods: 0, usage: g.keys[0]?.usage ?? 0x04, consumer: false,
        };
      } else if (select.value === MACRO_CHOICE) {
        // Re-open what the device holds instead of dropping the user into a
        // blank editor: the only way to fix one delay used to be rewriting the
        // whole macro from memory.
        const view = storedMacro(row.index);
        state.keyDraft[row.index] = view
          ? macroDraftFromView(view, row)
          : {
            macro: true,
            name: '',
            repeat: 1,
            steps: [{ mods: 0, usage: g.keys[0]?.usage ?? 0x04, keyboard: true, delayMs: 100 }],
          };
      } else {
        state.keyDraft[row.index] = select.value;
      }
      renderButtons();
      refreshKeysButton();
    });

    line.append(name, select);
    // A choice from the unverified group gets a tag beside the dropdown, not
    // just a small-print group header three scrolls away.
    const chosen = state.keyDraft[row.index];
    if (typeof chosen === 'string' && g.unverified.includes(chosen)) {
      const tag = document.createElement('span');
      tag.className = 'warn-tag';
      tag.textContent = '未验证 · 可能无反应';
      line.append(tag);
    }
    if (chosen?.combo) line.append(buildComboEditor(row));
    if (chosen?.macro) line.append(buildMacroEditor(row));
    table.append(line);
  }

  const custom = rows.filter((r) => r.action.startsWith('自定义')).length;
  const invalid = rows.filter((r) => !r.valid).length;
  note.textContent = custom || invalid
    ? `读到 ${rows.length} 个按键；${custom} 个绑定超出本应用可写的动作范围（按 class 解码后显示），${invalid} 个记录校验不符。`
    : `读到 ${rows.length} 个按键，全部记录校验吻合。`;
  refreshKeysButton();
}

/**
 * Apply pending key bindings.
 *
 * Rows gaining a 左键 go first, rows losing theirs last, so a batch that moves
 * left click onto another button never passes through a state where no button
 * can click. `set_button` re-reads the block and re-checks the guard on every
 * call, so this ordering is a convenience, not the only line of defence.
 */
async function applyKeyDraft() {
  const entries = Object.entries(state.keyDraft);
  if (!entries.length) return;
  const rows = keyRows();
  const isLeft = (value) => value === '左键';
  // Combos cannot steal the left click, so they sort last by construction.
  entries.sort((a, b) => Number(isLeft(b[1])) - Number(isLeft(a[1])));
  // Kept for the write history: the draft itself is cleared once the write lands.
  const patch = Object.fromEntries(entries);

  state.busy = true;
  $('btn-keys-apply').textContent = '正在写入…';
  try {
    for (const [index, value] of entries) {
      const who = rows[index]?.name ?? index;
      if (typeof value === 'object' && value.macro) {
        await invoke('set_button_macro', {
          index: Number(index),
          name: value.name ?? '',
          repeat: value.repeat ?? 1,
          steps: value.steps.map((s) => ({
            modifiers: s.mods, usage: s.usage, delayMs: s.delayMs, keyboard: s.keyboard,
          })),
        });
        logLine(`按键 ${who} → ${macroPreview(value)}`);
      } else if (typeof value === 'object' && value.combo) {
        await invoke('set_button_combo', {
          index: Number(index),
          modifiers: value.mods,
          usage: value.usage,
          consumer: value.consumer,
        });
        logLine(`按键 ${who} → ${comboText(value)}`);
      } else {
        await invoke('set_button', { index: Number(index), action: value });
        logLine(`按键 ${who} → ${value}`);
      }
    }
    recordWrite('keys', patch, true);
    state.keyDraft = {};
    await loadConfig();
  } catch (e) {
    recordWrite('keys', patch, false);
    banner(`${e}`, true);
    logLine(`按键写入失败：${e}`);
    await loadConfig();
  } finally {
    state.busy = false;
    refreshKeysButton();
  }
}

/**
 * Reset every button to the factory binding. One shot per row through the
 * same guarded path as a manual change, so the table never bypasses the
 * left-click check even on the way back to defaults.
 */
async function resetKeyDefaults() {
  const defaults = ['左键', '右键', '中键', '后退', '前进', 'DPI 循环'];
  const ok = await askConfirm({
    title: '恢复默认按键',
    text: '六个键会恢复为出厂绑定（左 / 右 / 中 / 后退 / 前进 / DPI 循环），并立刻写入设备。',
    confirmLabel: '恢复并写入',
  });
  if (!ok) return;
  state.keyDraft = {};
  const rows = keyRows();
  rows.forEach((row, i) => {
    if (row.action !== defaults[i]) state.keyDraft[i] = defaults[i];
  });
  if (Object.keys(state.keyDraft).length) await applyKeyDraft();
}

/** Reject an oversized pick before `arrayBuffer()` turns it into a memory spike. */
function assertFirmwareSize(file) {
  if (file.size > MAX_FIRMWARE_BYTES) {
    throw new Error(
      `固件文件 ${file.size.toLocaleString()} 字节，超过 ` +
        `${MAX_FIRMWARE_BYTES.toLocaleString()} 字节上限，已拒绝读取。`
    );
  }
}

/** Read a firmware file once, with the same cap the Rust side enforces. */
async function firmwareBytes(file) {
  assertFirmwareSize(file);
  return Array.from(new Uint8Array(await file.arrayBuffer()));
}

/**
 * Read a vendor firmware image and say whether it belongs on this device.
 *
 * The whole point of this page is the compatibility verdict. The flashing
 * protocol is driven by commands stored inside the image, so a mismatch is not
 * a polite error from the device — writing an image for another MCU or product
 * leaves you with an unresponsive mouse.
 */
async function inspectFirmware(file) {
  state.firmwareFile = file;
  state.flashing = false;
  const box = $('fw-result');
  box.classList.remove('hidden');
  box.innerHTML = '<p class="note">正在解析…</p>';
  try {
    assertFirmwareSize(file);
    // The whole file, not just the header: an upgrade container can chain a
    // second image behind `nextFileAddress`, which always sits past the 8 KiB
    // header — a header-only slice made that chain invisible. Images are tens
    // of KB, so 4 MiB is a generous ceiling that still refuses a wrong pick.
    const slice = await file.slice(0, 4 * 1024 * 1024).arrayBuffer();
    const img = await invoke('parse_firmware', {
      name: file.name,
      size: file.size,
      header: Array.from(new Uint8Array(slice)),
    });
    state.firmware = img;
    const esc = escapeHtml;
    const rows = [
      ['文件', esc(img.fileName)],
      ['大小', esc(`${img.fileSize.toLocaleString()} 字节（固件体 ${img.firmwareLength.toLocaleString()}）`)],
      ['固件版本', `<b>${esc(img.version)}</b>`],
      ['适用', esc(`${img.deviceTypeLabel}（类型 ${img.deviceType}）`)],
      ['主控芯片', `<b>${esc(img.icName || '—')}</b>`],
      ['CID / MID', esc(`${img.cid} / ${img.mid}`)],
      ['产品名', esc(img.productName || '—')],
      ['传感器', esc(img.sensorName || '—')],
      ['头部 CRC / 长度', esc(`0x${img.headCrc.toString(16)} / ${img.headerLength}`)],
      ['包含镜像', (() => {
        const list = img.images || [];
        const head = list.length > 1
          ? list
            .map((im) => `#${im.index} ${esc(im.deviceTypeLabel)} ${esc(im.icName || '?')} ${im.firmwareLength} 字节`)
            .join(' ｜ ')
          : '1 份';
        return img.imagesTruncated ? `${head}（已达解析上限 4 份，后面可能还有）` : head;
      })()],
      ['bootloader 输入端点', esc(img.bootInputEndpoint || '—')],
      ['bootloader 输出端点', esc(img.bootOutputEndpoint || '—')],
      ['进入升级命令', esc(img.resetToUpdateModeCmd || '—')],
      ['准备下载命令', esc(img.prepareDownloadCmd || '—')],
      ['数据下载命令', esc(img.dataDownloadCmd || '—')],
    ];
    box.innerHTML = `
      <div class="fw-verdict ${img.compatible ? 'ok' : 'no'}">${esc(img.compatibility)}</div>
      <ul class="kv">
        ${rows.map(([k, v]) => `<li><span>${esc(k)}</span><b>${v}</b></li>`).join('')}
      </ul>
      <p class="note">
        上面的三条命令与 bootloader 端点都来自这个文件本身。它们是厂商升级库实际使用的参数，
        列出来是为了让你核对这个包是不是真的对应本机 —— 解析不会向设备写入任何东西。
      </p>`;
    $('fw-actions').classList.toggle('hidden', !img.compatible);
    if (img.compatible) $('fw-status').textContent =
      '包已通过校验。刷写会让设备自动重启进 bootloader —— 有线模式、电量充足、全程不要断电。';
    logLine(`固件包 ${img.fileName}：${img.compatibility}`);
    toast(img.compatible ? 'ok' : 'err', img.compatible ? '固件包与本机匹配' : '固件包与本机不匹配');
  } catch (e) {
    box.innerHTML = `<div class="fw-verdict no">${escapeHtml(e)}</div>`;
    logLine(`固件包解析失败：${e}`);
    toast('err', String(e));
  }
}

// ── flashing ─────────────────────────────────────────────────────────────
// The vendor's 32-bit engine does the actual flash inside a helper process;
// these two commands are the UI's only way in. `firmware_probe` is
// read-only; `firmware_flash` streams progress through the `fw-event` channel.

async function probeFirmware() {
  if (!state.firmware || state.flashing) return;
  const file = state.firmwareFile;
  const btn = $('btn-fw-probe');
  const status = $('fw-status');
  btn.disabled = true;
  status.textContent = '正在解析固件包并询问厂商升级库…';
  try {
    const bytes = await firmwareBytes(file);
    const probe = await invoke('firmware_probe', { bytes });
    if (probe.bootCount === 1) {
      status.textContent = `bootloader 就绪：${probe.bootDevices[0]}。可以开始刷写。`;
      $('btn-fw-flash').disabled = false;
    } else if (probe.bootCount === 0) {
      status.textContent =
        '还没有设备进入 bootloader 模式。这是正常的 —— 点击「开始刷写」时，' +
        '设备会收到固件头里的重启命令后自行进入，无需手动操作。';
    } else {
      status.textContent =
        `发现了 ${probe.bootCount} 台匹配的 bootloader 设备，为避免刷错端，已阻止刷写。` +
        '请只保留一台设备后重试。';
    }
    for (const l of probe.logs) logLine(`升级库：${l}`);
  } catch (e) {
    status.textContent = `探测失败：${e}`;
    toast('err', String(e));
  } finally {
    btn.disabled = false;
  }
}

async function flashFirmware() {
  const file = state.firmwareFile;
  if (!file || state.flashing) return;
  const ok = await askConfirm({
    title: '刷写固件',
    text: '设备会自行重启进入 bootloader 并整包写入，中途断线会让它无法启动。',
    items: ['鼠标处于有线模式，数据线已插牢', '电量充足', '全程不要拔线、关机、休眠'],
    confirmLabel: '开始刷写',
    danger: true,
  });
  if (!ok) return;
  state.flashing = true;
  const btn = $('btn-fw-flash');
  const probe = $('btn-fw-probe');
  btn.disabled = true;
  probe.disabled = true;
  const status = $('fw-status');
  const bar = $('fw-bar');
  bar.style.width = '0%';
  // `listen` hands back a Promise that resolves to the unlisten function, so
  // it has to be awaited before it can be called. Calling the Promise itself
  // throws, and the throw lands in the `finally` below — which used to strand
  // `state.flashing` at true and leave both buttons disabled for good.
  let unlisten = null;
  const listenForEvents = () => tauriEvent.listen('fw-event', (e) => {
    const v = e.payload || {};
    if (v.ev === 'progress') {
      bar.style.width = `${v.pct}%`;
      status.textContent = `写入中… ${v.pct}%`;
    } else if (v.ev === 'state') {
      const names = { 1: '擦除备份区', 2: '擦除主区', 3: '拷贝到主区', 4: '校验备份区', 5: '校验主区', 32: '等待设备重启', 136: '升级成功' };
      status.textContent = `设备状态：${names[v.code] || `代码 ${v.code}`}`;
    } else if (v.ev === 'result' && v.ok) {
      bar.style.width = '100%';
      status.textContent = '刷写完成。设备会自行重启，几秒后重新读取版本核对。';
    } else if (v.ev === 'logs') {
      for (const l of v.lines || []) logLine(`升级库：${l}`);
    }
  });
  try {
    unlisten = await listenForEvents();
    const bytes = await firmwareBytes(file);
    const result = await invoke('firmware_flash', { bytes });
    if (result && result.ok) {
      toast('ok', '固件刷写完成');
      logLine('固件刷写完成');
    } else {
      bar.style.width = '0%';
      status.textContent = '刷写失败。通常可以直接重试；详细日志见上方记录。';
      toast('err', '固件刷写失败');
      logLine(`固件刷写失败：${JSON.stringify(result)}`);
    }
  } catch (e) {
    bar.style.width = '0%';
    status.textContent = `刷写失败：${e}`;
    toast('err', String(e));
    logLine(`固件刷写失败：${e}`);
  } finally {
    // Only a real function may be called here. Anything else would throw and
    // skip the three lines below it — the exact failure this block exists to
    // prevent — so the check comes first and the reset never depends on it.
    if (typeof unlisten === 'function') unlisten();
    state.flashing = false;
    btn.disabled = false;
    probe.disabled = false;
  }
}

function renderPerformance() {
  const draft = { ...state.snapshot, ...state.draft };
  if (!state.snapshot) return;
  $('in-debounce').value = String(draft.debounce ?? 8);
  $('out-debounce').textContent = `${draft.debounce ?? 8} ms`;
  paintDebounceHint(draft.debounce ?? 8);
  $('in-motion').checked = Boolean(draft.motionSync);
  $('in-ripple').checked = Boolean(draft.rippleControl);
  $('in-angle').checked = Boolean(draft.angleSnapping);
  // Values are the stored bytes, deliberately not the label order: 1 is the
  // middle setting, so sorting the options by value would read 低/中/高 as
  // 1/2/3 and write the wrong one.
  $('in-lod').value = String(draft.lod ?? 1);
  $('in-dpil-mode').value = String(draft.dpiLightMode ?? 0);
  $('in-dpil-bright').value = String(draft.dpiLightBrightness ?? 5);
  $('out-dpil-bright').textContent = String(draft.dpiLightBrightness ?? 5);
  $('in-dpil-speed').value = String(draft.dpiLightSpeed ?? 3);
  $('out-dpil-speed').textContent = String(draft.dpiLightSpeed ?? 3);
  renderRateOptions();
}

/**
 * Rebuild the report-rate picker from what this endpoint has actually proven.
 *
 * 4K receivers carry all six rates; the 1K and wired endpoints were only
 * measured at 125 and 1000 Hz, so those are all they are offered. Whatever
 * the device is running right now is selected even when it is outside the
 * list — a mouse set to a rate we cannot produce must still be readable.
 */
function renderRateOptions() {
  const rates = reportRates();
  const select = $('in-rate');
  const current = state.snapshot ? state.snapshot.rateHz : null;
  if (rates.length === 0) {
    select.innerHTML = '';
    select.disabled = true;
    $('btn-rate-apply').disabled = true;
    $('rate-note').textContent = '当前端点未开放回报率写入。';
    return;
  }
  const values = rates.slice();
  // The device may be running a rate the endpoint does not offer. Show it —
  // but as a read-only entry, since it cannot be written back.
  if (current && !values.includes(current)) {
    values.push(current);
    values.sort((a, b) => a - b);
    select.innerHTML = values
      .map(
        (hz) =>
          `<option value="${hz}">${hz} Hz${rates.includes(hz) ? '' : '（只读）'}</option>`
      )
      .join('');
  } else {
    select.innerHTML = values.map((hz) => `<option value="${hz}">${hz} Hz</option>`).join('');
  }
  select.value = String(current || values[0]);
  select.disabled = false;
  $('rate-note').textContent = `本端点开放：${rates.map((r) => `${r} Hz`).join(' / ')}。写入会让接收器短暂静默，约 0.3 秒后回读确认。`;
  updateRateButton();
}

/** Enable "应用" only for a rate that is writable and not already in effect. */
function updateRateButton() {
  const rates = reportRates();
  const value = Number($('in-rate').value);
  const current = state.snapshot ? state.snapshot.rateHz : null;
  const btn = $('btn-rate-apply');
  $('rate-current').textContent = current ? `当前 ${current} Hz` : '—';
  if (!state.online) {
    btn.title = '鼠标未在线';
  } else if (!rates.includes(value)) {
    btn.title = '这个档位在本端点上没有实测依据，不提供写入';
  } else {
    // Nothing to do when the device is already there: a write costs it a pause.
    btn.title = value === current ? '设备已是该回报率' : '';
  }
  refreshApplyButton();
}

// ── receiver LED ─────────────────────────────────────────────────────────
// Two conditions, both by fact rather than guess: the dongle must be the 4K
// one (the backend drops `dongleRgb` for every other product), and the mouse
// must not be on Bluetooth — that path has no receiver in the loop at all.

/**
 * The LED card is a receiver feature: visible only while a 4K receiver is the
 * link the mouse is on. `state.mouseOnBt` is set when a BLE scan sees the mouse
 * connected over Bluetooth and cleared when the mouse answers a status poll on
 * the receiver link.
 */
function updateRgbVisibility() {
  const hasLight = !!state.rgbOriginal && !state.mouseOnBt;
  $('card-rgb').classList.toggle('hidden', !hasLight);
}

/** The three colours are the three steps the chosen mode switches between. */
const RGB_STEPS = {
  1: ['颜色 1', '颜色 2', '颜色 3'],
  2: ['电量高', '电量中', '电量低'],
  3: ['颜色 1', '颜色 2', '颜色 3'],
};

function renderDongleRgb(info) {
  const rgb = info.dongleRgb;
  if (!rgb) {
    // 1K receivers and wired mice leave this empty — clear any older device's
    // colours so the predicate cannot resurrect a card from stale state.
    state.rgbOriginal = null;
    state.rgbSaved = null;
    updateRgbVisibility();
    return;
  }
  state.rgbOriginal = {
    mode: rgb.mode, color1: rgb.color1, color2: rgb.color2, color3: rgb.color3,
  };
  state.rgbSaved = { ...state.rgbOriginal };
  $('in-rgb-mode').value = String(rgb.mode);
  $('in-rgb-1').value = rgb.color1;
  $('in-rgb-2').value = rgb.color2;
  $('in-rgb-3').value = rgb.color3;
  updateRgbLabels();
  $('rgb-note').textContent = `当前：${rgb.modeLabel}。改完点应用，写入后会读回核对。`;
  updateRgbButton();
  updateRgbVisibility();
}

function updateRgbLabels() {
  const names = RGB_STEPS[Number($('in-rgb-mode').value)] || RGB_STEPS[1];
  $('lbl-rgb-1').textContent = names[0];
  $('lbl-rgb-2').textContent = names[1];
  $('lbl-rgb-3').textContent = names[2];
}

/** Only offer a write when something actually differs from what is stored. */
function updateRgbButton() {
  const same = !rgbDirty();
  $('btn-rgb-apply').title = same ? '与设备当前灯效一致' : '';
  $('btn-rgb-revert').title = same ? '' : '恢复成接收器当前的三档灯色';
  refreshApplyButton();
}

function currentRgbPick() {
  return {
    mode: Number($('in-rgb-mode').value),
    color1: $('in-rgb-1').value,
    color2: $('in-rgb-2').value,
    color3: $('in-rgb-3').value,
  };
}

/** Put the values the receiver reports back into the controls. */
function showRgb(rgb) {
  state.rgbOriginal = {
    mode: rgb.mode, color1: rgb.color1, color2: rgb.color2, color3: rgb.color3,
  };
  $('in-rgb-mode').value = String(rgb.mode);
  $('in-rgb-1').value = rgb.color1;
  $('in-rgb-2').value = rgb.color2;
  $('in-rgb-3').value = rgb.color3;
  updateRgbLabels();
  updateRgbButton();
}

async function applyDongleRgb() {
  const btn = $('btn-rgb-apply');
  const pick = currentRgbPick();
  state.busy = true;
  refreshApplyButton();
  btn.disabled = true;
  btn.textContent = '写入中…';
  try {
    const got = await invoke('set_dongle_rgb', pick);
    showRgb(got);
    $('rgb-note').textContent = `已写入并读回：${got.modeLabel}。`;
    recordWrite('rgb', pick, true);
    toast('ok', '接收器灯效已写入');
    logLine(`接收器灯效写入：模式 ${pick.mode} ${pick.color1} ${pick.color2} ${pick.color3} → 回读 ${got.modeLabel}`);
  } catch (e) {
    $('rgb-note').textContent = `写入失败：${e}`;
    recordWrite('rgb', pick, false);
    toast('err', `${e}`);
    logLine(`接收器灯效写入失败：${e}`);
  } finally {
    state.busy = false;
    btn.textContent = '应用';
    // updateRgbButton already repaints every bar; calling refresh again here
    // just doubled the work on each write.
    updateRgbButton();
  }
}

async function revertDongleRgb() {
  const saved = state.rgbSaved;
  if (!saved) return;
  const btn = $('btn-rgb-apply');
  state.busy = true;
  refreshApplyButton();
  btn.disabled = true;
  btn.textContent = '还原中…';
  try {
    const got = await invoke('set_dongle_rgb', saved);
    showRgb(got);
    $('rgb-note').textContent = `已还原为进入时的灯效：${got.modeLabel}。`;
    logLine(`接收器灯效还原：${got.modeLabel} ${got.color1} ${got.color2} ${got.color3}`);
  } catch (e) {
    $('rgb-note').textContent = `还原失败：${e}`;
    toast('err', `${e}`);
  } finally {
    state.busy = false;
    btn.textContent = '应用';
    // updateRgbButton already repaints every bar; calling refresh again here
    // just doubled the work on each write.
    updateRgbButton();
  }
}

// ── advanced settings ────────────────────────────────────────────────────
//
// Long range mode, onboard profiles and the factory reset. The first two are
// written only after the user changes something, and always read back — none
// of them has an undo, and the third has no undo at all.

/**
 * Show the long range toggle only when the device actually answers 0x17.
 *
 * Silence is how the driver decides a device has no such feature, and the
 * official app keeps it off the wired link entirely, so an unanswered probe
 * means "hide it" rather than "show it switched off".
 */
function renderLongRange(info) {
  const card = $('card-longrange');
  card.classList.toggle('hidden', info.longRange === null || info.longRange === undefined);
  if (card.classList.contains('hidden')) return;
  state.longRangeOriginal = !!info.longRange;
  $('in-longrange').checked = info.longRange;
  $('longrange-note').textContent = info.longRange
    ? '当前：已开启（延迟更高，距离更远）。'
    : '当前：关闭（默认，延迟最低）。';
  updateLongRangeButton();
}

function updateLongRangeButton() {
  $('in-longrange').disabled = !state.online || state.busy;
}

/** Show the profile picker only when the device answers 0x0e with an index. */
function renderProfiles(info) {
  const card = $('card-profiles');
  const single = info.profileCount === 0;
  card.classList.toggle('hidden', single);
  if (single) return;
  const select = $('in-profile');
  if (select.options.length !== info.profileCount) {
    select.innerHTML = '';
    for (let i = 0; i < info.profileCount; i++) {
      const opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = `配置档 ${i + 1}`;
      select.appendChild(opt);
    }
  }
  select.disabled = !state.online;
  state.profileOriginal = info.currentConfig;
  select.value = String(info.currentConfig);
  $('profile-note').textContent = `当前：配置档 ${info.currentConfig + 1}。切换后整套设置一起变。`;
}

/**
 * The toggle applies on change instead of through a separate button: it is a
 * single boolean, so an Apply step would only be a second click for the same
 * effect. It still reads back, and puts the checkbox back where it was when the
 * device refuses.
 */
async function setLongRange() {
  const on = $('in-longrange').checked;
  if (state.busy || on === !!state.longRangeOriginal) return;
  state.busy = true;
  refreshApplyButton();
  const box = $('in-longrange');
  box.disabled = true;
  try {
    const got = await invoke('set_long_range', { on });
    state.longRangeOriginal = got;
    if (got !== on) $('in-longrange').checked = got;
    $('longrange-note').textContent = got
      ? '已开启（延迟更高，距离更远）。'
      : '已关闭（默认，延迟最低）。';
    toast('ok', `长距离模式已${got ? '开启' : '关闭'}`);
    logLine(`长距离模式 → ${got ? '开启' : '关闭'}（设备回读确认）`);
  } catch (e) {
    $('in-longrange').checked = !!state.longRangeOriginal;
    $('longrange-note').textContent = `写入失败：${e}`;
    toast('err', `${e}`);
    logLine(`长距离模式写入失败：${e}`);
  } finally {
    state.busy = false;
    box.disabled = !state.online;
    updateLongRangeButton();
    refreshApplyButton();
  }
}

async function switchProfile() {
  const index = Number($('in-profile').value);
  if (state.busy || index === state.profileOriginal) return;
  state.busy = true;
  refreshApplyButton();
  const select = $('in-profile');
  select.disabled = true;
  try {
    const got = await invoke('set_current_config', { index });
    state.profileOriginal = got;
    select.value = String(got);
    $('profile-note').textContent = `当前：配置档 ${got + 1}。`;
    toast('ok', `已切换到配置档 ${got + 1}`);
    logLine(`配置档切换 → ${got + 1}（设备回读确认）`);
    // DPI stages, colours and every other setting live inside the profile, so
    // everything the other pages are showing is stale now. `loadConfig`
    // re-renders from what the device reports afterwards.
    await loadConfig();
  } catch (e) {
    select.value = String(state.profileOriginal);
    $('profile-note').textContent = `切换失败：${e}`;
    toast('err', `${e}`);
    logLine(`配置档切换失败：${e}`);
  } finally {
    state.busy = false;
    select.disabled = !state.online;
    refreshApplyButton();
  }
}

/**
 * Factory reset behind two confirmations.
 *
 * Everything user-set lives in the device's flash and the protocol has no undo,
 * so a stray click here costs every setting on the mouse. The belt-and-braces
 * is deliberate: one dialog can be clicked through without reading it.
 */
async function factoryReset() {
  if (!state.online) {
    toast('err', '设备离线，无法执行');
    return;
  }
  if (state.busy) return;
  // Two gates in one dialog: it can be read and clicked through, but the typed
  // word cannot — and this is the only irreversible command in the app.
  const ok = await askConfirm({
    title: '恢复出厂设置',
    text: '以下配置会被全部清空，协议里没有撤销命令，也没有备份副本：',
    items: [
      'DPI 档位与当前档',
      'RGB 灯效颜色',
      '按键防抖与运动同步',
      '休眠字段（0x00AD，界面不提供修改）',
      '长距离模式与板载配置档',
      '接收器指示灯',
    ],
    expect: '恢复出厂',
    confirmLabel: '确认清空',
    danger: true,
  });
  if (!ok) {
    toast('err', '已取消，设备未改动');
    return;
  }
  state.busy = true;
  refreshApplyButton();
  $('btn-factory-reset').disabled = true;
  try {
    await invoke('factory_reset');
    $('reset-note').textContent = '已清除，设备正在以出厂设置重启。';
    toast('ok', '已恢复出厂设置');
    logLine('恢复出厂：命令已被设备确认接收，闪存已清零');
    // Every page below shows flash contents, so all of it is stale now.
    await loadDevice();
    await loadConfig();
    renderAll();
  } catch (e) {
    $('reset-note').textContent = `执行失败：${e}`;
    toast('err', `${e}`);
    logLine(`恢复出厂失败：${e}`);
  } finally {
    state.busy = false;
    $('btn-factory-reset').disabled = !state.online;
    refreshApplyButton();
  }
}

/**
 * Write the report rate on its own.
 *
 * It deliberately does not go through `apply`: the rate is a two-byte value
 * the device applies immediately, while the rest of the configuration needs
 * four-byte records plus a commit frame. One entry point, one read-back.
 */
async function applyReportRate() {
  const hz = Number($('in-rate').value);
  if (!hz) return;
  state.busy = true;
  refreshApplyButton();
  $('btn-rate-apply').disabled = true;
  $('btn-rate-apply').textContent = '写入中…';
  try {
    const result = await invoke('set_report_rate', { hz });
    const got = result.rateHz;
    recordWrite('rate', { rateHz: hz }, true);
    toast('ok', got ? `回报率已写入并确认为 ${got} Hz` : `已写入（设备回读 0x${result.byte.toString(16)}）`);
    logLine(`回报率写入 ${hz} Hz：设备回读 0x${result.byte.toString(16)}`);
    await loadConfig();
  } catch (e) {
    recordWrite('rate', { rateHz: hz }, false);
    toast('err', `${e}`);
    logLine(`回报率写入失败：${e}`);
    await loadConfig();
  } finally {
    state.busy = false;
    $('btn-rate-apply').textContent = '应用';
    renderAll();
    refreshApplyButton();
  }
}

/**
 * 8 ms is the factory value and the only one measured on this hardware; the
 * slider's 0–32 range is the vendor driver's, not a verified contract. The
 * flag makes that visible at the moment the user drags away from 8.
 */
function paintDebounceHint(value) {
  const flag = $('debounce-untested');
  if (!flag) return;
  flag.classList.toggle('hidden', Number(value) === 8);
}

function renderSensorMode() {
  if (!state.snapshot) return;
  const draft = { ...state.snapshot, ...state.draft };
  const select = $('in-mode');
  const value = draft.sensorMode ?? 0;
  // A value the capability table does not list (the device has been seen
  // reporting 2) is shown but never offered as a choice: picking it would be
  // guessing at firmware behaviour, and the backend refuses it anyway.
  const known = [...select.options].some((o) => !o.disabled && o.value === String(value));
  if (!known) {
    if (!select.querySelector('option.unknown')) {
      const opt = new Option(`${value} · 未定义（不提供写入）`, String(value));
      opt.className = 'unknown';
      opt.disabled = true;
      select.append(opt);
    }
  }
  select.value = String(value);
  select.disabled = !state.online;
  const flag = $('mode-untested');
  if (flag) {
    flag.classList.toggle('hidden', known);
    flag.textContent = known ? '' : `设备当前值 ${value}，含义未知`;
  }
}

// ── actions ─────────────────────────────────────────────────────────────

async function applyChanges(scopeKey) {
  // Without a scope this writes everything pending. Every current caller passes
  // a card key; the fallback stays because the command itself is per-patch and
  // a future "apply all" needs no new backend call.
  const scope = scopeKey ? scopeOf(scopeKey) : null;
  const patch = scope ? pendingIn(scope.keys) : pending();
  if (Object.keys(patch).length === 0) return;
  const btn = scope ? $(scope.apply) : null;
  const label = btn ? btn.textContent : '';
  state.busy = true;
  refreshApplyButton();
  if (btn) btn.textContent = '正在写入…';
  banner('正在写入设备。写入期间接收器会短暂进入待机，最多需要十几秒读回验证，请不要关闭窗口。');
  try {
    const result = await invoke('apply', { patch });
    adoptSnapshot(result.snapshot);
    // Only the keys that were actually written leave the draft. Clearing the
    // whole thing was right when one button wrote every card; now it would
    // silently discard edits the user made on another card.
    for (const key of Object.keys(patch)) delete state.draft[key];
    renderAll();
    banner('');
    const at = recordWrite(scope ? scope.key : 'mixed', patch, true);
    toast('ok', `已写入并验证通过（${result.frames} 帧数据 + 1 帧提交）· ${at}`);
    logLine(`应用成功：${result.frames} 帧`);
  } catch (e) {
    recordWrite(scope ? scope.key : 'mixed', patch, false);
    banner(`${e}`, true);
    toast('err', `${e}`);
    logLine(`应用失败：${e}`);
    // The device may have changed partially; re-read so the panel tells the truth.
    await loadConfig();
  } finally {
    state.busy = false;
    if (btn) btn.textContent = label;
    refreshApplyButton();
  }
}

async function restoreStages() {
  const factory = [800, 1600, 2400, 3200, 6400, 13000, 26000];
  const ok = await askConfirm({
    title: '恢复出厂 DPI 档位',
    text: `七档会写成：${factory.join(' / ')}，并立刻写入设备。`,
    confirmLabel: '恢复并写入',
  });
  if (!ok) return;
  state.busy = true;
  refreshApplyButton();
  try {
    const result = await invoke('apply', {
      patch: { dpiStages: factory, stageCount: factory.length, activeStage: 1 },
    });
    adoptSnapshot(result.snapshot);
    state.draft = {};
    renderAll();
    toast('ok', 'DPI 档位已恢复出厂值');
    logLine('恢复出厂 DPI 档位成功');
  } catch (e) {
    toast('err', `${e}`);
    logLine(`恢复失败：${e}`);
    await loadConfig();
  } finally {
    state.busy = false;
    refreshApplyButton();
  }
}

async function dumpBlock() {
  try {
    const dump = await invoke('export_block');
    state.lastRaw = dump.hex;
    $('raw-block').textContent = dump.hex.replace(/(.{32})/g, '$1\n');
    logLine('已读取 192 字节配置块');
  } catch (e) {
    toast('err', `${e}`);
  }
}

async function exportConfig() {
  await dumpBlock();
  if (!state.lastRaw) return;
  const blob = new Blob([JSON.stringify({ device: 'P1 Ultra 4K', block: state.lastRaw }, null, 2)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `p1studio-config-${Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(url);
  toast('ok', '配置已导出（JSON，含 192 字节原始块）');
}

async function importConfig() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/json,.json,.txt';
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      let hex = text.trim();
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed.block === 'string') hex = parsed.block;
      } catch {
        /* plain hex file */
      }
      if (!(await askImportConfirm(hex))) return;
      const result = await invoke('import_block', { hex });
      adoptSnapshot(result.snapshot);
      state.draft = {};
      renderAll();
      toast('ok', `配置已写入（${result.frames} 帧并验证通过）`);
      logLine('导入配置成功');
    } catch (e) {
      toast('err', `${e}`);
      logLine(`导入失败：${e}`);
    }
  });
  input.click();
}

// ── wiring ──────────────────────────────────────────────────────────────

function switchPage(page) {
  for (const btn of document.querySelectorAll('.nav-item')) {
    const active = btn.dataset.page === page;
    btn.classList.toggle('active', active);
    // Screen readers get the same "you are here" the colour gives everyone else.
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
  for (const section of document.querySelectorAll('.page')) {
    section.classList.toggle('active', section.id === `page-${page}`);
  }
  const [title, sub] = PAGE_META[page];
  $('page-title').textContent = title;
  $('page-sub').textContent = sub;
}

async function boot() {
  // First, so the visible theme is correct before any device probing starts.
  await initTheme();
  if (!tauri) {
    banner('未检测到本地桥接：请在 Metaphyuni玄熊猫P1管理器 应用内打开本页面。', true);
    return;
  }
  for (const btn of document.querySelectorAll('.nav-item')) {
    btn.addEventListener('click', () => switchPage(btn.dataset.page));
  }
  // Every writing card owns its own apply bar; the top bar only counts.
  for (const scope of CARD_SCOPES) {
    $(scope.apply).addEventListener('click', () => void applyChanges(scope.key));
    $(scope.revert).addEventListener('click', () => revertScope(scope.key));
  }
  $('btn-pending').addEventListener('click', jumpToPending);
  // Any card bar's count opens its own before/after list.
  for (const key of ['dpi', 'sensor', 'dpil', 'rate', 'rgb', 'keys']) {
    const btn = $(`pending-${key}`);
    if (btn) btn.addEventListener('click', () => toggleDiff(key));
  }
  $('btn-empty-connection').addEventListener('click', () => switchPage('connection'));
  $('btn-empty-redetect').addEventListener('click', redetect);
  $('btn-check-update').addEventListener('click', async () => {
    try {
      await invoke('open_releases_page');
    } catch (e) {
      toast('err', `${e}`);
    }
  });
  invoke('app_version')
    .then((v) => {
      $('app-version').textContent = v;
    })
    .catch(() => {
      $('app-version').textContent = '—';
    });
  $('btn-rate-revert').addEventListener('click', () => {
    if (!state.snapshot) return;
    $('in-rate').value = String(state.snapshot.rateHz ?? '');
    updateRateButton();
  });
  $('btn-keys-revert').addEventListener('click', () => {
    state.keyDraft = {};
    renderButtons();
    refreshApplyButton();
    toast('ok', '已撤销未应用的按键改动');
  });
  $('btn-refresh').addEventListener('click', async () => {
    await loadDevice();
    await loadConfig();
    toast('ok', '已重新读取');
  });
  $('btn-pair').addEventListener('click', () => startPairing());
  // Receiver archive (beta): the rows are rebuilt on every repaint, so the
  // buttons are handled by delegation on the list itself.
  const receiverList = $('receiver-list');
  receiverList.addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-key]');
    if (!btn || btn.disabled) return;
    const key = btn.dataset.key;
    const profile = (state.receiverStore?.receivers ?? []).find((r) => r.key === key);
    if (btn.dataset.act === 'switch') {
      if (profile) await startPairing(profile);
    } else if (btn.dataset.act === 'forget') {
      const ok = await askConfirm({
        title: '忘记这个接收器',
        text: `「${receiverLabel(profile ?? { model: key, label: '' })}」会从档案里移除。下次插上它时会重新记入。`,
        confirmLabel: '忘记',
        danger: true,
      });
      if (!ok) return;
      try {
        state.receiverStore =
          (await invoke('receiver_forget', { key })) ?? state.receiverStore;
        toast('ok', '已从档案移除');
      } catch (e) {
        toast('err', `移除失败：${e}`);
      }
      renderReceivers();
    }
  });
  receiverList.addEventListener('change', async (event) => {
    const input = event.target.closest('input.receiver-label');
    if (!input) return;
    try {
      state.receiverStore =
        (await invoke('receiver_rename', { key: input.dataset.key, label: input.value })) ??
        state.receiverStore;
    } catch (e) {
      toast('err', `保存备注失败：${e}`);
    }
    renderReceivers();
  });
  $('btn-bt-settings').addEventListener('click', async () => {
    try {
      await invoke('open_bluetooth_settings');
    } catch (e) {
      toast('err', `${e}`);
    }
  });
  $('btn-restore-stages').addEventListener('click', restoreStages);
  // Overview is where people land; these are the two things they came to do.
  $('btn-goto-dpi').addEventListener('click', () => revealCard($('card-dpi')));
  $('btn-goto-buttons').addEventListener('click', () => revealCard($('card-keys')));
  for (const row of document.querySelectorAll('.kv-row')) {
    row.addEventListener('click', () => revealCard($(row.dataset.jump)));
  }
  $('btn-export').addEventListener('click', exportConfig);
  $('btn-import').addEventListener('click', importConfig);
  $('btn-rate-apply').addEventListener('click', applyReportRate);
  $('btn-rgb-apply').addEventListener('click', applyDongleRgb);
  $('btn-rgb-revert').addEventListener('click', revertDongleRgb);
  $('in-longrange').addEventListener('change', setLongRange);
  $('in-profile').addEventListener('change', switchProfile);
  $('btn-factory-reset').addEventListener('click', factoryReset);
  $('in-rgb-mode').addEventListener('change', () => {
    updateRgbLabels();
    updateRgbButton();
  });
  for (const id of ['in-rgb-1', 'in-rgb-2', 'in-rgb-3']) {
    $(id).addEventListener('input', updateRgbButton);
  }
  $('in-rate').addEventListener('change', updateRateButton);
  $('btn-fw-pick').addEventListener('click', () => $('fw-file').click());
  $('btn-fw-probe').addEventListener('click', probeFirmware);
  $('btn-fw-flash').addEventListener('click', flashFirmware);
  $('fw-file').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) inspectFirmware(file);
    // Allow re-picking the same file after an error.
    e.target.value = '';
  });

  $('btn-dump').addEventListener('click', dumpBlock);
  $('btn-copy').addEventListener('click', async () => {
    if (!state.lastRaw) await dumpBlock();
    if (!state.lastRaw) return;
    await navigator.clipboard.writeText(state.lastRaw);
    toast('ok', '已复制 192 字节十六进制');
  });

  $('in-debounce').addEventListener('input', () => {
    $('out-debounce').textContent = `${$('in-debounce').value} ms`;
    paintDebounceHint(Number($('in-debounce').value));
  });
  $('in-debounce').addEventListener('change', () => {
    edit('debounce', Number($('in-debounce').value));
    renderOverview();
  });
  $('in-motion').addEventListener('change', () => {
    edit('motionSync', $('in-motion').checked);
    renderOverview();
  });
  $('in-ripple').addEventListener('change', () => {
    edit('rippleControl', $('in-ripple').checked);
    renderOverview();
  });
  $('in-angle').addEventListener('change', () => {
    edit('angleSnapping', $('in-angle').checked);
    renderOverview();
  });
  $('in-lod').addEventListener('change', () => {
    edit('lod', Number($('in-lod').value));
  });
  $('in-dpil-mode').addEventListener('change', () => {
    edit('dpiLightMode', Number($('in-dpil-mode').value));
  });
  $('in-dpil-bright').addEventListener('input', () => {
    $('out-dpil-bright').textContent = $('in-dpil-bright').value;
  });
  $('in-dpil-bright').addEventListener('change', () => {
    edit('dpiLightBrightness', Number($('in-dpil-bright').value));
  });
  $('in-dpil-speed').addEventListener('input', () => {
    $('out-dpil-speed').textContent = $('in-dpil-speed').value;
  });
  $('in-dpil-speed').addEventListener('change', () => {
    edit('dpiLightSpeed', Number($('in-dpil-speed').value));
  });

  $('btn-keys-apply').addEventListener('click', () => void applyKeyDraft());
  $('btn-keys-default').addEventListener('click', () => void resetKeyDefaults());
  $('in-mode').addEventListener('change', () => {
    edit('sensorMode', Number($('in-mode').value));
  });

  try {
    state.caps = await invoke('capabilities');
  } catch {
    state.caps = null;
  }

  const modes = state.caps?.sensorModes ?? [
    { value: 0, label: '基本' }, { value: 1, label: '竞技固件' },
  ];
  $('in-mode').innerHTML = modes
    .map((m) => `<option value="${m.value}">${m.value} · ${m.label}</option>`)
    .join('');

  // The window must be usable even when there is nothing to talk to. So boot
  // does the cheap probes first and only pays for the 192-byte configuration
  // read once the mouse has actually answered — otherwise the opening sequence
  // sits in a multi-second wake loop and looks like a failed launch.
  await loadDeviceImages();
  banner('正在检测设备…');
  await loadReceivers();
  await loadDevice();
  await loadConnection();
  try {
    const s = await invoke('status', { full: true });
    if (s.online) {
      state.online = true;
      state.missed = 0;
      renderStatus(s);
      await loadConfig();
    } else {
      await markOffline(WAKE_HINT);
    }
  } catch (e) {
    await markOffline(`${e}`);
  }

  schedulePoll();
  setInterval(() => {
    if (!state.busy) refreshApplyButton();
  }, 500);
}

// Keyboard shortcuts: Ctrl+Enter applies the first card that has pending work,
// F5 / Ctrl+R re-reads. "Apply" now belongs to a card, so the shortcut follows
// the top-bar counter to the same target instead of writing everything blindly.
window.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    const card = firstPendingCard();
    if (!card) return;
    const scope = CARD_SCOPES.find((s) => $(s.card) === card);
    if (scope) {
      void applyChanges(scope.key);
    } else if (card === $('card-rgb')) {
      void applyDongleRgb();
    } else if (card === $('card-keys')) {
      void applyKeyDraft();
    } else {
      void applyReportRate();
    }
    return;
  }
  if (event.key === 'F5' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r')) {
    event.preventDefault();
    $('btn-refresh').click();
  }
});

window.addEventListener('DOMContentLoaded', boot);
