import { join } from 'node:path';
import { Type } from 'typebox';
import { defineTool, getAgentDir, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
// Pi reloads .ts helpers; native .mjs imports otherwise keep stale code across /reload.
import { Vault, MODES } from './vault.ts';
import { privatePrompt, privateSelect, privateConfirm } from './private-ui.ts';
import { Redactor } from './redact.ts';
import { CREDENTIAL_NAME, referenceFor, scanReferences } from './references.ts';

// Pi replaces extension instances on session changes and reload. Transfer only the unlocked
// vault object through process memory, never the passphrase or a file. Consume it on start.
const handoffKey = Symbol.for('pi-private-credentials.vault-handoff');
const processState = process as typeof process & { [handoffKey]?: Map<string, Vault> };
const handoffs = processState[handoffKey] ??= new Map<string, Vault>();

export default function (pi: ExtensionAPI) {
  const dir = join(getAgentDir(), 'private-credentials');
  let vault = new Vault(dir);
  const redactor = new Redactor();
  const privateCalls = new Set<string>();
  const lock = () => {
    vault.lock();
    handoffs.get(dir)?.lock();
    handoffs.delete(dir);
    redactor.clear();
  };
  pi.on('session_start', async (event, ctx) => {
    const retained = handoffs.get(dir);
    handoffs.delete(dir);
    if (retained) {
      if (ctx.mode === 'tui' && event.reason !== 'startup') vault = retained;
      else retained.lock();
    }
    if (ctx.mode !== 'tui' || vault.unlocked) return;
    try {
      if (await vault.exists()) await unlock(ctx);
    } catch {
      ctx.ui.notify('Could not unlock the credential vault. Retry with /credentials unlock.', 'warning');
    }
  });
  pi.on('session_shutdown', async event => {
    const reason = event?.reason;
    const switching = reason === 'new' || reason === 'resume' || reason === 'fork';
    let retain = false;
    try {
      retain = vault.unlocked && (reason === 'reload' || switching && (await vault.read()).referenceMode === 'yolo');
    } catch { /* A vault we can no longer read must not stay unlocked. */ }
    if (retain) {
      handoffs.get(dir)?.lock();
      handoffs.set(dir, vault);
      redactor.clear();
    } else lock();
  });

  pi.on('tool_execution_update', event => {
    if (!privateCalls.has(event.toolCallId)) return;
    // Pi shares the partial result object with the TUI. Replace its contents in place.
    const partial = event.partialResult;
    for (const key of Object.keys(partial)) {
      if (key !== 'isError' || typeof partial.isError !== 'boolean') Reflect.deleteProperty(partial, key);
    }
    Reflect.set(partial, 'content', []);
    Reflect.set(partial, 'details', {});
  });
  pi.on('tool_execution_end', event => { privateCalls.delete(event.toolCallId); });
  pi.on('agent_end', () => { privateCalls.clear(); });
  pi.on('tool_result', event => {
    if (privateCalls.has(event.toolCallId)) return {
      ...result(event.isError ? 'The credential-bearing tool failed. Output withheld.' : 'The credential-bearing tool completed. Output withheld.'),
      details: {},
    };
    if (!redactor.values.size) return;
    return {
      content: event.content.map(block => block.type === 'text' ? { ...block, text: redactor.text(block.text) } : block),
      details: redactor.json(event.details),
      structuredContent: redactor.json(event.structuredContent),
    };
  });

  async function unlock(ctx: ExtensionContext, signal?: AbortSignal) {
    if (vault.unlocked) return true;
    const existing = await vault.exists();
    while (!signal?.aborted) {
      const entry = await privatePrompt(ctx, existing ? 'Unlock encrypted credential bank\nYour master passphrase is never stored.' : 'Create vault: choose a master passphrase (12+ characters)\nYour master passphrase is never stored.',
        (existing ? ['Master passphrase'] : ['Master passphrase', 'Repeat master passphrase']).map(label => ({ label, hidden: true, temporary: true })),
        false, signal, existing ? 'Unlock vault' : 'Create vault');
      if (!entry) return false;
      try {
        if (signal?.aborted) return false;
        if (!existing) {
          const error = entry.values[0].length < 12 ? 'New master passphrase must be at least 12 characters.' :
            entry.values[0] !== entry.values[1] ? 'Master passphrases did not match.' : undefined;
          if (error) {
            ctx.ui.notify(`${error} Please try again.`, 'warning');
            continue;
          }
        }
        await vault.unlock(entry.values[0]);
        return true;
      } finally { entry.values.fill(''); }
    }
    return false;
  }

  pi.registerTool(defineTool({
    name: 'credential_reference',
    label: 'Credential reference',
    description: 'Get a placeholder for a named secret, never the secret itself. Use the returned reference as an entire string argument in a direct tool call, including nested fields and arrays. The vault access mode controls confirmation; missing secrets are entered privately in the local TUI. Use temporary:true for one-time codes. Do not put references in shell commands or scripts or pass them through tool orchestrators. Never ask for secrets in chat.',
    exposure: 'model-only',
    promptSnippet: 'Place credential references in direct structured tool arguments; private entry and approval happen locally.',
    promptGuidelines: ['To use a saved secret, call credential_reference and pass its placeholder as the entire value of a direct tool argument. Do not ask for a secret in chat, route it through shell, scripts, or codemode, or inspect the filled value afterward.'],
    parameters: Type.Object({
      name: Type.String({ pattern: CREDENTIAL_NAME.source, maxLength: 64, description: 'Nonsecret credential name agreed with the user, e.g. staging-api-key' }),
      temporary: Type.Optional(Type.Boolean({ description: 'Never save or reuse the value; prompt every time' })),
    }, { additionalProperties: false }),
    async execute(_id, params, _signal, _update, ctx) {
      if (ctx.mode !== 'tui') return { ...result('Credential references require interactive Pi TUI.'), isError: true };
      try { return result(referenceFor(params.name, params.temporary === true)); }
      catch { return { ...result('Invalid credential name.'), isError: true }; }
    },
  }));

  pi.on('tool_call', async (event, ctx) => {
    const block = (reason: string) => ({ block: true, reason });
    let scanned: ReturnType<typeof scanReferences>;
    try { scanned = scanReferences(event.input); }
    catch (error) { return block(error instanceof Error ? error.message : 'Invalid credential references.'); }
    if (!scanned.requests.size) return;
    if (ctx.mode !== 'tui') return block('Credential references require an interactive Pi terminal.');
    // Pi relays nested progress to the caller before extensions can suppress it.
    if (event.parentToolCallId || ['bash', 'codemode', 'credential_reference'].includes(event.toolName))
      return block('Use credential references in direct, structured tool arguments, not shell commands or tool orchestrators.');
    const values = new Map<string, string>();
    const signal = ctx.signal;
    const cancelled = () => block('Credential access cancelled. The receiving tool was not run.');
    try {
      if (signal?.aborted) return cancelled();
      const reusable = [...scanned.requests.values()].some(entry => !entry.temporary);
      if (reusable && !vault.unlocked && await vault.exists() && !await unlock(ctx, signal)) return cancelled();
      const data = reusable && vault.unlocked ? await vault.read() : undefined;
      const saved = data?.credentials ?? [];
      const missing = [];
      const names = [];
      for (const [token, request] of scanned.requests) {
        const found = !request.temporary && saved.find(entry => entry.name === request.name);
        if (found) { values.set(token, found.value); names.push(request.name); }
        else missing.push({ token, ...request });
      }
      if (names.length && (data?.referenceMode ?? 'ask') === 'ask') {
        const choice = await privateSelect(ctx, `Use saved credential${names.length === 1 ? '' : 's'}?\n${names.join(', ')}`, ['Cancel', 'Allow'], { signal });
        if (choice !== 'Allow' || signal?.aborted) return cancelled();
      }
      if (missing.length) {
        const entry = await privatePrompt(ctx, 'Enter credentials privately',
          missing.map(item => ({ label: item.name, hidden: true, temporary: item.temporary })),
          missing.some(item => !item.temporary), signal, 'Use credentials');
        if (!entry) return cancelled();
        missing.forEach((item, index) => values.set(item.token, entry.values[index]));
        entry.values.fill('');
        if (entry.remember) {
          if (!await unlock(ctx, signal) || signal?.aborted) return cancelled();
          await vault.saveCredentials(missing.filter(item => !item.temporary).map(({ name, token }) => ({ name, value: values.get(token)! })));
        }
      }
      if (signal?.aborted) return cancelled();
      for (const value of values.values()) redactor.remember(value);
      scanned.apply(values);
      privateCalls.add(event.toolCallId);
    } catch {
      return block('Credential release failed. Check vault access or the master passphrase in the local terminal.');
    } finally { values.clear(); }
  });

  pi.registerCommand('credentials', {
    description: 'Manage the encrypted vault, or use /credentials add NAME, unlock, or lock',
    handler: async (args, ctx) => {
      if (ctx.mode !== 'tui') { ctx.ui.notify('Use an interactive Pi terminal for credentials.', 'error'); return; }
      const command = args.trim();
      if (command === 'lock') { lock(); ctx.ui.notify('Vault locked.', 'info'); return; }
      try {
        if (command === 'unlock') {
          if (await unlock(ctx)) ctx.ui.notify('Vault unlocked.', 'info');
          return;
        }
        if (/^add(?:\s|$)/.test(command)) {
          const name = command.slice(3).trim();
          if (!CREDENTIAL_NAME.test(name) || /\s/.test(name)) { ctx.ui.notify('Usage: /credentials add NAME (lowercase letters, digits, dot, underscore or dash).', 'warning'); return; }
          if (!await unlock(ctx)) return;
          const entry = await privatePrompt(ctx, 'Save or replace named credential', [{ label: name, hidden: true, temporary: false }], false, undefined, 'Save credential');
          if (!entry) return;
          try { await vault.saveCredentials([{ name, value: entry.values[0] }]); }
          finally { entry.values.fill(''); }
          ctx.ui.notify(`Saved credential: ${name}`, 'info');
          return;
        }
        const action = await privateSelect(ctx, 'Manage encrypted vault', ['Access mode', 'Manage saved entries', 'Lock']);
        if (!action) return;
        if (action === 'Lock') { lock(); return; }
        if (!await unlock(ctx)) return;
        if (action === 'Access mode') {
          const choices = ['ask — confirm each saved credential access (default)', 'session — unlock once per session', 'yolo — unlock once per Pi launch'];
          const choice = await privateSelect(ctx, 'Named credential access mode\nSession and yolo let prompts use saved credentials without further confirmation.', choices);
          if (!choice) return;
          const mode = MODES[choices.indexOf(choice)];
          await vault.mutate(data => { data.referenceMode = mode; });
          ctx.ui.notify(`Saved credential access: ${mode}`, 'info');
          return;
        }
        const entries = (await vault.read()).credentials ?? [];
        if (!entries.length) { ctx.ui.notify('Vault unlocked. No remembered entries yet.', 'info'); return; }
        const choice = await privateSelect(ctx, 'Choose a saved entry to forget (secret values are never displayed)', entries.map(entry => entry.name));
        if (!choice) return;
        if (await privateConfirm(ctx, 'Forget this saved entry?', 'Deletes it from the vault, not backups.')) {
          await vault.mutate(data => { data.credentials = (data.credentials ?? []).filter(entry => entry.name !== choice); });
          ctx.ui.notify('Saved entry deleted.', 'info');
        }
      } catch {
        ctx.ui.notify('Credential bank operation failed. Check the master passphrase, vault permissions, and whether another Pi session is writing.', 'error');
      }
    },
  });
}

function result(text: string) { return { content: [{ type: 'text' as const, text }], details: undefined }; }
