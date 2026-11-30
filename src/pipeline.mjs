// 顶层流水线：源声明 -> 编译 -> 求值 -> 结算，一次跑完全部可复算结论。
import { compileProgram } from './compiler.mjs';
import { DiagnosticBag } from './diagnostics.mjs';
import { Evaluator } from './evaluator.mjs';
import { settle } from './settlement.mjs';

export function runPipeline(source, records) {
  const compiled = compileProgram(source);
  const runtimeBag = new DiagnosticBag();
  let evaluator = null;
  let settlement = null;

  if (compiled.ok) {
    evaluator = new Evaluator(compiled, records, runtimeBag);
    settlement = settle(evaluator, runtimeBag);
  }

  const diagnostics = [...compiled.diagnostics.items, ...runtimeBag.items];
  return {
    ok: compiled.ok && !runtimeBag.hasErrors,
    diagnostics,
    model: compiled.ok ? compiled.model : null,
    evaluator,
    settlement,
  };
}

// 便于外部只取某个计量流的结论
export function evaluateStream(source, records, streamName, window = null) {
  const run = runPipeline(source, records);
  if (!run.ok) return run;
  return { ...run, result: run.evaluator.evalStream(streamName, window) };
}
