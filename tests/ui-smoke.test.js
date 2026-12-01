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
    { index: 0, name: '左键', action: '左键' },
    { index: 1, name: '右键', action: '右键' },
    { index: 2, name: '中键', action: '中键' },
    { index: 3, name: '后退键', action: '后退' },
    { index: 4, name: '前进键', action: '前进' },
    { index: 5, name: 'DPI 键', action: 'DPI 循环' },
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
window.__TAURI__ = {
  core: {
    invoke: async (cmd, args) => {
      if (cmd === 'device_info') return { ...deviceInfo };
      if (cmd === 'read_all') return JSON.parse(JSON.stringify(snapshot));
      if (cmd === 'status') {
        return { online: true, battery: { level: 85 }, dpi: 1200, dpiIndex: 3, rateByte: 32 };
      }
      if (cmd === 'load_settings') return { theme: 'dark' };
      if (cmd === 'capabilities') return {};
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

  console.log(`ui-smoke: ${failures === 0 ? '通过' : `${failures} 项失败`}`);
  process.exit(failures === 0 ? 0 : 1);
})();
