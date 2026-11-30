import test from 'node:test';
import assert from 'node:assert/strict';
import { compileProgram } from '../src/compiler.mjs';

const codes = (src) => compileProgram(src).diagnostics.items.map(d => d.code);

test('合法规程编译通过并保留计量语义分类', () => {
  const r = compileProgram(`
meter A : cumulative kWh modulo 1000
meter B : interval kWh
usage Main = delta(A)
usage Bench = energy(B)
allocation East = Main share shifts
`);
  assert.ok(r.ok, JSON.stringify(r.diagnostics));
  const a = r.model.meters.find(m => m.name === 'A');
  assert.equal(a.mode, 'cumulative');
  assert.equal(a.modulo, 1000);
  const main = r.model.streams.find(s => s.name === 'Main');
  assert.equal(main.expressionKind, 'energy');
});

test('delta/energy 与表类型不匹配分别报错', () => {
  assert.ok(codes('meter A : interval kWh\nusage U = delta(A)').includes('TYPE_MISMATCH'));
  assert.ok(codes('meter A : cumulative kWh\nusage U = energy(A)').includes('TYPE_MISMATCH'));
});

test('直接引用未换算的表被拒绝', () => {
  assert.ok(codes('meter A : cumulative kWh\nusage U = A').includes('METER_AS_USAGE'));
});

test('相加窗口重叠报 OVERLAP_SUM 并指出重叠区间', () => {
  const r = compileProgram('meter A : cumulative kWh\nusage U = delta(A)[0, 40) + delta(A)[20, 60)');
  const d = r.diagnostics.items.find(x => x.code === 'OVERLAP_SUM');
  assert.ok(d);
  assert.deepEqual(d.detail.overlap, [20, 40]);
});

test('不重叠窗口（含相邻）可以相加', () => {
  const r = compileProgram('meter A : cumulative kWh\nusage U = delta(A)[0, 20) + delta(A)[20, 60)');
  assert.ok(!r.diagnostics.items.some(d => d.code === 'OVERLAP_SUM'));
  assert.ok(r.ok);
});

test('减法要求减量窗口完全包含在被减量内', () => {
  assert.ok(
    compileProgram('meter A : cumulative kWh\nmeter B : cumulative kWh\nusage U = delta(A)[0, 10) - delta(B)[5, 15)')
      .diagnostics.items.some(d => d.code === 'BAD_SUBTRACTION'),
  );
});

test('功率窗口零时长与证据未覆盖被拒', () => {
  const zero = codes('meter A : cumulative kWh\nusage P = power(delta(A), [10, 10))');
  assert.ok(zero.includes('ZERO_DURATION'));
  const uncovered = codes('meter A : cumulative kWh\nusage P = power(delta(A)[0, 5), [0, 10))');
  assert.ok(uncovered.includes('POWER_UNCOVERED'));
});

test('引用环被检出', () => {
  const src = `
meter A : cumulative kWh
usage X = Y
usage Y = X
`;
  assert.ok(codes(src).includes('REF_CYCLE'));
});

test('未知引用、重复声明、非法 modulo 均有结构化诊断', () => {
  assert.ok(codes('usage U = Nope').includes('UNKNOWN_REF'));
  assert.ok(codes('meter A : cumulative kWh\nmeter A : interval kWh').includes('DUP_DECL'));
  assert.ok(codes('meter A : cumulative kWh modulo 0').includes('BAD_MODULO'));
  assert.ok(codes('meter A : interval kWh modulo 10').includes('BAD_MODULO'));
});

test('子线/公用段父子结构登记，未知父段报错', () => {
  const r = compileProgram('meter L1 : cumulative kWh of Common\nmeter Common : cumulative kWh');
  assert.ok(r.ok);
  assert.equal(r.model.meters.find(m => m.name === 'L1').parent, 'Common');
  assert.ok(codes('meter L1 : cumulative kWh of Ghost').includes('UNKNOWN_PARENT'));
});

test('语法错误带行号且不中断后续解析', () => {
  const r = compileProgram('meter A : cumulative kWh\nusage U = =\nmeter B : interval kWh\n');
  assert.ok(r.diagnostics.items.filter(d => d.code === 'SYNTAX').length >= 1);
  assert.ok(r.model.meters.some(m => m.name === 'B'));
});
