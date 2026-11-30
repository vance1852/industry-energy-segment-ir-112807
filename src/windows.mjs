// 时间窗代数：全部窗口为左闭右开的整数分钟区间 [from, to)，与交换约定一致。
// 这里的判断结果用于回答：哪些窗口可以相加、哪些因重叠会让同一度电被重复归属。

export function isWindow(w) {
  return (
    Array.isArray(w) &&
    w.length === 2 &&
    Number.isInteger(w[0]) &&
    Number.isInteger(w[1]) &&
    w[0] <= w[1]
  );
}

export function assertWindow(w) {
  if (!isWindow(w)) throw new Error(`非法时间窗 ${JSON.stringify(w)}（要求左闭右开 [from,to) 且 from<=to）`);
  return w;
}

export const W_EMPTY = null;

export function lo(w) {
  return w[0];
}
export function hi(w) {
  return w[1];
}
export function duration(w) {
  return w ? w[1] - w[0] : 0;
}
export function isEmpty(w) {
  return w === null || w[0] === w[1];
}
export function equals(a, b) {
  if (a === null || b === null) return a === b;
  return a[0] === b[0] && a[1] === b[1];
}

export function intersect(a, b) {
  if (!a || !b) return null;
  const l = Math.max(a[0], b[0]);
  const r = Math.min(a[1], b[1]);
  return l < r ? [l, r] : null;
}

export function overlaps(a, b) {
  return intersect(a, b) !== null;
}

// a 是否完全包含 b（空窗视为被包含）
export function contains(a, b) {
  if (!b) return true;
  if (!a) return false;
  return a[0] <= b[0] && b[1] <= a[1];
}

// 相邻（b 紧接 a 之后，或反过来），左闭右开下 [a,b)+[b,c) 可直接相加
export function abuts(a, b) {
  if (!a || !b) return false;
  return a[1] === b[0] || b[1] === a[0];
}

// 可加判定：不重叠即可相加（相邻会合并为一个窗口；有空洞时调用方需自己保留空洞信息）
export function addable(a, b) {
  return !overlaps(a, b);
}

// 差集 a - b，返回 0..2 个互不相交窗口
export function subtract(a, b) {
  if (!a) return [];
  const cut = intersect(a, b);
  if (!cut) return [a];
  const out = [];
  if (a[0] < cut[0]) out.push([a[0], cut[0]]);
  if (cut[1] < a[1]) out.push([cut[1], a[1]]);
  return out;
}

// 把若干可能重叠的窗口归一化为互不相交且按起点排序的窗口
export function normalize(windows) {
  const valid = windows.filter(w => w && w[1] > w[0]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const w of valid) {
    const last = merged[merged.length - 1];
    if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
    else merged.push([w[0], w[1]]);
  }
  return merged;
}

// 找出一组窗口里互相重叠的对（重复归属检测的底层原语）
export function overlappingPairs(windows) {
  const sorted = [...windows].sort((a, b) => a.window[0] - b.window[0]);
  const pairs = [];
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      if (sorted[j].window[0] >= sorted[i].window[1]) break;
      if (overlaps(sorted[i].window, sorted[j].window)) {
        pairs.push([sorted[i], sorted[j], intersect(sorted[i].window, sorted[j].window)]);
      }
    }
  }
  return pairs;
}

// 在切分点 cuts 处切窗口，返回若干互不相交子窗（cuts 可以落在窗口外，自动忽略）
export function splitAt(window, cuts) {
  if (!window) return [];
  const points = [...new Set(cuts.filter(t => t > window[0] && t < window[1]))].sort((a, b) => a - b);
  const pieces = [];
  let cursor = window[0];
  for (const t of points) {
    pieces.push([cursor, t]);
    cursor = t;
  }
  pieces.push([cursor, window[1]]);
  return pieces.filter(w => w[1] > w[0]);
}

// 窗口并集，用于表述一条计量流实际覆盖的时间范围
export function union(windows) {
  return normalize(windows);
}
