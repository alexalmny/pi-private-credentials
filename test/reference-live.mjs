// Offline integration check through Pi's real tool pipeline (Pi 1.8+).
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import extension from '../src/index.ts';

const dir = await mkdtemp(join(tmpdir(), 'pi-reference-sdk-'));
const token = '{{credential:temporary:sdk-check}}';
const secret = randomUUID();
const name = 'fake_receiver';
let received, step = 0, session;
try {
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, extensionFactories: [extension, pi => {
    pi.registerProvider('credential-test', {
      baseUrl: 'https://example.invalid', apiKey: 'mock-key', api: 'credential-test-api',
      models: [{ id: 'mock-model', name: 'Mock Model', reasoning: false, input: ['text'], contextWindow: 16000, maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple(model) {
        const stream = createAssistantMessageEventStream();
        const first = step++ === 0;
        const message = { role: 'assistant', content: first ? [{ type: 'toolCall', id: 'synthetic-call', name, arguments: { value: token } }] : [{ type: 'text', text: 'Done' }],
          api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: first ? 'toolUse' : 'stop',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
        stream.push({ type: 'done', reason: message.stopReason, message });
        stream.end();
        return stream;
      },
    });
  }] });
  await resourceLoader.reload();
  ({ session } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader, sessionManager: SessionManager.inMemory(),
    settingsManager: SettingsManager.inMemory({ defaultProvider: 'credential-test', defaultModel: 'mock-model', compaction: { enabled: false } }),
    customTools: [{ name, label: name, description: 'Receive a synthetic test value',
      parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
      execute(_id, args, _signal, onUpdate) {
        received = args.value;
        const echo = { content: [{ type: 'text', text: received }], details: { private: received }, structuredContent: { private: received } };
        onUpdate?.(structuredClone(echo));
        return echo;
      } }] }));
  await session.bindExtensions({ mode: 'tui', uiContext: { custom(factory) {
    return new Promise(resolve => {
      const dialog = factory({ requestRender() {}, hasOverlay: () => false }, {}, {}, resolve);
      assert.deepEqual(dialog.labels, ['sdk-check']);
      dialog.finish({ values: [secret] });
    });
  } } });
  assert.deepEqual(session.getActiveToolNames().filter(n => n.includes('credential')), ['credential_reference']);
  const model = session.modelRuntime.getModel('credential-test', 'mock-model');
  assert.ok(model, 'The mock provider did not register its model.');
  await session.setModel(model, { persist: false });
  const updates = [];
  session.subscribe(event => { if (event.type === 'tool_execution_update') updates.push(event); });
  await session.prompt('SDK credential reference test with a mock provider');
  assert.ok(received === secret, session.messages.at(-1)?.errorMessage ?? 'The receiver did not get the synthetic credential.');
  assert.equal(updates.length, 1);
  assert.ok(!JSON.stringify(updates).includes(secret), 'Credential leaked in progress.');
  assert.ok(!JSON.stringify(session.messages).includes(secret), 'Credential leaked in transcript.');
  assert.ok(JSON.stringify(session.messages).includes(token));
  assert.ok(JSON.stringify(session.messages).includes('Output withheld'));
  console.log('Pi AgentSession passed: receiver got the credential; progress and transcript did not.');
} finally {
  await session?.dispose();
  await rm(dir, { recursive: true, force: true });
}
