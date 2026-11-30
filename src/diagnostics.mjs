// 结构化诊断：编译期与运行期问题统一收集，不在中途抛异常丢弃其余证据。
export const SEVERITY = Object.freeze({
  ERROR: 'error',
  WARNING: 'warning',
  INFO: 'info',
});

export class DiagnosticBag {
  constructor() {
    this.items = [];
  }

  add(severity, code, message, detail = {}) {
    this.items.push(Object.freeze({ severity, code, message, detail }));
  }
  error(code, message, detail) {
    this.add(SEVERITY.ERROR, code, message, detail);
  }
  warning(code, message, detail) {
    this.add(SEVERITY.WARNING, code, message, detail);
  }
  info(code, message, detail) {
    this.add(SEVERITY.INFO, code, message, detail);
  }

  get hasErrors() {
    return this.items.some(d => d.severity === SEVERITY.ERROR);
  }
  errors() {
    return this.items.filter(d => d.severity === SEVERITY.ERROR);
  }
  byCode(code) {
    return this.items.filter(d => d.code === code);
  }
  toJSON() {
    return this.items;
  }
}
