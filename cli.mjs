// 值班员入口：把一个交换目录（program.txt + records.json + manifest.json）跑出完整结论。
//
// 用法：
//   node cli.mjs compile [folder]            只编译规程，输出诊断与计量模型
//   node cli.mjs report  [folder]            全量报告（默认子命令）
//   node cli.mjs stream  <name> [folder]     单条计量流
//   node cli.mjs settle  [folder]            关账/补抄调整与待结建议
//   node cli.mjs manifest <folder>           重新生成 manifest.json 的 SHA-256
//
// 退出码：0=无 error；1=存在编译/运行 error；2=资料读取失败（哈希不符等）。

import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readInput } from './input.mjs';
import { compileProgram } from './src/compiler.mjs';
import { runPipeline } from './src/pipeline.mjs';
import { Rational } from './src/rational.mjs';
const fmt = r => (r === null ? '+∞' : r.toString());
const q = qty => `${fmt(qty.lo)}..${qty.hi === null ? '+∞' : fmt(qty.hi)} [${qty.evidence}]`;

function printDiagnostics(diagnostics) {
  if (!diagnostics.length) {
    console.log('诊断：无');
    return;
  }
  console.log('诊断：');
  for (const d of diagnostics) {
    const where = d.detail?.line ? `（第 ${d.detail.line} 行）` : '';
    console.log(`  [${d.severity}] ${d.code} ${d.message}${where}`);
  }
}

async function load(folder) {
  try {
    return await readInput(folder);
  } catch (e) {
    console.error(`资料读取失败：${e.message}`);
    process.exit(2);
  }
}

function cmdCompile({ source }) {
  const compiled = compileProgram(source);
  printDiagnostics(compiled.diagnostics.items);
  console.log('\n计量点：');
  for (const m of compiled.model.meters) {
    console.log(`  ${m.name}  ${m.mode} ${m.unit}${m.modulo ? ` modulo ${m.modulo}` : ''}${m.parent ? ` of ${m.parent}` : ''}`);
  }
  console.log('计量流：');
  for (const s of compiled.model.streams) {
    if (s.kind === 'usage') console.log(`  usage ${s.name} (${s.unit ?? '?'})`);
    else console.log(`  allocation ${s.name} <- ${s.source} share ${s.table}`);
  }
  return compiled.ok ? 0 : 1;
}

function cmdReport({ source, records }) {
  const run = runPipeline(source, records);
  printDiagnostics(run.diagnostics);
  if (!run.ok) return 1;
  const ev = run.evaluator;
  console.log('\n== 计量流用量 ==');
  for (const s of run.model.streams) {
    const r = ev.evalStream(s.name);
    if (r.kind === 'power') {
      console.log(`  ${s.name}: 功率 ${fmt(r.kw.lo)}..${r.kw.hi === null ? '+∞' : fmt(r.kw.hi)} kW（窗口=${JSON.stringify(r.window)}，${r.minutes} 分钟）`);
      continue;
    }
    if (r.kind === 'allocation') {
      const un = r.unassigned?.[0];
      console.log(
        `  ${s.name}（owner=${r.owner}）: ${q(r.quantity)} kWh` +
          (un ? `  无归属残余: ${q(un.quantity)}` : ''),
      );
    } else {
      console.log(`  ${s.name}: ${q(r.quantity)} kWh  窗口=${JSON.stringify(r.window)}`);
    }
  }
  console.log('\n== 费率金额（按用量流；功率不参与计费） ==');
  for (const s of run.model.streams.filter(x => x.kind === 'usage' && x.expressionKind !== 'power')) {
    const r = ev.evalStream(s.name);
    const cells = ev.projectTariffs(r);
    for (const c of cells) {
      console.log(
        `  ${s.name} [${c.window[0]},${c.window[1]}) rate=${c.rate} 用量=${q(c.quantity)} 金额=${fmt(c.amount.lo)}..${c.amount.hi === null ? '+∞' : fmt(c.amount.hi)}`,
      );
    }
    const t = ev.tariffTotal(cells);
    console.log(`  -> ${s.name} 金额合计 ${fmt(t.lo)}..${t.hi === null ? '+∞' : fmt(t.hi)}`);
  }
  console.log('\n== 关账与补抄 ==');
  const st = run.settlement;
  for (const lock of st.locked) console.log(`  已关账(不可变) ${lock.id} span=${JSON.stringify(lock.span)} usage=${lock.usage} amount=${lock.amount}`);
  for (const adj of st.adjustments) {
    console.log(`  调整 ${adj.id} 针对 ${adj.against}: 用量差 ${adj.usageDelta.exact ? adj.usageDelta.lo.frac.join('/') : '区间'} 金额差 ${JSON.stringify(adj.amountDelta)}`);
    console.log(`    证据: ${adj.evidence.map(e => `${e.change}@${JSON.stringify(e.window)}`).join('; ')}`);
  }
  for (const p of st.proposals) {
    console.log(`  待结 ${p.id} [${p.span[0]},${p.span[1]}) -> ${p.state} 金额 ${p.amount.lo.frac.join('/')}..${p.amount.hi.infinity ? '+∞' : p.amount.hi.frac.join('/')}`);
  }
  if (st.evidenceGaps.length) {
    console.log('\n== 仍不足以结算的证据缺口 ==');
    for (const g of st.evidenceGaps) console.log(`  ${g.meter} [${g.window[0]},${g.window[1]}) ${g.kind}: ${g.note ?? g.evidence}`);
  }
  return 0;
}

function cmdStream(name, { source, records }) {
  if (!name) {
    console.error('stream 子命令需要计量流名称');
    return 2;
  }
  const run = runPipeline(source, records);
  printDiagnostics(run.diagnostics);
  if (!run.ok) return 1;
  const r = run.evaluator.evalStream(name);
  console.log(JSON.stringify(r, jsonReplacer, 2));
  return 0;
}

function cmdSettle({ source, records }) {
  const run = runPipeline(source, records);
  printDiagnostics(run.diagnostics);
  if (!run.ok) return 1;
  console.log(JSON.stringify(run.settlement, jsonReplacer, 2));
  return 0;
}

async function cmdManifest(folder) {
  const manifest = {};
  for (const name of ['program.txt', 'records.json']) {
    const bytes = await readFile(join(folder, name));
    manifest[name] = createHash('sha256').update(bytes).digest('hex');
  }
  await writeFile(join(folder, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(JSON.stringify(manifest, null, 2));
  return 0;
}

function jsonReplacer(key, value) {
  if (value instanceof Rational) return value.toJSON();
  return value;
}

const [cmd, ...rest] = process.argv.slice(2);
const folder = cmd === 'stream' ? rest[1] ?? 'fixtures' : rest[0] ?? 'fixtures';

// manifest 用于首次生成清单，不能先经过哈希校验
if (cmd === 'manifest') {
  process.exit(await cmdManifest(folder));
}

const input = await load(folder);

let code = 0;
switch (cmd) {
  case 'compile':
    code = cmdCompile(input);
    break;
  case 'report':
  case undefined:
    code = cmdReport(input);
    break;
  case 'stream':
    code = cmdStream(rest[0], input);
    break;
  case 'settle':
    code = cmdSettle(input);
    break;
  default:
    console.error(`未知子命令 ${cmd}`);
    code = 2;
}
process.exit(code);
