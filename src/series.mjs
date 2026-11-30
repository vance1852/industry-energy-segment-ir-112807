// 观测序列合成与原子计量片（atom）构建。
//
// 处理三类原始事实：
//   observed  原始小表读数（累计：读取瞬间的 count；区间：整段 span 的已换算 value）
//   events    rollover（计数回卷，不是 reset）/ replace（换表，新表自带 start 底数）
//   late      月内补抄：带 replaces 的表示纠正原读数，其余是新增读数（可能落在费率边界上）
//
// 关键纪律：
//   - 不同 serial 的两个累计读数绝不直接求差；换表点之前用旧表、之后用新表 start 底数
//   - 缺读数或换表无记录时，该段只能给 [0,+∞) 的未知片，绝不把新表底数算成负耗电
//   - 每个 atom 都带来源，供后续调整回查

import { Rational } from './rational.mjs';
import { Quantity, EVIDENCE } from './quantities.mjs';
import { overlaps } from './windows.mjs';

let seqCounter = 0;
const nextId = prefix => `${prefix}${(++seqCounter).toString(36)}`;

function asR(x) {
  return x instanceof Rational ? x : Rational.fromNumber(x);
}

// 应用补抄，输出替换/新增后的读数表与可追溯变更清单
export function mergeLateReadings(observed, late) {
  const readings = observed.map((o, i) => ({ ...o, sources: [`observed[${i}]`], superseded: false }));
  // 补抄只带 serial，按原始读数建立 serial -> meter 映射
  const serialMeter = new Map();
  for (const o of observed) {
    if (o.serial && o.meter && !serialMeter.has(o.serial)) serialMeter.set(o.serial, o.meter);
  }
  const changes = [];
  for (let i = 0; i < late.length; i++) {
    const entry = late[i];
    const sourceId = `late[${i}]`;
    const meterOf = entry.meter ?? serialMeter.get(entry.serial) ?? null;
    if (entry.replaces) {
      const idx = readings.findIndex(
        r => r.meter && r.serial === entry.serial && r.time === entry.replaces.time && r.superseded === false,
      );
      if (idx < 0) {
        changes.push({ source: sourceId, effect: 'rejected', reason: `找不到 serial=${entry.serial} time=${entry.replaces.time} 的现行读数` });
        continue;
      }
      const old = readings[idx];
      readings[idx] = {
        ...old,
        count: entry.count,
        sources: [...old.sources, sourceId],
        replacedFrom: { time: old.time, count: old.count, sources: old.sources },
      };
      changes.push({
        source: sourceId,
        effect: 'replaced',
        meter: old.meter,
        serial: entry.serial,
        time: entry.time,
        from: old.count,
        to: entry.count,
      });
    } else {
      // 新增读数（常落在换表点或费率边界）；同一 serial+time 已有读数时视为补抄纠正
      const conflictIdx = readings.findIndex(r => r.serial === entry.serial && r.time === entry.time);
      if (conflictIdx >= 0) {
        const old = readings[conflictIdx];
        readings[conflictIdx] = {
          ...old,
          count: entry.count,
          meter: old.meter ?? meterOf,
          sources: [...old.sources, sourceId],
          replacedFrom: { time: old.time, count: old.count, sources: old.sources },
        };
        changes.push({
          source: sourceId,
          effect: 'replaced',
          serial: entry.serial,
          time: entry.time,
          from: old.count,
          to: entry.count,
        });
      } else {
        readings.push({
          meter: meterOf,
          serial: entry.serial,
          time: entry.time,
          count: entry.count,
          sources: [sourceId],
          late: true,
        });
        changes.push({ source: sourceId, effect: 'added', serial: entry.serial, time: entry.time, count: entry.count });
      }
    }
  }
  return { readings, changes };
}

function rolloverMods(events, serial) {
  return events
    .filter(e => e.kind === 'rollover' && e.serial === serial)
    .map(e => ({ window: e.window, source: e }));
}

function replaceAt(events, oldSerial, newSerial) {
  return events.find(e => e.kind === 'replace' && e.old === oldSerial && e.new === newSerial);
}

// 同 serial 相邻两次读数求差；有回卷事件时按 modulo 补回整圈计数
function makeCumulativeAtom(meterName, serial, window, fromCount, toCount, wraps, modulo, sources) {
  const from = asR(fromCount);
  const to = asR(toCount);
  let delta = to.sub(from);
  if (modulo !== null && wraps > 0) {
    delta = delta.add(Rational.fromNumber(modulo * wraps));
  } else if (modulo === null && delta.cmp(Rational.fromNumber(0)) < 0) {
    return {
      id: nextId('atom-'),
      meter: meterName,
      window,
      quantity: Quantity.unknown(`读数由 ${fromCount} 变为 ${toCount} 且无回卷/换表事件，疑似未登记的换表或回卷`),
      kind: 'cumulative-unresolved',
      serial,
      sources,
    };
  }
  if (delta.cmp(Rational.fromNumber(0)) < 0) {
    return {
      id: nextId('atom-'),
      meter: meterName,
      window,
      quantity: Quantity.unknown(`计数差为负（${fromCount}->${toCount}），回卷次数与 modulo 不足以解释`),
      kind: 'cumulative-unresolved',
      serial,
      sources,
    };
  }
  return {
    id: nextId('atom-'),
    meter: meterName,
    window,
    quantity: Quantity.exact(delta),
    kind: 'cumulative-delta',
    serial,
    wraps,
    sources,
  };
}

// 区间表：每条报量本身就是一个已换算 atom；重叠报量是重复归属
function buildIntervalAtoms(meterName, intervalRecords, bag) {
  const atoms = intervalRecords.map((r, i) => ({
    id: nextId('atom-'),
    meter: meterName,
    window: r.span,
    quantity: Quantity.exact(asR(r.value)),
    kind: 'interval-report',
    sources: [`observed.interval[${i}]`],
  }));
  for (let i = 0; i < atoms.length; i++) {
    for (let j = i + 1; j < atoms.length; j++) {
      if (overlaps(atoms[i].window, atoms[j].window)) {
        bag.error('INTERVAL_OVERLAP', `区间表 ${meterName} 的两笔报量时段重叠，同一度电被重复上报`, {
          meter: meterName,
          windows: [atoms[i].window, atoms[j].window],
        });
      }
    }
  }
  return atoms;
}

export function buildAtoms(model, records, bag) {
  const { readings, changes } = mergeLateReadings(records.observed ?? [], records.late ?? []);
  const events = records.events ?? [];
  const result = new Map();

  for (const meter of model.meters) {
    if (meter.mode === 'cumulative') {
      const mine = readings.filter(r => r.meter === meter.name);
      const serials = [...new Set(mine.map(r => r.serial))].sort();
      // 回卷次数需要在闭包内可见，改造 buildCumulativeAtoms 接收 modulo
      const atoms = buildCumulativeAtomsWithModulo(meter, mine, serials, events, bag);
      result.set(meter.name, { meter: meter.name, mode: 'cumulative', serials, atoms });
    } else {
      const intervalRecords = (records.observed ?? []).filter(r => r.meter === meter.name && Array.isArray(r.span));
      const atoms = buildIntervalAtoms(meter.name, intervalRecords, bag);
      result.set(meter.name, { meter: meter.name, mode: 'interval', atoms });
    }
  }
  return { atomsByMeter: result, readingChanges: changes, readings };
}

// 包装：把 meter.modulo 传入 atom 构建
function buildCumulativeAtomsWithModulo(meter, readings, serials, events, bag) {
  const atoms = [];
  const sorted = [...readings].sort((a, b) => a.time - b.time || a.serial.localeCompare(b.serial));

  for (const serial of serials) {
    const mine = sorted.filter(r => r.serial === serial).sort((a, b) => a.time - b.time);
    const mods = rolloverMods(events, serial);
    for (let i = 1; i < mine.length; i++) {
      const prev = mine[i - 1];
      const cur = mine[i];
      if (cur.time === prev.time) {
        bag.error('DUP_READING', `表 ${meter.name} serial ${serial} 在 t=${cur.time} 有两个不同读数`, {
          meter: meter.name,
          serial,
          time: cur.time,
        });
        continue;
      }
      const wraps = mods.filter(m => m.window[0] >= prev.time && m.window[1] <= cur.time).length;
      atoms.push(
        makeCumulativeAtom(meter.name, serial, [prev.time, cur.time], prev.count, cur.count, wraps, meter.modulo, [
          ...prev.sources,
          ...cur.sources,
        ]),
      );
    }
  }

  const bySerial = new Map(serials.map(s => [s, sorted.filter(r => r.serial === s)]));
  for (let i = 0; i < serials.length - 1; i++) {
    const oldS = serials[i];
    const newS = serials[i + 1];
    const oldLast = bySerial.get(oldS).at(-1);
    const newFirst = bySerial.get(newS)[0];
    const rep = replaceAt(events, oldS, newS);
    if (!rep) {
      atoms.push({
        id: nextId('atom-'),
        meter: meter.name,
        window: [oldLast.time, newFirst.time],
        quantity: Quantity.unknown(`serial 由 ${oldS} 变为 ${newS}，但没有换表事件，跨表读数不能求差`),
        kind: 'cumulative-gap',
        serials: [oldS, newS],
        sources: [...oldLast.sources, ...newFirst.sources],
      });
      continue;
    }
    if (rep.at > oldLast.time) {
      atoms.push({
        id: nextId('atom-'),
        meter: meter.name,
        window: [oldLast.time, rep.at],
        quantity: Quantity.unknown(`换表时刻 t=${rep.at} 缺少旧表 ${oldS} 读数，旧表末段用量不可证`),
        kind: 'cumulative-gap',
        serials: [oldS],
        sources: oldLast.sources,
      });
    } else if (rep.at < oldLast.time) {
      bag.warning('REPLACE_ORDER', `换表事件 t=${rep.at} 早于旧表 ${oldS} 末读数 t=${oldLast.time}`, { meter: meter.name });
    }
    if (newFirst.time > rep.at) {
      const delta = asR(newFirst.count).sub(asR(rep.start));
      if (delta.cmp(Rational.fromNumber(0)) < 0) {
        bag.error('NEGATIVE_DELTA', `新表 ${newS} 首读数 ${newFirst.count} 小于换表底数 start=${rep.start}`, {
          meter: meter.name,
          serial: newS,
        });
        atoms.push({
          id: nextId('atom-'),
          meter: meter.name,
          window: [rep.at, newFirst.time],
          quantity: Quantity.unknown('新表读数小于安装底数，证据冲突'),
          kind: 'cumulative-gap',
          serials: [newS],
          sources: newFirst.sources,
        });
      } else {
        atoms.push({
          id: nextId('atom-'),
          meter: meter.name,
          window: [rep.at, newFirst.time],
          quantity: Quantity.exact(delta),
          kind: 'cumulative-delta',
          serial: newS,
          sources: [...newFirst.sources, `replace:${oldS}->${newS}`],
        });
      }
    }
  }
  return atoms;
}

export { EVIDENCE };
