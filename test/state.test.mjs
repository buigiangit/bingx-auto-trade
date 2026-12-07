import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { StateFile } from '../src/state.mjs';

test('state is written durably and a second writer cannot take the same lock', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bingx-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'trader.json');
  assert.equal(StateFile.read(path), null);
  assert.equal(existsSync(`${path}.lock`), false);
  const file = new StateFile(path);
  try {
    assert.throws(() => new StateFile(path), /đang khóa/);
    file.write({ intent: 'awaiting' });
    assert.deepEqual(StateFile.read(path), { intent: 'awaiting' });
    file.write({ intent: 'protected' });
  } finally {
    file.close();
  }
  const reopened = new StateFile(path);
  try {
    assert.deepEqual(reopened.read(), { intent: 'protected' });
  } finally {
    reopened.close();
  }
});

test('malformed state is reported without silently reinitializing', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bingx-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'trader.json');
  writeFileSync(path, 'null', 'utf8');
  assert.throws(() => StateFile.read(path), /không hợp lệ/);
});
