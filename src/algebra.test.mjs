import test from 'node:test';
import assert from 'node:assert/strict';
import { Rational, R_ONE } from '../src/rational.mjs';
import { intersect, overlaps, subtract, normalize, overlappingPairs, splitAt, contains } from '../src/windows.mjs';

test('有理数全程分数运算，无浮点误差', () => {
  const third = Rational.of(1, 3);
  const sum = third.add(third).add(third);
  assert.ok(sum.equals(R_ONE));
  const ten = Rational.fromString('0.1').mul(Rational.fromNumber(10));
  assert.ok(ten.equals(R_ONE));
  assert.equal(Rational.fromString('1.25').toString(), '5/4');
  assert.throws(() => Rational.of(1, 0), /分母/);
});

test('左闭右开窗口：相邻可加、重叠不可加、差集与切分', () => {
  assert.ok(overlaps([0, 10], [10, 20]) === false);
  assert.deepEqual(intersect([0, 10], [10, 20]), null);
  assert.ok(overlaps([0, 10], [5, 15]));
  assert.deepEqual(subtract([0, 20], [5, 10]), [[0, 5], [10, 20]]);
  assert.deepEqual(normalize([[0, 5], [3, 8], [10, 12]]), [[0, 8], [10, 12]]);
  assert.deepEqual(splitAt([0, 10], [3, 7]), [[0, 3], [3, 7], [7, 10]]);
  assert.ok(contains([0, 10], [2, 8]));
  assert.equal(contains([0, 10], [8, 12]), false);
});

test('overlappingPairs 标出重复归属时段', () => {
  const pairs = overlappingPairs([
    { name: 'x', window: [0, 10] },
    { name: 'y', window: [5, 15] },
    { name: 'z', window: [20, 25] },
  ]);
  assert.equal(pairs.length, 1);
  assert.deepEqual(pairs[0][2], [5, 10]);
});
