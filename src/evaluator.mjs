// 求值器：把编译后的模型与业务记录跑成可解释的用量、功率、费率金额与车间分摊。
//
// 区间查询的纪律（左闭右开，禁止按时间均摊）：
//   - atom 完全落在查询窗内：整笔计入
//   - atom 与查询窗部分相交：精确量只能给 [0,atom] 的上下界
//   - 未知 atom 相交：查询结果继承 +∞ 上界
// 费率/分摊同理：读数不能判断费率区间或车间归属时，保留可证明总量与不确定范围。

import { Rational, R_ZERO, R_ONE } from './rational.mjs';
import { Quantity, EVIDENCE } from './quantities.mjs';
import { intersect, contains, splitAt, isEmpty, normalize as normalizeWindows } from './windows.mjs';
import { buildAtoms } from './series.mjs';
import { validateTariffs, normalizeSplit, validateStationWindows, shareSumsAt } from './tariffs.mjs';

const POWER_UNIT_MINUTES = true; // 时长单位：生产日分钟；功率 = kWh / 分钟，再按 60 换算 kW

export class Evaluator {
  constructor(compiled, records, bag) {
    this.model = compiled.model;
    this.bag = bag;
    this.records = records;
    this.tariffCells = validateTariffs(records.tariffs ?? [], bag);
    this.splitRules = normalizeSplit(records.split ?? [], bag);
    this.stations = validateStationWindows(records.stations ?? [], bag);
    const built = buildAtoms(this.model, records, bag);
    this.atomsByMeter = built.atomsByMeter;
    this.readingChanges = built.readingChanges;
    this.memo = new Map();
    this._validateShareTotals();
  }

  _validateShareTotals() {
    const points = new Set();
    for (const r of this.splitRules) {
      points.add(r.window[0]);
    }
    for (const t of points) {
      // 单 owner 份额上限
      const sums = shareSumsAt(this.splitRules, t);
      for (const [owner, sum] of sums) {
        if (sum.cmp(R_ONE) > 0) {
          this.bag.error('SHARE_OVER_ONE', `t=${t} 起的窗口里 owner=${owner} 的分摊比例之和 ${sum} 超过 1，同一度电被超分`, {
            owner,
            time: t,
            sum: sum.toString(),
          });
        }
      }
      // 全部 owner 份额总和上限
      let total = R_ZERO;
      for (const v of sums.values()) total = total.add(v);
      if (total.cmp(R_ONE) > 0) {
        this.bag.error('SHARE_TOTAL_OVER_ONE', `t=${t} 起的窗口里全车间分摊比例之和 ${total} 超过 1，存在重复归属`, {
          time: t,
          total: total.toString(),
        });
      }
    }
  }

  meterNames() {
    return this.atomsByMeter.keys();
  }

  // ---------- 底层：单表在 [from,to) 内的可证明用量 ----------
  queryMeter(meterName, window) {
    const entry = this.atomsByMeter.get(meterName);
    if (!entry) throw new Error(`模型中没有表 '${meterName}'`);
    const pieces = [];
    const covered = [];
    for (const atom of entry.atoms) {
      const cut = intersect(atom.window, window);
      if (!cut) continue;
      covered.push(cut);
      if (contains(window, atom.window)) {
        pieces.push({ ...atom, atomWindow: atom.window, usedWindow: atom.window, relation: 'inside' });
      } else {
        // 部分相交：没有更细读数时不能按时间比例拆，只能给 [0,atom] 的上下界
        const q = atom.quantity.exact
          ? Quantity.bounded(R_ZERO, atom.quantity.hi, `atom [${atom.window[0]},${atom.window[1]}) 被窗口 [${window[0]},${window[1]}) 截断，缺边界读数，不能按时间均摊`)
          : atom.quantity;
        pieces.push({ ...atom, atomWindow: atom.window, quantity: q, usedWindow: cut, relation: 'partial' });
      }
    }
    // 覆盖空洞：窗口内没有任何 atom 触及的时段，用量不可证（不能当作零耗电）
    for (const hole of coverageHoles(window, covered)) {
      pieces.push({
        id: `hole-${meterName}-${hole[0]}-${hole[1]}`,
        meter: meterName,
        window: hole,
        usedWindow: hole,
        relation: 'hole',
        quantity: Quantity.unknown(`窗口 [${hole[0]},${hole[1]}) 没有任何读数/报量覆盖，用量不可证`),
        kind: 'coverage-hole',
        sources: [],
      });
    }
    const total = pieces.reduce((acc, p) => acc.add(p.quantity), Quantity.zero());
    return { window, quantity: total, pieces };
  }

  // ---------- 表达式 DAG ----------
  evalStream(name, window = null) {
    const key = `${name}@${window ? window.join(',') : 'full'}`;
    if (this.memo.has(key)) return this.memo.get(key);
    const s = this.model.streams.find(x => x.name === name);
    if (!s) throw new Error(`模型中没有计量流 '${name}'`);
    let result;
    if (s.kind === 'usage') result = this._evalExpr(s.expr, window);
    else result = this._evalAllocation(s, window);
    this.memo.set(key, result);
    return result;
  }

  _evalExpr(node, window) {
    let result;
    switch (node.type) {
      case 'delta':
      case 'energy': {
        const full = this.queryMeter(node.meter, window ?? this._coverageOfMeter(node.meter));
        result = { ...full, kind: 'energy', meter: node.meter };
        break;
      }
      case 'ref': {
        result = this.evalStream(node.name, window);
        break;
      }
      case 'window': {
        // 显式窗口与外层查询窗取交集；不相交时用量为零（无 atom 可命中）
        const target = window ? intersect(node.window, window) : node.window;
        if (!target) {
          return { window: node.window, quantity: Quantity.zero(), pieces: [], kind: 'energy' };
        }
        result = this._evalExpr(node.expr, target);
        result = { ...result, window: node.window };
        break;
      }
      case 'add': {
        const a = this._evalExpr(node.a, window);
        const b = this._evalExpr(node.b, window);
        this._checkRuntimeOverlap(node, a, b);
        result = {
          window: window ?? unionWindow(a.window, b.window),
          quantity: a.quantity.add(b.quantity),
          pieces: [...(a.pieces ?? []), ...(b.pieces ?? [])],
          kind: 'energy',
          operands: [a, b],
        };
        break;
      }
      case 'sub': {
        const a = this._evalExpr(node.a, window);
        const b = this._evalExpr(node.b, window);
        // 减法允许被减量窗口落在减量内部（编译期已检查包含关系），不做重叠报错。
        // 证据片保留被减量全部原子，并对减量原子打 subtracted 标记；数量本身不翻号，由投影统一做带符号运算
        const subPieces = (b.pieces ?? []).map(p => ({ ...p, subtracted: true }));
        result = {
          window: window ?? a.window,
          quantity: a.quantity.sub(b.quantity),
          pieces: [...(a.pieces ?? []), ...subPieces],
          kind: 'energy',
          operands: [a, b],
        };
        break;
      }
      case 'power': {
        const inner = this._evalExpr(node.expr, node.window);
        result = this._computePower(node, inner);
        break;
      }
      default:
        throw new Error(`未实现的表达式节点 ${node.type}`);
    }
    return result;
  }

  _checkRuntimeOverlap(node, a, b) {
    const wa = a.window;
    const wb = b.window;
    if (wa && wb && intersect(wa, wb)) {
      // 编译期已对显式窗口报错；这里覆盖引用流在实际数据上的覆盖窗
      const sources = new Set([...(a.pieces ?? []), ...(b.pieces ?? [])].map(p => p.meter));
      if (sources.size === 1) {
        this.bag.error('RUNTIME_OVERLAP', `第 ${node.line} 行相加的两支在同一表上覆盖重叠时段，同一度电被重复归属`, {
          line: node.line,
          windows: [wa, wb],
        });
      }
    }
  }

  _computePower(node, inner) {
    const minutes = node.window[1] - node.window[0];
    if (minutes <= 0) {
      this.bag.error('ZERO_DURATION', `power 窗口 [${node.window[0]},${node.window[1]}) 时长非正`, { line: node.line });
    }
    if (!inner.quantity.exact) {
      this.bag.warning('POWER_UNCERTAIN', `power 窗口 [${node.window[0]},${node.window[1]}) 的用量只有上下界，功率只能给区间`, {
        line: node.line,
        window: node.window,
      });
    }
    const lo = inner.quantity.lo.div(Rational.fromNumber(minutes));
    const hi = inner.quantity.hi === null ? null : inner.quantity.hi.div(Rational.fromNumber(minutes));
    return {
      kind: 'power',
      window: node.window,
      minutes,
      perMinute: { lo, hi },
      kw: {
        lo: lo.mul(Rational.fromNumber(60)),
        hi: hi === null ? null : hi.mul(Rational.fromNumber(60)),
      },
      basedOn: inner,
    };
  }

  _coverageOfMeter(meterName) {
    const entry = this.atomsByMeter.get(meterName);
    const windows = entry.atoms.map(a => a.window);
    if (!windows.length) return [0, 0];
    return [Math.min(...windows.map(w => w[0])), Math.max(...windows.map(w => w[1]))];
  }

  // ---------- 车间分摊 ----------
  _evalAllocation(stream, window) {
    const source = this.evalStream(stream.source, window);
    const qWindow = window ?? source.window;
    // 分摊流按名称对应 owner（East -> east）；取该 owner 在各窗口的公开比例
    const owner = stream.name.toLowerCase();
    const items = this.projectSplit(source, qWindow, owner);
    const owned = items.filter(it => it.owner === owner);
    const unassigned = items.filter(it => it.owner === null);
    return {
      kind: 'allocation',
      name: stream.name,
      owner,
      table: stream.table,
      window: qWindow,
      source,
      items: owned,
      unassigned,
      quantity: owned.reduce((acc, it) => acc.add(it.quantity), Quantity.zero()),
    };
  }

  // 把一条用量流按 splitRules + 工位启停投影到指定 owner；其余 owner 与缺口进 unassigned，绝不均摊
  projectSplit(sourceResult, window, ownerFilter = null) {
    const items = new Map();
    const ensure = owner => {
      const key = owner ?? '__unassigned__';
      if (!items.has(key)) items.set(key, { owner, quantity: Quantity.zero(), exact: true, fragments: [] });
      return items.get(key);
    };
    const unassigned = ensure(null);

    for (const piece of sourceResult.pieces ?? []) {
      const cut = intersect(piece.window, window ?? piece.window);
      if (!cut) continue;
      const rulesHere = this.splitRules.filter(r => intersect(r.window, cut));
      if (!rulesHere.length) {
        unassigned.quantity = unassigned.quantity.add(this._fraction(piece, cut, R_ONE, 'no-split-rule'));
        unassigned.fragments.push({ window: cut, reason: '该时段没有任何公开分摊比例' });
        continue;
      }
      let coveredShare = R_ZERO; // 真正分给 ownerFilter（或无 filter 时所有运行工位）的份额
      for (const rule of rulesHere) {
        const sub = intersect(rule.window, cut);
        if (!sub) continue;
        const active = this._stationActive(rule.owner, sub);
        if (active === false) {
          unassigned.quantity = unassigned.quantity.add(this._fraction(piece, sub, rule.share, 'station-off'));
          unassigned.fragments.push({ window: sub, owner: rule.owner, reason: '工位处于停用时段，份额保留不归属' });
          continue;
        }
        if (ownerFilter !== null && rule.owner !== ownerFilter) continue; // 其它车间份额不计入本流
        coveredShare = coveredShare.add(rule.share);
        const target = ensure(rule.owner);
        const q = this._fraction(piece, sub, rule.share, active === null ? 'station-state-unknown' : 'split');
        target.quantity = target.quantity.add(q);
        target.exact = target.exact && q.exact;
        target.fragments.push({ window: sub, share: rule.share.toString(), sourceAtom: piece.id });
      }
      // 公开比例不足 1 的残余（无规则部分或工位停用之外的纯比例缺口），不自动均摊
      const totalShare = rulesHere.reduce((acc, r) => {
        const sub = intersect(r.window, cut);
        return sub ? acc.add(r.share) : acc;
      }, R_ZERO);
      if (ownerFilter === null && totalShare.cmp(R_ONE) < 0) {
        const residualShare = R_ONE.sub(totalShare);
        unassigned.quantity = unassigned.quantity.add(this._fraction(piece, cut, residualShare, 'share-gap'));
        unassigned.fragments.push({ window: cut, reason: `公开比例只覆盖 ${totalShare}，残余 ${residualShare} 无归属` });
      } else if (ownerFilter !== null && coveredShare.cmp(R_ONE) < 0) {
        // 单 owner 视角下未覆盖部分一律留作无归属（含其它 owner 的份额），不并入本车间
        const residualShare = R_ONE.sub(coveredShare);
        unassigned.quantity = unassigned.quantity.add(this._fraction(piece, cut, residualShare, 'not-this-owner'));
        unassigned.fragments.push({ window: cut, owner: ownerFilter, reason: `该 owner 可证份额 ${coveredShare}，其余 ${residualShare} 不归本车间` });
      }
    }
    return [...items.values()].filter(it => it.fragments.length > 0 || it.quantity.lo.cmp(R_ZERO) !== 0 || it.quantity.hi === null);
  }

  _stationActive(owner, window) {
    const st = this.stations.find(x => x.owner === owner);
    if (!st) return true; // 未登记工位视为运行
    const hits = st.windows.filter(w => intersect(w.window, window));
    if (!hits.length) return null; // 有工位台账但该时段无记录：状态未知
    return hits.every(w => w.active);
  }

  // 按 share 取一个 fragment 的量；截断/未知时保持上下界，share 是精确有理数
  // 按 share 取一个 fragment 的量；只有规则子窗完整包住 atom 才能精确乘份额，
  // 否则 atom 被规则/窗口边界截断且无更细读数，只能给 [0, share*atom.hi] 的界，禁止按时间均摊。
  _fraction(piece, subWindow, share, reason) {
    // whole：atom 原始窗口完整落在规则子窗内（atom ⊆ subWindow）且未被查询窗截断，份额可精确乘；
    // atom 被子窗/查询窗截断时缺边界读数，只能给界，禁止按时间均摊。
    const atomWindow = piece.atomWindow ?? piece.window;
    const whole =
      piece.relation === 'inside' &&
      atomWindow[0] >= subWindow[0] &&
      atomWindow[1] <= subWindow[1];
    let q;
    if (whole) {
      q = piece.quantity.mulRatio(share);
    } else {
      const hi = piece.quantity.hi === null ? null : piece.quantity.hi.mul(share);
      const lo = piece.quantity.exact ? R_ZERO : piece.quantity.lo.mul(share);
      q = new Quantity(lo, hi, hi === null ? EVIDENCE.UNKNOWN : EVIDENCE.BOUNDED, `边界截断（${reason}），缺读数不能按时间均摊`);
    }
    // 减量片：区间 [lo,hi] 取负变为 [-hi,-lo]
    return piece.subtracted
      ? new Quantity(q.hi === null ? q.lo.neg() : q.hi.neg(), q.lo.neg(), q.evidence, q.note)
      : q;
  }

  // ---------- 费率投影：输出每个费率格的量与金额，跨格给上下界 ----------
  projectTariffs(meterOrStreamResult, window = null) {
    const base = meterOrStreamResult;
    const qWindow = window ?? base.window;
    const out = [];
    for (const cell of this.tariffCells) {
      const cut = intersect(cell.window, qWindow);
      if (!cut) continue;
      let lo = R_ZERO;
      let hi = R_ZERO;
      let unknown = false;
      const exactFragments = [];
      const boundedFragments = [];
      for (const piece of base.pieces ?? []) {
        const pCut = intersect(piece.window, cut);
        if (!pCut) continue;
        const neg = piece.subtracted === true;
        if (contains(cut, piece.window) && piece.quantity.exact) {
          const v = neg ? piece.quantity.lo.neg() : piece.quantity.lo;
          lo = lo.add(v);
          hi = hi.add(v);
          exactFragments.push(piece);
        } else {
          if (piece.quantity.hi === null) {
            unknown = true;
          } else if (!neg) {
            // 加量截断：[0, atom.hi]
            hi = hi.add(piece.quantity.hi);
          } else {
            // 减量截断：[-atom.hi, 0]
            lo = lo.sub(piece.quantity.hi);
          }
          boundedFragments.push({ window: pCut, atom: piece.id, subtracted: neg });
        }
      }
      const quantity = unknown
        ? new Quantity(lo, null, EVIDENCE.UNKNOWN, '费率边界缺少读数，存在未知用量片')
        : lo.cmp(hi) === 0
          ? Quantity.exact(lo)
          : new Quantity(lo, hi, EVIDENCE.BOUNDED, '费率边界缺少读数，只能给可证明上下界');
      out.push({
        window: cut,
        rate: cell.rate,
        quantity,
        amount: {
          lo: lo.mul(cell.rate),
          hi: unknown ? null : hi.mul(cell.rate),
        },
        exactFragments: exactFragments.map(f => f.id),
        boundedFragments,
      });
    }
    return out;
  }

  // 汇总金额（跨格上下界相加；含未知格时上界为 +∞）
  tariffTotal(projection) {
    let lo = R_ZERO;
    let hi = R_ZERO;
    let unknown = false;
    for (const cell of projection) {
      lo = lo.add(cell.amount.lo);
      if (cell.amount.hi === null) unknown = true;
      else hi = hi.add(cell.amount.hi);
    }
    return { lo, hi: unknown ? null : hi };
  }
}

function unionWindow(a, b) {
  if (!a) return b;
  if (!b) return a;
  return [Math.min(a[0], b[0]), Math.max(a[1], b[1])];
}

// 查询窗减去已覆盖窗的并集，剩余即覆盖空洞
function coverageHoles(window, coveredWindows) {
  const merged = normalizeWindows(coveredWindows);
  const holes = [];
  let cursor = window[0];
  for (const w of merged) {
    if (w[0] > cursor) holes.push([cursor, Math.min(w[0], window[1])]);
    cursor = Math.max(cursor, w[1]);
    if (cursor >= window[1]) break;
  }
  if (cursor < window[1]) holes.push([cursor, window[1]]);
  return holes.filter(h => h[1] > h[0]);
}

export { splitAt, isEmpty };
