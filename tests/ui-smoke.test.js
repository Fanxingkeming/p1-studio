/**
 * Layout/state smoke test for the real UI.
 *
 * The window is a WebView — no browser test runner here — so jsdom loads the
 * actual index.html and app.js with the Tauri bridge stubbed, then asserts the
 * things that broke silently before: every inline apply bar exists, its count
 * tracks only its own card, a scoped write sends only its own keys, and
 * reverting puts the card back to "no pending changes".
 *
 * Skips (exit 0) when jsdom is not installed, so `scripts/test.sh` stays usable
 * on a clean checkout.
 */
const fs = require('fs');
const path = require('path');

const uiDir = path.join(__dirname, '..', 'ui');

let JSDOM;
try {
  ({ JSDOM } = require('jsdom'));
} catch {
  console.log('ui-smoke: jsdom not installed — skipped');
  process.exit(0);
}

const deviceInfo = {
  brand: '玄熊猫',
  name: 'P1 Ultra 4K',
  mode: '2.4G · 4K 接收器',
  productId: 0xf5ac,
  maxRateHz: 4000,
  reportRates: [125, 250, 500, 1000, 2000, 4000],
  firmwareMouse: 'v1.21',
  firmwareDongle: 'v1.26',
  receiver: true,
  cid: 29,
  mid: 29,
  mcuMouse: 'NRF52840',
  mcuDongle: 'CH32V305',
};

const snapshot = {
  dpiStages: [400, 800, 1200, 1600, 3200, 6400, 2600, 800],
  stageCount: 7,
  activeStage: 2,
  reportRate: 32,
  rateHz: 4000,
  debounce: 8,
  motionSync: true,
  rippleControl: false,
  angleSnapping: false,
  lod: 1,
  sensorMode: 0,
  xyIndependent: false,
  dpiLight: { mode: 1, brightness: 5, speed: 3 },
  shortcuts: [],
  buttons: [
    { index: 0, name: '左键', action: '左键', cls: 1, param: 0x0100, valid: true },
    { index: 1, name: '右键', action: '右键', cls: 1, param: 0x0200, valid: true },
    { index: 2, name: '中键', action: '中键', cls: 1, param: 0x0400, valid: true },
    { index: 3, name: '后退键', action: '后退', cls: 1, param: 0x0800, valid: true },
    { index: 4, name: '前进键', action: '前进', cls: 1, param: 0x1000, valid: true },
    // A button already carrying a macro, as `attach_macros` labels it.
    // param_hi = slot 5, param_lo = 0xfe (按住期间循环).
    { index: 5, name: 'DPI 键', action: '宏 · 测试 （2 步）', cls: 6, param: (5 << 8) | 0xfe, valid: true },
  ],
  macros: [
    {
      slot: 5,
      name: '测试',
      steps: ['Ctrl+C  120 ms', '左键  250 ms'],
      parsed: [
        { modifiers: 1, usage: 0x06, delayMs: 120, keyboard: true },
        { modifiers: 0, usage: 1, delayMs: 250, keyboard: false },
      ],
      events: 6,
      checksumOk: true,
    },
  ],
};

const html = fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8')
  .replace(/<script src="app\.js"><\/script>/, '');

const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'http://localhost/' });
const { window } = dom;
const { document } = window;

// jsdom has none of these; the app uses all three during boot.
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.confirm = () => true;
window.HTMLElement.prototype.scrollIntoView = function () {};

let lastApplyPatch = null;
// The tests can move this to make the device report a byte the app cannot name.
let stubSensorMode = 0;
// And these to fake "4K receiver with a light" / "mouse on Bluetooth".
let stubDongleRgb = null;
let stubBleDevices = [];
// Receiver archive stub: two remembered dongles. The mouse was last paired to
// the 1K one (P1 Pro Max) while the 4K one — the stub deviceInfo above — is
// what is plugged in, which is exactly the "swap and one-click switch" state.
let stubReceiverStore = {
  receivers: [
    {
      key: 'f5ac:1d:1d', pid: 0xf5ac, cid: 29, mid: 29,
      brand: '玄熊猫', model: 'P1 Ultra 4K', mode: '2.4G · 4K 接收器',
      label: '书桌 4K', fwDongle: 'v1.26',
      firstSeen: 1770000000, lastSeen: 1770000100, lastPaired: null,
    },
    {
      key: 'f5a9:1d:1d', pid: 0xf5a9, cid: 29, mid: 29,
      brand: '玄熊猫', model: 'P1 Pro Max', mode: '2.4G',
      label: '', fwDongle: 'v1.24',
      firstSeen: 1760000000, lastSeen: 1769999000, lastPaired: 1769999000,
    },
  ],
  boundKey: 'f5a9:1d:1d',
};
window.__TAURI__ = {
  core: {
    invoke: async (cmd, args) => {
      if (cmd === 'device_info') return { ...deviceInfo, dongleRgb: stubDongleRgb };
      if (cmd === 'receivers') return JSON.parse(JSON.stringify(stubReceiverStore));
      if (cmd === 'receiver_remember') {
        const key = `${args.pid.toString(16)}:${args.cid.toString(16).padStart(2, '0')}:${args.mid
          .toString(16).padStart(2, '0')}`;
        const found = stubReceiverStore.receivers.find((r) => r.key === key);
        if (found) {
          found.lastSeen = 1770000200;
          if (args.fwDongle) found.fwDongle = args.fwDongle;
        } else {
          stubReceiverStore.receivers.push({
            key, pid: args.pid, cid: args.cid, mid: args.mid,
            brand: args.brand, model: args.model, mode: args.mode,
            label: '', fwDongle: args.fwDongle ?? null,
            firstSeen: 1770000200, lastSeen: 1770000200, lastPaired: null,
          });
        }
        return JSON.parse(JSON.stringify(stubReceiverStore));
      }
      if (cmd === 'receiver_bound') {
        stubReceiverStore.boundKey = args.key;
        const found = stubReceiverStore.receivers.find((r) => r.key === args.key);
        if (found) found.lastPaired = 1770000300;
        return JSON.parse(JSON.stringify(stubReceiverStore));
      }
      if (cmd === 'receiver_rename') {
        const found = stubReceiverStore.receivers.find((r) => r.key === args.key);
        if (found) found.label = String(args.label).trim();
        return JSON.parse(JSON.stringify(stubReceiverStore));
      }
      if (cmd === 'receiver_forget') {
        stubReceiverStore.receivers = stubReceiverStore.receivers.filter((r) => r.key !== args.key);
        if (stubReceiverStore.boundKey === args.key) stubReceiverStore.boundKey = null;
        return JSON.parse(JSON.stringify(stubReceiverStore));
      }
      if (cmd === 'bluetooth') return JSON.parse(JSON.stringify(stubBleDevices));
      if (cmd === 'read_all') {
        const snap = JSON.parse(JSON.stringify(snapshot));
        snap.sensorMode = stubSensorMode;
        return snap;
      }
      if (cmd === 'status') {
        return { online: true, battery: { level: 85 }, dpi: 1200, dpiIndex: 3, rateByte: 32 };
      }
      if (cmd === 'load_settings') return { theme: 'dark' };
      if (cmd === 'capabilities') {
        return {
          buttons: {
            actions: ['左键', '右键', '中键', '后退', '前进', 'DPI 循环'],
            unverified: ['火力键（未验证）'],
            modifiers: [{ label: 'Ctrl', bit: 1 }],
            keys: [
              { label: 'A', usage: 0x04 },
              { label: 'C', usage: 0x06 },
              { label: 'F24', usage: 0x73 },
            ],
            consumer: [],
          },
          macro: { maxEvents: 70, minDelay: 3, maxDelay: 5000, nameChars: 15 },
        };
      }
      if (cmd === 'read_macro') {
        return JSON.parse(JSON.stringify(snapshot.macros.find((m) => m.slot === args.slot) ?? null));
      }
      if (cmd === 'app_version') return '9.9.9';
      if (cmd === 'open_releases_page') return null;
      if (cmd === 'apply') {
        lastApplyPatch = args.patch;
        // The device now holds exactly what was written.
        return { snapshot: { ...JSON.parse(JSON.stringify(snapshot)), ...args.patch }, frames: 2 };
      }
      return null;
    },
  },
  event: { listen: async () => () => {} },
};

window.eval(fs.readFileSync(path.join(uiDir, 'app.js'), 'utf8'));
document.dispatchEvent(new window.Event('DOMContentLoaded'));

const settle = () => new Promise((r) => setTimeout(r, 60));
const text = (id) => document.getElementById(id).textContent.trim();
const disabled = (id) => document.getElementById(id).disabled;

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

const BARS = [
  ['pending-dpi', 'btn-dpi-apply'],
  ['pending-sensor', 'btn-sensor-apply'],
  ['pending-dpil', 'btn-dpil-apply'],
  ['pending-rate', 'btn-rate-apply'],
  ['pending-keys', 'btn-keys-apply'],
];

(async () => {
  await settle();
  await settle();

  console.log('ui-smoke: 启动状态');
  check('设备已识别', text('dev-name').includes('P1 Ultra 4K'), text('dev-name'));
  check('顶栏计数初始为空', text('btn-pending') === '无待应用改动', text('btn-pending'));
  check('顶栏计数不可点', disabled('btn-pending'));
  for (const [bar, apply] of BARS) {
    check(`${bar} 初始为空`, text(bar) === '无未应用改动', text(bar));
    check(`${apply} 初始禁用`, disabled(apply));
  }

  console.log('ui-smoke: 接收器档案（beta）');
  const rows = [...document.querySelectorAll('#receiver-list .receiver-row')];
  check('档案里有两台接收器', rows.length === 2, String(rows.length));
  check('当前插入的排最前', rows[0].textContent.includes('当前插入'), rows[0].textContent.trim().slice(0, 40));
  check('当前行有高亮框', rows[0].classList.contains('current'));
  const switchBtn = rows[0].querySelector('button[data-act="switch"]');
  check('当前行给出一键切换', !!switchBtn && !switchBtn.disabled && switchBtn.textContent.includes('切换'),
    switchBtn && switchBtn.textContent);
  const otherBtn = rows[1].querySelector('button[data-key]');
  check('未插入的行不可切换', otherBtn.disabled && otherBtn.textContent === '未插入', otherBtn.textContent);
  check('未插入的行无高亮', !rows[1].classList.contains('current'));
  check('提示点名上次配对的接收器', text('receiver-hint').includes('上次配对的是'), text('receiver-hint'));
  check('备注名已预填', rows[0].querySelector('input.receiver-label').value === '书桌 4K',
    rows[0].querySelector('input.receiver-label').value);
  check('身份信息在行内', rows[0].textContent.includes('F5AC') && rows[0].textContent.includes('CID/MID 29/29'),
    rows[0].textContent.trim().slice(0, 80));

  console.log('ui-smoke: 接收器备注重命名');
  const labelInput = rows[0].querySelector('input.receiver-label');
  labelInput.value = '客厅 4K';
  labelInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  await settle();
  const rowsAfter = [...document.querySelectorAll('#receiver-list .receiver-row')];
  check('重命名后标题更新', rowsAfter[0].querySelector('.receiver-title b').textContent === '客厅 4K',
    rowsAfter[0].querySelector('.receiver-title b').textContent);

  console.log('ui-smoke: 草稿只影响所属卡片');
  window.edit('debounce', 12);
  check('传感器条计数为 1', text('pending-sensor') === '1 项未应用', text('pending-sensor'));
  check('传感器应用可点', !disabled('btn-sensor-apply'));
  check('DPI 条不受影响', text('pending-dpi') === '无未应用改动', text('pending-dpi'));
  check('顶栏汇总为 1', text('btn-pending') === '1 项待应用', text('btn-pending'));

  window.edit('dpiLightBrightness', 8);
  check('灯效条计数为 1', text('pending-dpil') === '1 项未应用', text('pending-dpil'));
  check('顶栏汇总为 2', text('btn-pending') === '2 项待应用', text('btn-pending'));

  console.log('ui-smoke: 撤销回到设备值');
  window.revertScope('sensor');
  check('传感器条清空', text('pending-sensor') === '无未应用改动', text('pending-sensor'));
  check('传感器应用变灰', disabled('btn-sensor-apply'));
  check('顶栏汇总回落到 1', text('btn-pending') === '1 项待应用', text('btn-pending'));

  console.log('ui-smoke: 分卡写入只发送本卡的键');
  window.edit('debounce', 12);
  await window.applyChanges('sensor');
  check(
    'apply 的 patch 只有 debounce',
    lastApplyPatch && Object.keys(lastApplyPatch).join(',') === 'debounce',
    JSON.stringify(lastApplyPatch),
  );
  check('写入后传感器条清空', text('pending-sensor') === '无未应用改动', text('pending-sensor'));
  check('灯效草稿没有被一起清掉', text('pending-dpil') === '1 项未应用', text('pending-dpil'));
  check('顶栏汇总回落到 1', text('btn-pending') === '1 项待应用', text('btn-pending'));

  console.log('ui-smoke: 回报率改动进入汇总');
  const rate = document.getElementById('in-rate');
  rate.value = '2000';
  rate.dispatchEvent(new window.Event('change'));
  check('回报率条计数为 1', text('pending-rate') === '1 项未应用', text('pending-rate'));
  check('回报率应用可点', !disabled('btn-rate-apply'));
  check('顶栏汇总为 2', text('btn-pending') === '2 项待应用', text('btn-pending'));
  document.getElementById('btn-rate-revert').click();
  check('回报率撤回后清空', text('pending-rate') === '无未应用改动', text('pending-rate'));

  console.log('ui-smoke: 按键草稿进入汇总');
  // Drive it through the real control: pick the first action that differs from
  // what the row already holds.
  const keySelect = document.querySelector('#key-table select');
  const other = [...keySelect.options].find((o) => o.value && o.value !== keySelect.value);
  keySelect.value = other.value;
  keySelect.dispatchEvent(new window.Event('change'));
  check('按键条计数为 1', text('pending-keys') === '1 项未应用', text('pending-keys'));
  check('按键按钮带数量', text('btn-keys-apply') === '应用修改 (1)', text('btn-keys-apply'));
  document.getElementById('btn-keys-revert').click();
  check('按键撤销后清空', text('pending-keys') === '无未应用改动', text('pending-keys'));

  console.log('ui-smoke: 折叠说明');
  const why = [...document.querySelectorAll('details.why')];
  check('至少 8 组折叠说明', why.length >= 8, String(why.length));
  check('默认全部收起', why.every((d) => !d.open));

  console.log('ui-smoke: 顶栏跳转目标');
  window.edit('debounce', 20);
  const target = window.firstPendingCard();
  check('第一处待应用在传感器卡', target && target.id === 'card-sensor', target && target.id);

  console.log('ui-smoke: 差异预览与写入痕迹');
  // 18 differs from the snapshot (12) the scoped write above stored.
  window.edit('debounce', 18);
  document.getElementById('pending-sensor').click();
  const diffBox = document.getElementById('diff-sensor');
  check('点击计数展开差异', !diffBox.classList.contains('hidden'));
  check('差异里写着字段名', diffBox.textContent.includes('防抖'), diffBox.textContent.trim());
  check('差异里写着新值', diffBox.textContent.includes('18 ms'), diffBox.textContent.trim());
  check('计数按钮带 aria-expanded', document.getElementById('pending-sensor').getAttribute('aria-expanded') === 'true');
  await window.applyChanges('sensor');
  check('应用后差异自动收起', diffBox.classList.contains('hidden'));
  check('卡片留下写入时间', text('stamp-sensor').includes('已写入'), text('stamp-sensor'));
  check('写入进入历史', text('history-list').includes('传感器'), text('history-list'));

  console.log('ui-smoke: 概览待办');
  window.edit('dpiLightMode', 2);
  check('待办卡出现', !document.getElementById('card-todo').classList.contains('hidden'));
  check('待办列出灯效卡', text('todo-list').includes('DPI 指示灯'), text('todo-list'));
  const dirtyBars = ['dpi', 'sensor', 'dpil', 'rate', 'rgb', 'keys']
    .filter((k) => !document.getElementById(`pending-${k}`).disabled)
    .join(',');
  // 亮度 8（前面留下的草稿）加本次的模式 2，同一张卡两处改动。
  check('灯效卡两处待应用', text('pending-dpil') === '2 项未应用', text('pending-dpil'));
  check('顶栏汇总为 2', text('btn-pending') === '2 项待应用', `${text('btn-pending')} / dirty=${dirtyBars}`);

  console.log('ui-smoke: 上线的空状态');
  check('在线时不显示空状态', document.getElementById('dev-empty').classList.contains('hidden'));
  check('在线时显示指标', !document.querySelector('#page-overview .metrics').classList.contains('hidden'));

  console.log('ui-smoke: 应用内确认对话框');
  document.getElementById('btn-keys-default').click();
  await settle();
  const dlg = document.getElementById('ask');
  check('对话框已打开', dlg.hasAttribute('open') || dlg.open === true);
  check('标题是恢复默认按键', text('ask-title').includes('恢复默认按键'), text('ask-title'));
  const writesBefore = document.getElementById('history-list').children.length;
  document.getElementById('ask-cancel').click();
  await settle();
  check('取消后关闭', !dlg.hasAttribute('open') && !dlg.open);
  check(
    '取消后没有写入',
    document.getElementById('history-list').children.length === writesBefore,
    String(document.getElementById('history-list').children.length),
  );

  console.log('ui-smoke: 宏回读与预填');
  // Row 5 carries a stored macro (see the stub snapshot). Opening the editor
  // must show what the device holds, not a blank slate.
  // renderButtons() rebuilds the table on every choice, so re-query each time.
  const rowAt = (i) => document.querySelectorAll('#key-table .key-row')[i];
  let sel5 = rowAt(5).querySelector('select');
  sel5.value = '__macro__';
  sel5.dispatchEvent(new window.Event('change'));
  await settle();
  const editor5 = rowAt(5).querySelector('.macro-editor');
  check('宏编辑器已打开', !!editor5);
  check('名称预填', editor5.querySelector('.macro-head input').value === '测试',
    editor5.querySelector('.macro-head input').value);
  check('循环次数来自按键记录', editor5.querySelector('.macro-head select').value === '254',
    editor5.querySelector('.macro-head select').value);
  const delays = [...editor5.querySelectorAll('.macro-step input[type="number"]')].map((i) => i.value);
  check('两步延时预填 120 / 250', delays.join(',') === '120,250', delays.join(','));
  const status5 = editor5.querySelector('.macro-status');
  check('状态行写着设备现有步数', status5.textContent.includes('设备现有 2 步'), status5.textContent);
  check('状态行写着合计毫秒', status5.textContent.includes('合计 370 ms'), status5.textContent);
  check('未改动时与草稿一致', status5.textContent.includes('与草稿一致'), status5.textContent);

  const firstDelay = editor5.querySelector('.macro-step input[type="number"]');
  firstDelay.value = '300';
  firstDelay.dispatchEvent(new window.Event('input'));
  check('改动后标记已修改', editor5.querySelector('.macro-status').textContent.includes('已修改'),
    editor5.querySelector('.macro-status').textContent);

  const reload = [...editor5.querySelectorAll('.macro-actions button')]
    .find((b) => b.textContent.includes('从设备读取'));
  check('从设备读取按钮存在', !!reload);
  reload.click();
  await settle();
  const editor5b = rowAt(5).querySelector('.macro-editor');
  const delays2 = [...editor5b.querySelectorAll('.macro-step input[type="number"]')].map((i) => i.value);
  check('读回后延时复原', delays2.join(',') === '120,250', delays2.join(','));
  check('读回后回到与草稿一致', editor5b.querySelector('.macro-status').textContent.includes('与草稿一致'),
    editor5b.querySelector('.macro-status').textContent);

  console.log('ui-smoke: 新建宏的状态行');
  let sel0 = rowAt(0).querySelector('select');
  sel0.value = '__macro__';
  sel0.dispatchEvent(new window.Event('change'));
  await settle();
  const status0 = rowAt(0).querySelector('.macro-editor .macro-status');
  check('无绑定时提示新建', status0 && status0.textContent.includes('没有绑定宏'), status0 && status0.textContent);

  console.log('ui-smoke: 未定义值不提供写入');
  // The capability table only names 0/1. A device reporting 2 must show up as
  // a read-only fact, never as a choice in the dropdown.
  const modeOptions = [...document.getElementById('in-mode').options]
    .filter((o) => !o.disabled)
    .map((o) => o.value);
  check('模式下拉只有 0/1', modeOptions.join(',') === '0,1', modeOptions.join(','));
  stubSensorMode = 2;
  await window.loadConfig();
  const modeSelect = document.getElementById('in-mode');
  check('未知值仍如实显示', modeSelect.value === '2', modeSelect.value);
  const unknownOpt = modeSelect.querySelector('option.unknown');
  check('未知值选项被禁用', unknownOpt && unknownOpt.disabled);
  check('未知值有旁注', text('mode-untested').includes('2'), text('mode-untested'));
  check('未知值旁注可见', !document.getElementById('mode-untested').classList.contains('hidden'));
  stubSensorMode = 0;
  await window.loadConfig();
  check('回到已知值后旁注消失', document.getElementById('mode-untested').classList.contains('hidden'));

  console.log('ui-smoke: 防抖未验证提示');
  check('出厂值 8 不提示', document.getElementById('debounce-untested').classList.contains('hidden'));
  // Through the real slider: edit() only touches the draft, and the hint is
  // painted by the control's own input handler and by renderAll.
  const deb = document.getElementById('in-debounce');
  deb.value = '20';
  deb.dispatchEvent(new window.Event('input'));
  deb.dispatchEvent(new window.Event('change'));
  check('拖离 8 ms 显示未验证', !document.getElementById('debounce-untested').classList.contains('hidden'));
  check('提示文字为未验证', text('debounce-untested') === '未验证', text('debounce-untested'));
  window.revertScope('sensor');
  check('撤销后提示消失', document.getElementById('debounce-untested').classList.contains('hidden'));

  console.log('ui-smoke: 未验证动作带风险提示');
  const unverifiedOpt = [...document.querySelectorAll('#key-table select optgroup')]
    .find((og) => og.label.includes('未在本机验证'));
  check('分组名写明可能无反应', unverifiedOpt && unverifiedOpt.label.includes('可能无反应'),
    unverifiedOpt && unverifiedOpt.label);
  const rowU = rowAt(0).querySelector('select');
  rowU.value = '火力键（未验证）';
  rowU.dispatchEvent(new window.Event('change'));
  await settle();
  const tag = rowAt(0).querySelector('.warn-tag');
  check('选中后行内出现警示标签', !!tag && tag.textContent.includes('可能无反应'), tag && tag.textContent);
  document.getElementById('pending-keys').click();
  const keyDiff = document.getElementById('diff-keys');
  check('差异列表也带警示', keyDiff.textContent.includes('未在本机验证'), keyDiff.textContent.trim());
  document.getElementById('btn-keys-revert').click();

  console.log('ui-smoke: 概览入口');
  const gotoDpi = document.getElementById('btn-goto-dpi');
  check('调 DPI 按钮存在', !!gotoDpi);
  gotoDpi.click();
  check('点击后切到 DPI 页', document.getElementById('page-dpi').classList.contains('active'));
  const kvRow = document.querySelector('.kv-row');
  check('设定行可点', !!kvRow && kvRow.dataset.jump === 'card-sensor');
  kvRow.click();
  check('点设定行切到性能页', document.getElementById('page-performance').classList.contains('active'));

  console.log('ui-smoke: DPI 档位卡片（ATK 式）');
  // ATK-HUB's own stylesheet: neutral card per stage, brand border on the
  // active one, each card carrying its own slider and number field.
  const cards = () => document.querySelectorAll('#dpi-cards .dpi-row-item');
  check('每档一行', cards().length === 7, String(cards().length));
  check('当前档高亮描边', cards()[2].classList.contains('current'));
  check('当前档带「当前」徽标', !!cards()[2].querySelector('.dpi-card-live'));
  check('非当前档是设为当前按钮', !!cards()[0].querySelector('.dpi-card-btn'));
  const chip0 = cards()[0].querySelector('.dpi-tab-chip');
  check('LED 色片保留设备原色', chip0 && chip0.style.background.replace(/\s/g, '') === 'rgb(47,107,255)',
    chip0 && chip0.style.background);
  check('行底色不是原色', !cards()[0].style.background, cards()[0].style.background);

  const f3 = cards()[3].querySelector('.dpi-row-num');
  check('每卡自带数值框', f3.value === '1600', f3.value);
  check('每卡自带滑杆', cards()[3].querySelector('.dpi-range').value === '1600');
  f3.value = '2400';
  f3.dispatchEvent(new window.Event('change'));
  check('改数值进入待应用', text('pending-dpi') === '1 项未应用', text('pending-dpi'));
  document.getElementById('pending-dpi').click();
  check('差异显示新值', document.getElementById('diff-dpi').textContent.includes('2400'),
    document.getElementById('diff-dpi').textContent.trim());

  const goBtn = cards()[3].querySelector('.dpi-card-btn');
  check('第 4 档可设为当前', !!goBtn);
  goBtn.click();
  check('设为当前后卡片高亮', cards()[3].classList.contains('current'));
  check('原当前档取消徽标', !cards()[2].querySelector('.dpi-card-live'));

  console.log('ui-smoke: 指示灯卡在 DPI 页');
  check('指示灯卡已移到 DPI 页',
    document.getElementById('card-dpil').closest('.page').id === 'page-dpi');

  console.log('ui-smoke: 恢复出厂文案不再暗示有休眠开关');
  document.getElementById('btn-factory-reset').click();
  await settle();
  const askBody = document.querySelector('#ask .ask-text').textContent;
  check('清空列表不含休眠策略', !askBody.includes('休眠策略'), askBody.trim());
  check('清空列表写明 0x00AD', askBody.includes('0x00AD'), askBody.trim());
  document.getElementById('ask-cancel').click();
  await settle();

  console.log('ui-smoke: 页面归属与命名');
  // 恢复出厂从性能页移到「关于」页，指示灯卡沉到性能页页尾。
  check('导航显示「关于」', [...document.querySelectorAll('.nav-item')].some((b) => b.textContent.includes('关于')));
  const resetCard = document.getElementById('btn-factory-reset').closest('.card');
  check('恢复出厂在关于页', resetCard.closest('.page').id === 'page-diagnostics');
  const perfCards = [...document.querySelectorAll('#page-performance > .card')];
  check('指示灯卡在性能页末尾', perfCards[perfCards.length - 1].id === 'card-rgb',
    perfCards.map((c) => c.id).join(','));
  check('恢复出厂不在性能页', !document.getElementById('page-performance').contains(resetCard));

  console.log('ui-smoke: 指示灯卡的显示条件');
  // 4K receiver: visible. Bluetooth mode: hidden. Back on the receiver: visible.
  stubDongleRgb = {
    mode: 1, modeLabel: '连接状态',
    color1: '#00ff00', color2: '#ffff00', color3: '#ff0000',
  };
  await window.loadDevice();
  const rgbCard = document.getElementById('card-rgb');
  check('4K 接收器下指示灯卡可见', !rgbCard.classList.contains('hidden'));

  stubBleDevices = [{ name: 'P1 三模', address: 'aa:bb', connected: true, battery: 60 }];
  await window.markOffline('测试');
  check('蓝牙模式下隐藏', rgbCard.classList.contains('hidden'));

  stubBleDevices = [];
  window.renderStatus({ online: true, battery: { level: 80 }, dpi: 1200, dpiIndex: 3, rateByte: 32 });
  check('回到接收器链路后恢复显示', !rgbCard.classList.contains('hidden'));

  stubDongleRgb = null;
  await window.loadDevice();
  check('无灯设备（1K/有线）保持隐藏', rgbCard.classList.contains('hidden'));

  console.log(`ui-smoke: ${failures === 0 ? '通过' : `${failures} 项失败`}`);
  process.exit(failures === 0 ? 0 : 1);
})();
