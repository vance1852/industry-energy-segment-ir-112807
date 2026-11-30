// 语义编译：把 AST 校验为可计算的计量模型。
// 编译期负责回答三类问题：
//   1. 计量语义是否混用（累计计数 vs 已换算用量；功率只接受用量与正时长）
//   2. 哪些时间窗可以相加（不重叠），哪些因重叠会让同一度电被重复归属
//   3. 引用子线/公用段是否构成合法 DAG，分摊来源与表号是否存在

import { parseProgram } from './parser.mjs';
import { DiagnosticBag, SEVERITY } from './diagnostics.mjs';
import {
  assertWindow,
  contains,
  intersect,
  isEmpty,
  overlaps,
  overlappingPairs,
  subtract,
} from './windows.mjs';

const KIND_ENERGY = 'energy';
const KIND_POWER = 'power';

export function compileProgram(source) {
  const bag = new DiagnosticBag();
  const { statements, syntaxErrors } = parseProgram(source);
  for (const e of syntaxErrors) bag.error(e.code, e.message);

  const meters = new Map();
  const streams = new Map(); // name -> { kind:'usage'|'allocation', ... }
  const order = [];

  // ---------- 第一遍：登记声明，查重复与窗口字面量 ----------
  for (const stmt of statements) {
    if (stmt.kind === 'meter') {
      if (meters.has(stmt.name) || streams.has(stmt.name)) {
        bag.error('DUP_DECL', `计量点 '${stmt.name}' 重复声明`, { line: stmt.line, name: stmt.name });
      }
      if (stmt.modulo !== null && stmt.modulo <= 0) {
        bag.error('BAD_MODULO', `表 '${stmt.name}' 的 modulo 必须为正整数`, { line: stmt.line, modulo: stmt.modulo });
      }
      if (stmt.mode === 'interval' && stmt.modulo !== null) {
        bag.error('BAD_MODULO', `区间表 '${stmt.name}' 不允许 modulo（回卷只属于累计计数语义）`, { line: stmt.line });
      }
      meters.set(stmt.name, {
        kind: 'meter',
        name: stmt.name,
        mode: stmt.mode,
        unit: stmt.unit,
        modulo: stmt.modulo,
        parent: stmt.parent,
        line: stmt.line,
      });
      order.push({ kind: 'meter', name: stmt.name });
    } else if (stmt.kind === 'usage') {
      if (meters.has(stmt.name) || streams.has(stmt.name)) {
        bag.error('DUP_DECL', `计量流 '${stmt.name}' 重复声明`, { line: stmt.line, name: stmt.name });
      }
      streams.set(stmt.name, { kind: 'usage', name: stmt.name, expr: stmt.expr, unit: null, line: stmt.line });
      order.push({ kind: 'usage', name: stmt.name });
    } else if (stmt.kind === 'allocation') {
      if (meters.has(stmt.name) || streams.has(stmt.name)) {
        bag.error('DUP_DECL', `分摊流 '${stmt.name}' 重复声明`, { line: stmt.line, name: stmt.name });
      }
      streams.set(stmt.name, {
        kind: 'allocation',
        name: stmt.name,
        source: stmt.source,
        table: stmt.table,
        line: stmt.line,
      });
      order.push({ kind: 'allocation', name: stmt.name });
    }
  }

  // ---------- 父子结构（子线/公用段引用） ----------
  for (const meter of meters.values()) {
    if (meter.parent !== null) {
      const p = meters.get(meter.parent);
      if (!p) {
        bag.error('UNKNOWN_PARENT', `表 '${meter.name}' 声明的父段 '${meter.parent}' 不存在`, {
          line: meter.line,
          name: meter.name,
        });
      } else if (p.parent === meter.name) {
        bag.error('PARENT_CYCLE', `表 '${meter.name}' 与 '${meter.parent}' 互为父子段`, { line: meter.line });
      }
      meter.parentRef = p ?? null;
    }
  }

  const validWindow = (node) => {
    try {
      assertWindow(node.window);
      return true;
    } catch {
      bag.error('BAD_WINDOW', `第 ${node.line} 行时间窗 [${node.window?.[0]},${node.window?.[1]}) 非法（要求左闭右开且 from<to）`, {
        line: node.line,
        window: node.window,
      });
      return false;
    }
  };

  // ---------- 表达式类型推断 + 窗口可加性 ----------
  const checking = new Set(); // 防止引用环导致类型推断无限递归（环本身由 REF_CYCLE 报告）
  // 返回 { kind, unit, meter } 或 null（错误时）
  function checkExpr(node) {
    if (node.type === 'ref') {
      const m = meters.get(node.name);
      if (m) {
        bag.error('METER_AS_USAGE', `第 ${node.line} 行直接引用表 '${node.name}'：累计计数/区间报量必须先经 delta() 或 energy() 换算为用量`, {
          line: node.line,
          name: node.name,
        });
        return null;
      }
      const s = streams.get(node.name);
      if (!s) {
        bag.error('UNKNOWN_REF', `第 ${node.line} 行引用的计量流 '${node.name}' 未声明`, { line: node.line, name: node.name });
        return null;
      }
      if (s.kind === 'allocation') return { kind: KIND_ENERGY, unit: 'kWh', source: s.source, line: node.line };
      if (checking.has(node.name)) return { kind: KIND_ENERGY, unit: null, line: node.line }; // 环：REF_CYCLE 已记录
      checking.add(node.name);
      const t = checkExpr(s.expr);
      checking.delete(node.name);
      return t ?? { kind: KIND_ENERGY, unit: null, line: node.line };
    }

    if (node.type === 'delta') {
      const m = meters.get(node.meter);
      if (!m) {
        bag.error('UNKNOWN_METER', `第 ${node.line} 行 delta('${node.meter}') 引用的表不存在`, { line: node.line });
        return null;
      }
      if (m.mode !== 'cumulative') {
        bag.error('TYPE_MISMATCH', `delta() 只接受累计计数表，'${node.meter}' 是区间表，应使用 energy()`, {
          line: node.line,
          meter: node.meter,
        });
        return null;
      }
      return { kind: KIND_ENERGY, unit: m.unit, meter: node.meter, line: node.line };
    }

    if (node.type === 'energy') {
      const m = meters.get(node.meter);
      if (!m) {
        bag.error('UNKNOWN_METER', `第 ${node.line} 行 energy('${node.meter}') 引用的表不存在`, { line: node.line });
        return null;
      }
      if (m.mode !== 'interval') {
        bag.error('TYPE_MISMATCH', `energy() 只接受区间表，'${node.meter}' 是累计计数表，应使用 delta()`, {
          line: node.line,
          meter: node.meter,
        });
        return null;
      }
      return { kind: KIND_ENERGY, unit: m.unit, meter: node.meter, line: node.line };
    }

    if (node.type === 'window') {
      if (!validWindow(node)) return null;
      const inner = checkExpr(node.expr);
      if (!inner) return null;
      if (inner.kind !== KIND_ENERGY) {
        bag.error('TYPE_MISMATCH', `第 ${node.line} 行窗口投影只适用于已换算用量，不能作用于功率`, { line: node.line });
        return null;
      }
      return { ...inner, window: node.window };
    }

    if (node.type === 'add' || node.type === 'sub') {
      const a = checkExpr(node.a);
      const b = checkExpr(node.b);
      if (!a || !b) return null;
      if (a.kind !== KIND_ENERGY || b.kind !== KIND_ENERGY) {
        bag.error('TYPE_MISMATCH', `第 ${node.line} 行只能对用量（kWh）做加减，功率不参与`, { line: node.line });
        return null;
      }
      if (a.unit && b.unit && a.unit !== b.unit) {
        bag.error('UNIT_MISMATCH', `第 ${node.line} 行计量单位不一致：${a.unit} 与 ${b.unit}`, {
          line: node.line,
          units: [a.unit, b.unit],
        });
      }
      const wa = effectiveWindow(node.a);
      const wb = effectiveWindow(node.b);
      if (wa && wb && overlaps(wa, wb)) {
        const cut = intersect(wa, wb);
        bag.error('OVERLAP_SUM', `第 ${node.line} 行相加的时间窗在 [${cut[0]},${cut[1]}) 重叠，同一度电会被重复归属；可加要求窗口互不重叠`, {
          line: node.line,
          windows: [wa, wb],
          overlap: cut,
        });
      }
      if (node.type === 'sub' && wa && wb && !isEmpty(wb) && !contains(wa, wb)) {
        bag.error('BAD_SUBTRACTION', `第 ${node.line} 行减量窗口 [${wb[0]},${wb[1]}) 未完全落在被减量窗口 [${wa[0]},${wa[1]}) 内，差量没有计量依据`, {
          line: node.line,
          windows: [wa, wb],
        });
      }
      return { kind: KIND_ENERGY, unit: a.unit ?? b.unit, line: node.line };
    }

    if (node.type === 'power') {
      if (!validWindow(node)) return null;
      if (node.window[0] === node.window[1]) {
        bag.error('ZERO_DURATION', `第 ${node.line} 行 power 的窗口时长为零，功率无定义`, { line: node.line, window: node.window });
      }
      const inner = checkExpr(node.expr);
      if (!inner) return null;
      if (inner.kind !== KIND_ENERGY) {
        bag.error('TYPE_MISMATCH', `power() 的入参必须是已换算用量`, { line: node.line });
        return null;
      }
      const wInner = effectiveWindow(node.expr);
      if (wInner && !contains(wInner, node.window)) {
        const outside = subtract(node.window, wInner);
        bag.error('POWER_UNCOVERED', `第 ${node.line} 行功率窗口 [${node.window[0]},${node.window[1]}) 有部分（${JSON.stringify(outside)}）没有被用量证据覆盖，不能计算功率`, {
          line: node.line,
          window: node.window,
          coverage: wInner,
        });
      }
      return { kind: KIND_POWER, unit: inner.unit ? `${inner.unit}/min` : null, line: node.line, window: node.window };
    }

    bag.error('UNHANDLED_NODE', `未处理的表达式节点 ${node.type}`, { line: node.line });
    return null;
  }

  // 表达式自带的显式窗口（用于静态可加性判断；无窗口字面量时返回 null，运行期再判）
  function effectiveWindow(node) {
    if (node.type === 'window') return node.window;
    if (node.type === 'power') return node.window;
    if (node.type === 'add' || node.type === 'sub') {
      const a = effectiveWindow(node.a);
      const b = effectiveWindow(node.b);
      if (!a || !b) return null;
      return [Math.min(a[0], b[0]), Math.max(a[1], b[1])];
    }
    return null;
  }

  // ---------- 引用 DAG 与环检测 ----------
  const refsOf = new Map();
  for (const [name, s] of streams) {
    const refs = [];
    if (s.kind === 'usage') {
      visitRefs(s.expr, refs);
    } else {
      refs.push(s.source);
    }
    refsOf.set(name, refs);
  }
  function visitRefs(node, out) {
    if (node.type === 'ref') out.push(node.name);
    else if (node.type === 'delta' || node.type === 'energy') out.push(`meter:${node.meter}`);
    else if (node.type === 'window' || node.type === 'power') visitRefs(node.expr, out);
    else if (node.type === 'add' || node.type === 'sub') {
      visitRefs(node.a, out);
      visitRefs(node.b, out);
    }
  }

  const state = new Map(); // 0=未访问 1=在栈上 2=完成
  const cycleCheck = (name, path) => {
    state.set(name, 1);
    for (const r of refsOf.get(name) ?? []) {
      if (r.startsWith('meter:')) continue;
      if (!streams.has(r)) continue; // UNKNOWN_REF 已记录
      const st = state.get(r) ?? 0;
      if (st === 1) {
        bag.error('REF_CYCLE', `计量流引用成环：${[...path, r].join(' -> ')}`, { cycle: [...path, r] });
      } else if (st === 0) {
        cycleCheck(r, [...path, r]);
      }
    }
    state.set(name, 2);
  };
  for (const name of streams.keys()) cycleCheck(name, [name]);

  // ---------- 逐流校验 ----------
  for (const s of streams.values()) {
    if (s.kind === 'usage') {
      const t = checkExpr(s.expr);
      s.unit = t?.unit ?? null;
      s.expressionKind = t?.kind ?? null; // energy 或 power，求值器按 kind 分别输出
    } else {
      if (!streams.has(s.source)) {
        bag.error('UNKNOWN_REF', `分摊流 '${s.name}' 的来源 '${s.source}' 不是已声明的计量流`, { line: s.line });
      }
      s.unit = 'kWh';
    }
  }

  // ---------- 计量流之间的输出窗口重叠汇总（重复归属总览） ----------
  const declaredWindows = [];
  for (const s of streams.values()) {
    const w = s.kind === 'usage' ? effectiveWindow(s.expr) : null;
    if (w) declaredWindows.push({ name: s.name, window: w });
  }
  for (const [x, y, cut] of overlappingPairs(declaredWindows)) {
    bag.warning('STREAM_WINDOW_OVERLAP', `计量流 '${x.name}' 与 '${y.name}' 在 [${cut[0]},${cut[1]}) 覆盖同一时段，若来源同一表将重复归属`, {
      a: x.name,
      b: y.name,
      overlap: cut,
    });
  }

  const model = {
    meters: [...meters.values()],
    streams: [...streams.values()],
    order,
    refs: Object.fromEntries([...refsOf].map(([k, v]) => [k, v])),
  };

  return {
    ok: !bag.hasErrors,
    diagnostics: bag,
    model,
    severity: SEVERITY,
  };
}
