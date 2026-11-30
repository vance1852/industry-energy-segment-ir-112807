// 已换算用量的统一表示：一个数量由可证明下界 lo、上界 hi、是否精确 exact、证据状态组成。
// 证据不足时 lo/hi 构成可证明的不确定范围，绝不伪造中点或按时间均匀拆分。

import { Rational, R_ZERO, R_ONE, rMax, rMin, rSum } from './rational.mjs';

export const EVIDENCE = Object.freeze({
  EXACT: 'exact', // 有完整读数链，用量精确
  BOUNDED: 'bounded', // 只能证明区间 [lo,hi]
  UNKNOWN: 'unknown', // 无任何读数依据，lo=0,hi=+inf
});

function inf() {
  return null; // null 表示正无穷，仅用于 hi
}

export class Quantity {
  constructor(lo, hi, evidence, note = null) {
    if (!(lo instanceof Rational)) throw new TypeError('lo 必须是 Rational');
    if (hi !== null && !(hi instanceof Rational)) throw new TypeError('hi 必须是 Rational 或 null(+∞)');
    if (hi !== null && lo.cmp(hi) > 0) throw new RangeError(`用量下界超过上界: ${lo} > ${hi}`);
    this.lo = lo;
    this.hi = hi;
    this.evidence = evidence;
    this.note = note;
  }

  static exact(value) {
    const v = value instanceof Rational ? value : Rational.fromNumber(value);
    return new Quantity(v, v, EVIDENCE.EXACT);
  }
  static bounded(lo, hi, note = '读数不足，仅能证明上下界') {
    return new Quantity(Rational.fromNumber(lo), Rational.fromNumber(hi), EVIDENCE.BOUNDED, note);
  }
  static unknown(note = '窗口内无任何读数依据') {
    return new Quantity(R_ZERO, null, EVIDENCE.UNKNOWN, note);
  }
  static zero() {
    return Quantity.exact(R_ZERO);
  }

  get exact() {
    return this.evidence === EVIDENCE.EXACT;
  }
  get finite() {
    return this.hi !== null;
  }

  add(o) {
    const lo = this.lo.add(o.lo);
    if (this.hi === null || o.hi === null) {
      return new Quantity(lo, null, EVIDENCE.UNKNOWN, joinNote(this, o));
    }
    const hi = this.hi.add(o.hi);
    const evidence = this.exact && o.exact ? EVIDENCE.EXACT : EVIDENCE.BOUNDED;
    return new Quantity(lo, hi, evidence, evidence === EVIDENCE.EXACT ? null : joinNote(this, o));
  }

  sub(o) {
    const lo = this.lo.sub(o.finite ? o.hi : o.lo);
    const hi = this.finite ? this.hi.sub(o.lo) : null;
    const evidence = this.exact && o.exact ? EVIDENCE.EXACT : EVIDENCE.BOUNDED;
    return new Quantity(lo, hi, evidence, evidence === EVIDENCE.EXACT ? null : joinNote(this, o));
  }

  neg() {
    return new Quantity(
      this.lo.neg(),
      this.hi === null ? null : this.hi.neg(),
      this.evidence,
      this.note,
    );
  }

  mulRatio(r) {
    const lo = this.lo.mul(r);
    const hi = this.hi === null ? null : this.hi.mul(r);
    return new Quantity(lo, hi, this.evidence, this.note);
  }

  toJSON() {
    return {
      lo: this.lo.toJSON(),
      hi: this.hi === null ? { infinity: true } : this.hi.toJSON(),
      evidence: this.evidence,
      note: this.note,
    };
  }
}

function joinNote(a, b) {
  return [a.note, b.note].filter(Boolean).join('；') || null;
}

// 区间代数：[aLo,aHi]+[bLo,bHi]=[aLo+bLo,aHi+bHi]；减法 [aLo-bHi,aHi-bLo]
export function qSum(quantities) {
  return quantities.reduce((acc, q) => acc.add(q), Quantity.zero());
}
export { rMax, rMin, rSum, R_ONE };
