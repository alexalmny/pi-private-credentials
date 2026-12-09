import test from 'node:test';
import assert from 'node:assert/strict';
import { validateToolArguments } from '@earendil-works/pi-ai';
import extension from '../src/index.ts';
import { Vault } from '../src/vault.ts';
import { referenceFor, scanReferences } from '../src/references.ts';

const token = referenceFor('test-key', false);
const otp = referenceFor('test-otp', true);
const secret = 'example-private-value';
const temporary = 'example-one-time-value';

function setup(t, answer, { hasVault = false, saved = [], referenceMode } = {}) {
  const handlers = new Map(), tools = new Map(), commands = new Map(), dialogs = [];
  const data = { referenceMode, credentials: saved };
  const exists = t.mock.method(Vault.prototype, 'exists', async () => hasVault);
  const unlock = t.mock.method(Vault.prototype, 'unlock', async function () { this.key = Buffer.alloc(32); });
  t.mock.method(Vault.prototype, 'read', async () => data);
  t.mock.method(Vault.prototype, 'mutate', async update => update(data));
  const write = t.mock.method(Vault.prototype, 'saveCredentials', async () => {});
  const bind = () => extension({ on: handlers.set.bind(handlers), registerTool: tool => tools.set(tool.name, tool), registerCommand: commands.set.bind(commands) });
  bind();
  const ctx = { mode: 'tui', ui: { notify() {}, custom(factory) {
    return new Promise(resolve => {
      const dialog = factory({ hasOverlay: () => false, requestRender() {} }, {}, {}, resolve);
      dialogs.push(dialog);
      dialog.finish(answer(dialog));
    });
  } } };
  const call = (input, event = {}, context = ctx) => handlers.get('tool_call')({ toolName: 'example_fill', toolCallId: 'target-call', input, ...event }, context);
  return { handlers, tools, commands, ctx, dialogs, call, exists, unlock, write, bind, data };
}

test('direct call fills validated nested arguments, not transcript arguments, and suppresses direct output', async t => {
  const state = setup(t, () => ({ values: [temporary] }));
  const output = await state.tools.get('credential_reference').execute('ref', { name: 'test-otp', temporary: true }, null, null, state.ctx);
  assert.equal(output.content[0].text, otp);
  const original = { type: 'toolCall', id: 'target-call', name: 'example_fill', arguments: { fields: [{ value: otp }, { value: otp }] } };
  const input = validateToolArguments({ name: original.name, parameters: { type: 'object' } }, original);
  assert.equal(await state.call(input), undefined);
  assert.deepEqual(input.fields, [{ value: temporary }, { value: temporary }]);
  assert.deepEqual(original.arguments.fields, [{ value: otp }, { value: otp }]);
  assert.equal(state.exists.mock.callCount(), 0);
  assert.equal(state.dialogs.length, 1);
  assert.equal(state.dialogs[0].inputs.length, 1);
  assert.equal(state.dialogs[0].inputs[0].hidden, true);
  assert.equal(state.dialogs[0].allowRemember, false);
  const partialResult = { content: [{ type: 'text', text: temporary }], details: { secret: temporary }, structuredContent: { leaked: temporary } };
  state.handlers.get('tool_execution_update')({ toolCallId: original.id, partialResult });
  assert.deepEqual(partialResult, { content: [], details: {} });
  const result = state.handlers.get('tool_result')({ toolCallId: original.id, content: [{ type: 'image', data: temporary }], isError: true });
  assert.deepEqual(result, { content: [{ type: 'text', text: 'The credential-bearing tool failed. Output withheld.' }], details: {} });
  state.handlers.get('tool_execution_end')({ toolCallId: original.id });
  assert.match(state.handlers.get('tool_result')({ toolCallId: 'other', content: [{ type: 'text', text: temporary }] }).content[0].text, /redacted/);
});

test('ask confirms by saved name only; mixed entry saves only reusable values', async t => {
  const newRef = referenceFor('new-key', false);
  const entries = [secret, temporary];
  const state = setup(t, dialog => {
    if (!dialog.inputs) return 'Allow';
    if (dialog.labels[0] === 'Master passphrase') return { values: ['long-enough-passphrase'] };
    return { values: dialog.labels[0] === 'new-key' ? entries : [temporary], remember: true };
  }, { hasVault: true, saved: [{ name: 'test-key', value: secret }] });
  const first = { first: token, second: newRef, third: otp };
  assert.equal(await state.call(first), undefined);
  assert.deepEqual(first, { first: secret, second: secret, third: temporary });
  assert.deepEqual(entries, ['', '']);
  assert.deepEqual(state.write.mock.calls[0].arguments[0], [{ name: 'new-key', value: secret }]);
  const second = { value: token };
  assert.equal(await state.call(second), undefined);
  assert.equal(second.value, secret);
  const approvals = state.dialogs.filter(dialog => !dialog.inputs);
  assert.equal(approvals.length, 2);
  assert.ok(approvals.every(dialog => dialog.title === 'Use saved credential?\ntest-key'));
});

for (const referenceMode of ['session', 'yolo']) {
  test(`${referenceMode} prompts only for master passphrase at its configured lifetime boundary`, async t => {
    const state = setup(t, dialog => {
      assert.deepEqual(dialog.labels, ['Master passphrase']);
      return { values: ['long-enough-passphrase'] };
    }, { hasVault: true, referenceMode, saved: [{ name: 'test-key', value: secret }] });
    const start = reason => state.handlers.get('session_start')({ reason }, state.ctx);
    const stop = reason => state.handlers.get('session_shutdown')({ reason });
    const check = async toolName => {
      const args = { value: token };
      assert.equal(await state.call(args, { toolName }), undefined);
      assert.equal(args.value, secret);
    };
    await start('startup');
    await check('example_fill');
    await check('example_other');
    assert.equal(state.unlock.mock.callCount(), 1);
    await stop('reload'); state.bind(); await start('reload');
    assert.equal(state.unlock.mock.callCount(), 1);
    await stop('new'); state.bind(); await start('new');
    await check('example_other');
    assert.equal(state.unlock.mock.callCount(), referenceMode === 'session' ? 2 : 1);
    await state.commands.get('credentials').handler('lock', state.ctx);
    await check('example_fill');
    assert.equal(state.unlock.mock.callCount(), referenceMode === 'session' ? 3 : 2);
    await stop('quit'); state.bind(); await start('startup');
    await check('example_fill');
    assert.equal(state.unlock.mock.callCount(), referenceMode === 'session' ? 4 : 3);
    await stop('quit');
  });
}

test('add stores a named value privately and sets the vault access mode', async t => {
  const values = [secret];
  const state = setup(t, dialog => {
    if (dialog.inputs) return { values: dialog.labels[0] === 'test-key' ? values : ['long-enough-passphrase'] };
    return dialog.title === 'Manage encrypted vault' ? 'Access mode' : 'yolo — unlock once per Pi launch';
  }, { hasVault: true });
  const command = state.commands.get('credentials');
  await command.handler('add test-key', state.ctx);
  assert.deepEqual(state.write.mock.calls[0].arguments[0], [{ name: 'test-key', value: secret }]);
  assert.deepEqual(values, ['']);
  await command.handler('', state.ctx);
  assert.equal(state.data.referenceMode, 'yolo');
  await state.handlers.get('session_shutdown')({ reason: 'quit' });
});

test('cancellation and unsupported destinations fail closed before revealing or reading anything', async t => {
  const state = setup(t, dialog => dialog.inputs ? { values: ['long-enough-passphrase'] } : 'Cancel',
    { hasVault: true, saved: [{ name: 'test-key', value: secret }] });
  for (const [input, event, context] of [
    [{ value: token }, {}, state.ctx],
    [{ value: token }, { parentToolCallId: 'parent' }, state.ctx],
    [{ command: token }, { toolName: 'bash' }, state.ctx],
    [{ value: token }, {}, { mode: 'rpc' }],
    [{ value: `embedded ${token}` }, {}, state.ctx],
    [{ [token]: 'key' }, {}, state.ctx],
  ]) {
    const before = structuredClone(input);
    assert.equal((await state.call(input, event, context)).block, true);
    assert.deepEqual(input, before);
  }
  assert.equal(state.dialogs.length, 2); // master passphrase and named access, both for the first call only
  assert.equal(state.exists.mock.callCount(), 2);
  assert.equal(await state.call({ value: 'ordinary text' }), undefined);
});

test('substitution is nonrecursive and rejects missing values atomically', () => {
  const input = { arg: token, nested: [otp] };
  const scanned = scanReferences(input);
  assert.throws(() => scanned.apply(new Map([[token, otp]])), /changed/);
  assert.deepEqual(input, { arg: token, nested: [otp] });
  scanned.apply(new Map([[token, otp], [otp, temporary]]));
  assert.deepEqual(input, { arg: otp, nested: [temporary] });
  assert.throws(() => scanReferences({ value: `${token}\n` }), /entire string/);
});
