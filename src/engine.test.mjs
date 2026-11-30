import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from '../input.mjs';
import { runPipeline } from '../src/pipeline.mjs';
import { Rational } from '../src/rational.mjs';

const R = x => Rational.fromNumber(x);
const eq = (rational, n) => rational.equals(R(n));
// 把 toJSON() 的 {frac:[n,d]} 还原为 Rational
const fromJson = j => Rational.of(j.frac[0], j.frac[1]);

async function load(folder) {
  const input = await readInput(folder);
  return { ...input, run: runPipeline(input.source, input.records) };
}

test('基线档：回卷按 modulo 补回，换表底数不算负耗电，补抄闭合旧表末段', async () => {
  const { run } = await load('fixtures');
  assert.ok(run.ok, JSON.stringify(run.diagnostics));
  const ev = run.evaluator;
  const main = ev.evalStream('Main');
  assert.ok(eq(main.quantity.lo, 26));
  assert.ok(main.quantity.exact);

  const atoms = [...ev.atomsByMeter.get('A').atoms];
  // [10,25) 回卷：(8-990)+1000=18（补抄把 7 纠正为 8）
  const rollover = atoms.find(a => a.window[0] === 10 && a.window[1] === 25);
  assert.ok(eq(rollover.quantity.lo, 18));
  assert.equal(rollover.kind, 'cumulative-delta');
  // 换表段：旧表 25->30 为 2；新表 30->35 用 start=44 底数，46-44=2
  const oldTail = atoms.find(a => a.window[0] === 25 && a.window[1] === 30);
  const newHead = atoms.find(a => a.window[0] === 30 && a.window[1] === 35);
  assert.ok(eq(oldTail.quantity.lo, 2));
  assert.ok(eq(newHead.quantity.lo, 2));
});

test('费率边界有读数时精确归属，无读数时只给可证明上下界不均摊', async () => {
  const { run } = await load('fixtures');
  const ev = run.evaluator;
  const main = ev.evalStream('Main');
  const cells = ev.projectTariffs(main);
  assert.deepEqual(cells.map(c => c.window), [[10, 35], [35, 50]]);
  assert.ok(eq(cells[0].quantity.lo, 22));
  assert.ok(eq(cells[1].quantity.lo, 4));
  const total = ev.tariffTotal(cells);
  assert.ok(eq(total.lo, 60));

  // 区间表 B 跨 t=35 边界且无边界读数：每格只能 [0,8]，总额 [0,48]
  const bench = ev.evalStream('Bench');
  const bCells = ev.projectTariffs(bench);
  assert.ok(eq(bCells[0].quantity.lo, 0));
  assert.ok(eq(bCells[0].quantity.hi, 8));
  assert.ok(eq(bCells[1].quantity.hi, 8));
  const bTotal = ev.tariffTotal(bCells);
  assert.ok(eq(bTotal.lo, 0));
  assert.ok(eq(bTotal.hi, 48));
  assert.ok(eq(bench.quantity.lo, 8)); // 总量本身仍精确可证
});

test('车间分摊按公开比例归属，规则窗截断 atom 时给可证明上下界且不均分', async () => {
  const { run } = await load('fixtures');
  const ev = run.evaluator;
  const east = ev.evalStream('East');
  const west = ev.evalStream('West');
  // east 规则窗 [0,35) 完整包住 [10,25)=18、[25,30)=2、[30,35)=2 三个 atom -> 精确 22
  assert.ok(eq(east.quantity.lo, 22));
  assert.ok(east.quantity.exact);
  // west 规则窗 [35,60) 只覆盖 atom [35,50)=4 的一部分（atom 在 50 结束、规则窗到 60），
  // 但 atom 本身完整落在规则窗内（4 ∈ [35,60)）-> 精确 4；无读数时段不臆造
  assert.ok(eq(west.quantity.lo, 4));
  assert.ok(west.quantity.exact);
});

test('分摊边界恰好切过 atom 中点且无边界读数时，只能给 [0,atom] 上下界', async () => {
  // 规则窗 [0,30) 切过 atom [25,50)，没有 t=30 的车间级读数 -> 禁止按时间均摊
  const source = 'meter A : cumulative kWh\nusage Main = delta(A)\nallocation East = Main share shifts\n';
  const records = {
    observed: [
      { meter: 'A', serial: 'A0', time: 25, count: 0 },
      { meter: 'A', serial: 'A0', time: 50, count: 10 },
    ],
    events: [],
    tariffs: [[0, 60, 1]],
    split: [[0, 30, 'east', 1]],
    late: [],
    issued: [],
  };
  const run = runPipeline(source, records);
  const east = run.evaluator.evalStream('East');
  assert.equal(east.quantity.evidence, 'bounded');
  assert.ok(eq(east.quantity.lo, 0));
  assert.ok(eq(east.quantity.hi, 10));
});

test('已关账记录不被重写，补抄只产生带来源的调整；独立窗口照常可结', async () => {
  const { run, records } = await load('fixtures');
  const st = run.settlement;
  const k7 = st.locked.find(e => e.id === 'K7');
  assert.equal(k7.usage, 17); // 原记录原样保留
  assert.equal(k7.amount, 34);

  const adj = st.adjustments.find(a => a.against === 'K7');
  assert.ok(adj.originalImmutable);
  assert.ok(adj.usageDelta.exact);
  assert.ok(eq(fromJson(adj.usageDelta.lo), 1));
  assert.ok(eq(fromJson(adj.amountDelta), 2));
  assert.ok(adj.evidence.some(e => e.change === 'late[2]'));
  assert.deepEqual(adj.tariffWindows.map(w => w.window), [[10, 25]]);
  assert.deepEqual(adj.affectedOwners.map(o => o.owner), ['east']);

  // K8 是与 K7 独立的窗口，补抄后仍可结
  const k8 = st.proposals.find(p => p.id === 'K8');
  assert.equal(k8.state, 'ready');
  assert.ok(eq(fromJson(k8.amount.lo), 24));
  // 关账记录在输入里未被修改
  assert.equal(records.issued[0].usage, 17);
});

test('补抄变更清单可回查：纠正与新增分别留痕', async () => {
  const { run } = await load('fixtures');
  const effects = run.settlement.readingChanges.map(c => c.effect).sort();
  assert.deepEqual(effects, ['added', 'added', 'replaced']);
});

test('功率：完整覆盖给精确 kW，切片缺边界读数给区间', async () => {
  const { run } = await load('fixtures-power');
  assert.ok(run.ok, JSON.stringify(run.diagnostics));
  const ev = run.evaluator;
  const p = ev.evalStream('PeakPower');
  assert.equal(p.kind, 'power');
  assert.ok(eq(p.kw.lo, 120)); // 60kWh/30min*60
  const slice = ev.evalStream('Slice');
  assert.equal(slice.quantity.evidence, 'bounded');
  assert.ok(eq(slice.quantity.lo, 0));
  assert.ok(eq(slice.quantity.hi, 60));
});

test('工位停用与部分时间有效比例：停用份额保留为无归属，不均分', async () => {
  const { run } = await load('fixtures-split');
  assert.ok(run.ok, JSON.stringify(run.diagnostics));
  const ev = run.evaluator;
  const east = ev.evalStream('East');
  const west = ev.evalStream('West');
  // atom: [0,30)=5 [30,40)=2 [40,60)=3
  // east: [0,30) 拿 0.5*5=2.5；[30,40) 工位停用，2kWh 全部留作无归属
  assert.ok(eq(east.quantity.lo, 2.5));
  // west: [0,30) 0.5*5=2.5；[40,50) 规则只覆盖 atom[40,60) 的一半，缺 t=50 读数只能给界 [0,1.5]
  assert.ok(eq(west.quantity.lo, 2.5));
  assert.ok(eq(west.quantity.hi, 4));
  const unassignedEast = east.unassigned[0].quantity;
  assert.ok(unassignedEast.lo.cmp(R(0)) > 0);
  const reasons = east.unassigned.flatMap(u => u.fragments.map(f => f.reason)).join('|');
  assert.match(reasons, /停用/);
});

test('编译期拒绝重叠相加、类型混用与零时长功率', async () => {
  const { run } = await load('fixtures-overlap');
  const codes = run.diagnostics.map(d => d.code);
  assert.ok(codes.includes('OVERLAP_SUM'));
  assert.ok(codes.includes('TYPE_MISMATCH'));
  assert.ok(codes.includes('ZERO_DURATION'));
  assert.equal(run.ok, false);
});

test('子线与公用段：公用段 = 总表 - 子线之和，带符号投影金额正确', async () => {
  const { run } = await load('fixtures-subline');
  assert.ok(run.ok, JSON.stringify(run.diagnostics));
  const ev = run.evaluator;
  assert.ok(eq(ev.evalStream('Shared').quantity.lo, 5));
  const shared = ev.evalStream('Shared');
  const cells = ev.projectTariffs(shared);
  assert.ok(eq(cells[0].quantity.lo, 5));
  assert.ok(eq(ev.tariffTotal(cells).lo, 5));
});

test('缺少换表事件时跨 serial 读数给未知片而不是负耗电', async () => {
  const source = 'meter A : cumulative kWh\nusage Main = delta(A)\n';
  const records = {
    observed: [
      { meter: 'A', serial: 'A0', time: 0, count: 100 },
      { meter: 'A', serial: 'A1', time: 10, count: 5 },
    ],
    events: [],
    tariffs: [],
    split: [],
    late: [],
    issued: [],
  };
  const run = runPipeline(source, records);
  const q = run.evaluator.evalStream('Main').quantity;
  assert.equal(q.evidence, 'unknown');
  assert.equal(q.hi, null);
  assert.ok(run.settlement.evidenceGaps.some(g => g.kind === 'cumulative-gap'));
});

test('待结窗口含未知用量片时标记证据不足，不伪造结算', async () => {
  const source = 'meter A : cumulative kWh\nusage Main = delta(A)\n';
  const records = {
    observed: [{ meter: 'A', serial: 'A0', time: 0, count: 0 }],
    events: [],
    tariffs: [[0, 60, 1]],
    split: [],
    late: [],
    issued: [{ id: 'P1', span: [0, 60], meter: 'A', state: 'pending' }],
  };
  const run = runPipeline(source, records);
  const p = run.settlement.proposals.find(x => x.id === 'P1');
  assert.equal(p.state, 'insufficient-evidence');
  assert.equal(p.amount.hi.infinity, true);
});
