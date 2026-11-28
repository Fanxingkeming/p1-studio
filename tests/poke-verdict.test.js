/**
 * Deterministic check for the wake-up verdict written to the diagnostic log.
 * Extracts the real function from ui/app.js instead of keeping a copy here.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'ui', 'app.js'), 'utf8');
const match = source.match(/function pokeVerdict\(pokeMs\) \{[\s\S]*?\n\}/);
assert.ok(match, 'ui/app.js must define pokeVerdict');
const pokeVerdict = new Function(`return (${match[0]})`)();

const cases = [
  [null, '定时轮询'],
  [0, '输入路径通'],
  [999, '输入路径通'],
  [1000, '输入路径通'],
  [1001, '未达 1 秒'],
  [-1, '输入耗时无效'],
  [NaN, '输入耗时无效'],
];
for (const [input, expected] of cases) {
  const actual = pokeVerdict(input);
  assert.ok(actual.includes(expected), `pokeVerdict(${String(input)}) => ${actual}, expected ${expected}`);
}
console.log(`pokeVerdict: ${cases.length} cases passed`);
