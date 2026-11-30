// 有理数：全部计量运算使用 bigint 分数，避免浮点误差，保证复跑结果逐字节可复现。
// 约定 d 恒为正整数；零统一规约为 0n/1n。

function gcd(a, b) {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b) [a, b] = [b, a % b];
  return a;
}

export class Rational {
  constructor(n, d = 1n) {
    if (typeof n !== 'bigint' || typeof d !== 'bigint') {
      throw new TypeError('Rational 只能由 bigint 构造');
    }
    if (d === 0n) throw new RangeError('有理数分母不能为零');
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    if (n === 0n) d = 1n;
    else {
      const g = gcd(n, d);
      n /= g;
      d /= g;
    }
    this.n = n;
    this.d = d;
  }

  static of(n, d = 1n) {
    return new Rational(BigInt(n), BigInt(d));
  }

  static fromString(text) {
    const s = String(text).trim();
    const m = /^([+-]?\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(s);
    if (!m) throw new Error(`无法把 ${text} 解析为有理数`);
    const sign = m[1].startsWith('-') ? -1n : 1n;
    const intPart = BigInt(m[1].replace(/[+-]/, ''));
    const frac = m[2] ?? '';
    let exp = m[3] ? BigInt(m[3]) : 0n;
    let n = intPart * 10n ** BigInt(frac.length) + BigInt(frac || '0');
    let d = 10n ** BigInt(frac.length);
    if (exp >= 0n) n *= 10n ** exp;
    else d *= 10n ** (-exp);
    return new Rational(sign * n, d);
  }

  static fromNumber(x) {
    if (typeof x === 'number') return Rational.fromString(String(x));
    if (x instanceof Rational) return x;
    if (typeof x === 'bigint') return new Rational(x);
    if (Array.isArray(x) && x.length === 2) {
      return new Rational(BigInt(x[0]), BigInt(x[1]));
    }
    throw new TypeError(`不支持的有理数量值: ${String(x)}`);
  }

  add(o) {
    return new Rational(this.n * o.d + o.n * this.d, this.d * o.d);
  }
  sub(o) {
    return new Rational(this.n * o.d - o.n * this.d, this.d * o.d);
  }
  mul(o) {
    return new Rational(this.n * o.n, this.d * o.d);
  }
  div(o) {
    if (o.n === 0n) throw new RangeError('有理数除零');
    return new Rational(this.n * o.d, this.d * o.n);
  }
  neg() {
    return new Rational(-this.n, this.d);
  }
  cmp(o) {
    const l = this.n * o.d;
    const r = o.n * this.d;
    return l < r ? -1 : l > r ? 1 : 0;
  }
  equals(o) {
    return this.n === o.n && this.d === o.d;
  }
  toNumber() {
    return Number(this.n) / Number(this.d);
  }
  // 固定 6 位小数，超出部分截断标注，供人工查看；精确值始终保留在 n/d。
  toFixed(digits = 6) {
    const scale = 10n ** BigInt(digits);
    const whole = this.n / this.d;
    const frac = ((this.n < 0n ? -this.n : this.n) * scale) / this.d;
    const sign = this.n < 0n && (whole !== 0n || frac !== 0n) ? '-' : '';
    return `${sign}${whole}.${String(frac).padStart(digits, '0')}`;
  }
  toString() {
    return this.d === 1n ? String(this.n) : `${this.n}/${this.d}`;
  }
  toJSON() {
    return { frac: [this.n.toString(), this.d.toString()], decimal: this.toFixed() };
  }
}

export const R_ZERO = new Rational(0n);
export const R_ONE = new Rational(1n);

export function rMin(a, b) {
  return a.cmp(b) < 0 ? a : b;
}
export function rMax(a, b) {
  return a.cmp(b) > 0 ? a : b;
}
export function rSum(values) {
  return values.reduce((acc, v) => acc.add(v), R_ZERO);
}
