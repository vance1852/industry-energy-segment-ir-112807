import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';

test('测量档含回卷、换表和在费率边界补抄', async () => {
  const { records } = await readInput();
  assert.equal(records.events[0].kind, 'rollover');
  assert.notEqual(records.events[1].old, records.events[1].new);
  assert.equal(records.late[1].time, records.tariffs[1][0]);
  assert.equal(records.late[2].replaces.count, records.observed[1].count);
  assert.equal(records.issued[0].confirmed, true);
});
