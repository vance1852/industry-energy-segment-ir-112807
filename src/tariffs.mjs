// 费率与分摊窗口的台账校验。窗口一律左闭右开。
// 费率窗口允许有空洞（该时段无费率，结算时标 unknown），但不允许重叠（重叠无法唯一归属）。
// 分摊比例允许只对部分时间有效；空洞不自动均摊，只保留可证明总量。

import { Rational } from './rational.mjs';
import { overlappingPairs } from './windows.mjs';

export function validateTariffs(tariffs, bag, context = 'tariffs') {
  const cells = tariffs.map(([from, to, rate], i) => ({
    index: i,
    window: [from, to],
    rate: Rational.fromNumber(rate),
  }));
  for (const c of cells) {
    if (!(c.window[0] < c.window[1])) {
      bag.error('BAD_TARIFF_WINDOW', `${context}[${c.index}] 费率窗口非法 [${c.window[0]},${c.window[1]})`, { window: c.window });
    }
  }
  for (const [a, b, cut] of overlappingPairs(cells.map(c => ({ name: `费率${c.index}`, window: c.window })))) {
    bag.error('TARIFF_OVERLAP', `费率窗口 ${a.name} 与 ${b.name} 在 [${cut[0]},${cut[1]}) 重叠，费率无法唯一归属`, {
      overlap: cut,
    });
  }
  return cells.sort((a, b) => a.window[0] - b.window[0]);
}

// split 记录形如 [from,to,owner,share]；stations 形如 { owner, windows:[[from,to,active?]] }
export function normalizeSplit(split, bag, context = 'split') {
  const rules = split.map(([from, to, owner, share], i) => {
    const r = Rational.fromNumber(share);
    if (r.cmp(Rational.fromNumber(0)) < 0 || r.cmp(Rational.fromNumber(1)) > 0) {
      bag.error('BAD_SHARE', `${context}[${i}] 的分摊比例 ${r} 超出 [0,1]`, { owner, share: r.toString() });
    }
    return { index: i, window: [from, to], owner, share: r };
  });
  // 同一 owner 的窗口不允许重叠（归属不唯一）；不同 owner 同窗共摊是合法的（比例之和另查）
  for (const [a, b, cut] of overlappingPairs(rules.map(r => ({ name: `分摊${r.index}(${r.owner})`, window: r.window, owner: r.owner })))) {
    if (a.owner === b.owner) {
      bag.error('SPLIT_OVERLAP', `车间 ${a.owner} 的分摊窗口 ${a.name} 与 ${b.name} 在 [${cut[0]},${cut[1]}) 重叠，归属不唯一`, {
        owner: a.owner,
        overlap: cut,
      });
    }
  }
  return rules.sort((a, b) => a.window[0] - b.window[0]);
}

// 同一时间窗内同一 owner 的比例之和（>1 即把同一度电分给了超过 100% 的车间）
export function shareSumsAt(rules, point) {
  const sums = new Map();
  for (const r of rules) {
    if (r.window[0] <= point && point < r.window[1]) {
      sums.set(r.owner, (sums.get(r.owner) ?? Rational.fromNumber(0)).add(r.share));
    }
  }
  return sums;
}

export function validateStationWindows(stations, bag) {
  const out = [];
  for (const st of stations ?? []) {
    const windows = (st.windows ?? []).map(w => ({ window: [w[0], w[1]], active: w[2] !== false }));
    out.push({ owner: st.owner, windows });
    for (const w of windows) {
      if (!(w.window[0] < w.window[1])) {
        bag.error('BAD_STATION_WINDOW', `工位 '${st.owner}' 的启停窗口非法 [${w.window[0]},${w.window[1]})`, { window: w.window });
      }
    }
  }
  return out;
}
