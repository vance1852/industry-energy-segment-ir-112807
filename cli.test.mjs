import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, cp, rm, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const run = (args, cwd = process.cwd()) =>
  spawnSync(process.execPath, ['cli.mjs', ...args], { cwd, encoding: 'utf8' });

test('report 在基线档退出码 0 且输出关账调整与待结建议', () => {
  const r = run(['report', 'fixtures']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ADJ-K7/);
  assert.match(r.stdout, /金额差/);
  assert.match(r.stdout, /K8.*ready/);
});

test('compile 只做编译期检查，输出计量点与计量流', () => {
  const r = run(['compile', 'fixtures']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /cumulative kWh modulo 1000/);
  assert.match(r.stdout, /allocation East/);
});

test('非法规程退出码 1 并打印重叠/类型诊断', () => {
  const r = run(['report', 'fixtures-overlap']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /OVERLAP_SUM/);
  assert.match(r.stdout, /TYPE_MISMATCH/);
});

test('资料被篡改后哈希校验失败，退出码 2', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workshop-cli-'));
  try {
    await cp('fixtures', dir, { recursive: true });
    await appendFile(join(dir, 'records.json'), '\n');
    const r = run(['report', dir]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /清单不符/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('manifest 子命令可在无清单目录生成 SHA-256，随后 report 可用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workshop-manifest-'));
  try {
    await cp('fixtures-power', dir, { recursive: true });
    await rm(join(dir, 'manifest.json'));
    const gen = run(['manifest', dir]);
    assert.equal(gen.status, 0);
    const report = run(['report', dir]);
    assert.equal(report.status, 0, report.stderr);
    assert.match(report.stdout, /PeakPower/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
