// 补抄与关账纪律：
//   - confirmed 的已结算记录是不可变事实，任何重算只能产生独立 adjustment，原记录原样保留
//   - 调整必须能指到来源（哪条 late/observed 变更、影响哪个费率格、哪个车间项）
//   - 独立窗口（与变更证据无时间相交）继续可结，不被补抄牵连
//   - 证据仍不足的窗口给出缺口清单，而不是均匀拆给两个班组

import { Rational } from './rational.mjs';
import { intersect } from './windows.mjs';

export function settle(evaluator, bag) {
  const issued = evaluator.records.issued ?? [];
  const changes = evaluator.readingChanges;
  const adjustments = [];
  const proposals = [];
  const locked = [];

  for (const entry of issued) {
    if (entry.confirmed === true) {
      locked.push(entry);
      const adj = buildAdjustment(entry, evaluator, changes, bag);
      if (adj) adjustments.push(adj);
      continue;
    }
    proposals.push(buildProposal(entry, evaluator, bag));
  }

  return {
    locked,
    adjustments,
    proposals,
    readingChanges: changes,
    evidenceGaps: collectGaps(evaluator),
  };
}

function touchedWindows(changes, evaluator) {
  // 受补抄影响的时间窗：变更读数所在 atom 的覆盖窗
  const touched = [];
  for (const change of changes) {
    for (const { atoms } of evaluator.atomsByMeter.values()) {
      for (const atom of atoms) {
        if (atom.sources?.some(s => s === change.source || s.startsWith(`${change.source}:`))) {
          touched.push({ change: change.source, window: atom.window, atom: atom.id });
        }
      }
    }
  }
  return touched;
}

function buildAdjustment(entry, evaluator, changes, bag) {
  const meterName = entry.meter;
  const recomputed = evaluator.queryMeter(meterName, entry.span);
  const touched = touchedWindows(changes, evaluator).filter(t => intersect(t.window, entry.span));
  if (!touched.length) return null; // 与补抄证据无时间相交，独立窗口不受影响

  const oldUsage = Rational.fromNumber(entry.usage);
  const q = recomputed.quantity;
  const delta = {
    lo: q.lo.sub(oldUsage),
    hi: q.hi === null ? null : q.hi.sub(oldUsage),
  };
  const determinable = delta.hi !== null && delta.lo.cmp(delta.hi) === 0;

  // 按当时费率规则找出受影响的费率格
  const projection = evaluator.tariffCells
    .map(cell => {
      const cut = intersect(cell.window, entry.span);
      if (!cut) return null;
      return { window: cut, rate: cell.rate };
    })
    .filter(Boolean);

  const affectedOwners = evaluator.splitRules
    .filter(r => intersect(r.window, entry.span))
    .map(r => ({ owner: r.owner, window: intersect(r.window, entry.span) }));

  if (!determinable) {
    bag.warning('ADJUSTMENT_UNCERTAIN', `已结算单 ${entry.id} 的补抄差额仍有未闭合读数，只能给差额上下界`, {
      id: entry.id,
      span: entry.span,
    });
  }

  return {
    id: `ADJ-${entry.id}`,
    against: entry.id,
    kind: 'post-close-adjustment',
    originalImmutable: true,
    span: entry.span,
    meter: meterName,
    owner: entry.owner ?? null,
    oldUsage: oldUsage.toJSON(),
    recomputed: q.toJSON(),
    usageDelta: {
      lo: delta.lo.toJSON(),
      hi: delta.hi === null ? { infinity: true } : delta.hi.toJSON(),
      exact: determinable,
    },
    oldAmount: entry.amount !== undefined ? Rational.fromNumber(entry.amount).toJSON() : null,
    amountDelta: determinable
      ? delta.lo.mul(Rational.fromNumber(entry.rate ?? 0)).toJSON()
      : { lo: delta.lo.mul(Rational.fromNumber(entry.rate ?? 0)).toJSON(), hi: { infinity: true } },
    tariffWindows: projection,
    affectedOwners,
    evidence: touched,
    reason: `补抄来源 ${touched.map(t => t.change).join(', ')} 落在已结算窗口内，按当时费率 ${entry.rate ?? '?'} 重算`,
  };
}

function buildProposal(entry, evaluator, bag) {
  const meterName = entry.meter;
  const result = evaluator.queryMeter(meterName, entry.span);
  const tariff = evaluator.projectTariffs(result, entry.span);
  const total = evaluator.tariffTotal(tariff);
  const settleable = total.hi !== null;
  if (!settleable) {
    bag.warning('CANNOT_SETTLE', `待结单 ${entry.id ?? entry.span.join('-')} 窗口 [${entry.span[0]},${entry.span[1]}) 含未知用量片，证据不足不能结算`, {
      span: entry.span,
    });
  }
  return {
    id: entry.id ?? `P-${entry.span[0]}-${entry.span[1]}`,
    state: settleable ? 'ready' : 'insufficient-evidence',
    span: entry.span,
    meter: meterName,
    quantity: result.quantity.toJSON(),
    tariff: tariff.map(cell => ({
      window: cell.window,
      rate: cell.rate.toJSON(),
      quantity: cell.quantity.toJSON(),
      amountLo: cell.amount.lo.toJSON(),
      amountHi: cell.amount.hi === null ? { infinity: true } : cell.amount.hi.toJSON(),
      boundedFragments: cell.boundedFragments,
    })),
    amount: {
      lo: total.lo.toJSON(),
      hi: total.hi === null ? { infinity: true } : total.hi.toJSON(),
    },
    pieces: result.pieces.map(p => ({ id: p.id, window: p.window, kind: p.kind, evidence: p.quantity.evidence, sources: p.sources })),
  };
}

function collectGaps(evaluator) {
  const gaps = [];
  for (const [meter, entry] of evaluator.atomsByMeter) {
    for (const atom of entry.atoms) {
      if (!atom.quantity.finite || !atom.quantity.exact) {
        gaps.push({
          meter,
          window: atom.window,
          kind: atom.kind,
          evidence: atom.quantity.evidence,
          note: atom.quantity.note,
          sources: atom.sources,
        });
      }
    }
  }
  return gaps;
}
