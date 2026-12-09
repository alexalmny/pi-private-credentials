import test from 'node:test';
import assert from 'node:assert/strict';
import extension from '../src/index.ts';
import { Vault } from '../src/vault.ts';

function setup(t, entries, { existing = false, failure } = {}) {
  const attempts = [];
  const notifications = [];
  const dialogs = [];
  t.mock.method(Vault.prototype, 'exists', async () => existing);
  t.mock.method(Vault.prototype, 'unlock', async value => {
    attempts.push(value);
    if (failure) throw failure;
  });
  t.mock.method(Vault.prototype, 'read', async () => ({ accounts: [] }));
  let command;
  extension({
    on() {}, registerTool() {},
    registerCommand(_name, definition) { command = definition.handler; },
  });
  const ctx = { mode: 'tui', ui: {
    notify(message, level) { notifications.push({ message, level }); },
    custom(factory) {
      return new Promise(resolve => {
        const dialog = factory({ hasOverlay: () => false, requestRender() {} }, {}, {}, resolve);
        if (!dialog.inputs) { dialog.finish('Unlock / manage saved entries'); return; }
        assert.ok(dialog.inputs.every(input => input.hidden));
        assert.equal(dialog.allowRemember, false);
        dialogs.push(dialog);
        assert.ok(entries.length, 'unexpected additional prompt');
        const values = entries.shift();
        dialog.finish(values ? { values, remember: false } : undefined);
      });
    },
  } };
  return { run: () => command('', ctx), attempts, notifications, dialogs };
}

test('short and mismatched new passphrases warn and retry, then continue successfully', async t => {
  const short = ['short', 'short'];
  const mismatch = ['long-enough-passphrase', 'different-passphrase'];
  const valid = ['123456789012', '123456789012'];
  const state = setup(t, [short, mismatch, valid]);
  await state.run();
  assert.equal(state.dialogs.length, 3);
  assert.deepEqual(state.attempts, ['123456789012']);
  assert.match(state.notifications[0].message, /at least 12 characters.*try again/);
  assert.match(state.notifications[1].message, /did not match.*try again/);
  assert.ok(state.notifications.slice(0, 2).every(item => item.level === 'warning'));
  assert.match(state.notifications[2].message, /Vault unlocked/);
  for (const values of [short, mismatch, valid]) assert.deepEqual(values, ['', '']);
});

test('Cancel after invalid input stops retrying without an error or unlock attempt', async t => {
  const state = setup(t, [['short', 'short'], undefined]);
  await state.run();
  assert.equal(state.dialogs.length, 2);
  assert.deepEqual(state.attempts, []);
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0].level, 'warning');
});

test('existing vaults do not acquire new passphrase requirements', async t => {
  const state = setup(t, [['old']], { existing: true });
  await state.run();
  assert.deepEqual(state.attempts, ['old']);
  assert.equal(state.dialogs[0].inputs.length, 1);
  assert.match(state.notifications[0].message, /Vault unlocked/);
});

test('real vault failures still exit rather than retrying indefinitely', async t => {
  const values = ['valid-passphrase', 'valid-passphrase'];
  const state = setup(t, [values], { failure: new Error('Vault permissions') });
  await state.run();
  assert.equal(state.dialogs.length, 1);
  assert.equal(state.notifications[0].level, 'error');
  assert.deepEqual(values, ['', '']);
});
