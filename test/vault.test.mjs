import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat, chmod, rm, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vault } from '../src/vault.ts';
import { windowsPrivate } from '../src/permissions.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
const windows = process.platform === 'win32';
async function grantEveryone(path) {
  await run('icacls.exe', [path, '/grant', '*S-1-1-0:(R)'], { windowsHide: true });
}
async function revokeEveryone(path) {
  await run('icacls.exe', [path, '/remove:g', '*S-1-1-0'], { windowsHide: true });
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-vault-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return new Vault(join(dir, 'vault'));
}
const master = 'test-only long master passphrase';

test('encrypted roundtrip; plaintext and names are absent; restrictive permissions', async t => {
  const vault = await fixture(t);
  await vault.unlock(master);
  await vault.saveCredentials([{ name: 'private-user', value: 'test-password' }]);
  const text = await readFile(vault.file, 'utf8');
  for (const secret of ['private-user', 'test-password', master]) assert.ok(!text.includes(secret));
  if (windows) {
    await windowsPrivate(vault.dir);
    await windowsPrivate(vault.file);
  } else {
    assert.equal((await stat(vault.file)).mode & 0o777, 0o600);
    assert.equal((await stat(vault.dir)).mode & 0o777, 0o700);
  }
  vault.lock();
  await assert.rejects(vault.read(), /locked/);
  await vault.unlock(master);
  assert.equal((await vault.read()).credentials[0].value, 'test-password');
  await vault.saveCredentials([{ name: 'private-user', value: 'replacement' }]);
  assert.equal((await vault.read()).credentials.length, 1);
  assert.equal((await vault.read()).credentials[0].value, 'replacement');
});

test('named credentials share the existing encrypted vault and replace by name', async t => {
  const vault = await fixture(t);
  await vault.unlock(master);
  // An older writer may have stored extra authenticated properties. Do not lose or apply them.
  const extra = { mode: 'yolo', saved: [{ value: 'older-value' }] };
  await vault.mutate(data => Object.assign(data, extra));
  assert.equal((await vault.read()).referenceMode, undefined);
  await vault.mutate(data => { data.referenceMode = 'yolo'; });
  await assert.rejects(vault.mutate(data => { data.referenceMode = 'invalid'; }), /Invalid vault data/);
  await vault.saveCredentials([{ name: 'synthetic-key', value: 'synthetic-first-value' }]);
  await vault.saveCredentials([{ name: 'synthetic-key', value: 'synthetic-replacement-value' }]);
  await assert.rejects(vault.saveCredentials([{ name: '../invalid', value: 'not-written' }]), /Invalid credential name/);
  const text = await readFile(vault.file, 'utf8');
  for (const secret of ['synthetic-key', 'synthetic-first-value', 'synthetic-replacement-value']) assert.ok(!text.includes(secret));
  vault.lock();
  await vault.unlock(master);
  const data = await vault.read();
  assert.deepEqual(data.credentials, [{ name: 'synthetic-key', value: 'synthetic-replacement-value' }]);
  assert.deepEqual(data.saved, extra.saved);
  assert.equal(data.referenceMode, 'yolo');
  assert.equal(data.mode, extra.mode);
});

test('Windows ACL checks ignore incompatible modules exported by a parent shell', { skip: !windows }, async t => {
  const vault = await fixture(t);
  const modules = join(vault.dir, '..', 'modules');
  const module = join(modules, 'Microsoft.PowerShell.Security');
  await mkdir(module, { recursive: true });
  await writeFile(join(module, 'Microsoft.PowerShell.Security.psd1'), "@{ RootModule = 'broken.psm1'; ModuleVersion = '99.0'; FunctionsToExport = @('Get-Acl') }");
  await writeFile(join(module, 'broken.psm1'), "function Get-Acl { throw 'Incompatible parent module loaded' }; Export-ModuleMember -Function Get-Acl");
  const original = process.env.PSModulePath;
  try {
    process.env.PSModulePath = modules;
    await vault.unlock(master);
    await vault.saveCredentials([{ name: 'user', value: 'synthetic-secret' }]);
    assert.equal((await vault.read()).credentials[0].value, 'synthetic-secret');
  } finally {
    if (original === undefined) delete process.env.PSModulePath;
    else process.env.PSModulePath = original;
  }
});

test('existing unsafe directories are refused, not silently repaired', async t => {
  const vault = await fixture(t);
  await mkdir(vault.dir, { mode: 0o700 });
  if (windows) await grantEveryone(vault.dir);
  else await chmod(vault.dir, 0o755);
  await assert.rejects(vault.unlock(master), /permissions|0700/);
  await assert.rejects(vault.unlock(master), /permissions|0700/);
});

test('private directories support literal Unicode paths and refuse directory links', async t => {
  const vault = await fixture(t);
  const literal = new Vault(join(vault.dir, "café ' $literal [vault]"));
  await literal.unlock(master);
  await literal.saveCredentials([{ name: 'user', value: 'synthetic-secret' }]);
  assert.equal((await literal.read()).credentials[0].value, 'synthetic-secret');
  const link = join(vault.dir, 'linked-vault');
  await symlink(literal.dir, link, windows ? 'junction' : 'dir');
  await assert.rejects(new Vault(link).unlock(master), /link/);
});

test('wrong passphrase and authenticated ciphertext tampering fail without overwriting', async t => {
  const vault = await fixture(t);
  await vault.unlock(master);
  await vault.saveCredentials([{ name: 'user', value: 'secret' }]);
  const original = await readFile(vault.file, 'utf8');
  await assert.rejects(vault.unlock('wrong password'), /Wrong master/);
  assert.equal(await readFile(vault.file, 'utf8'), original);
  const changed = JSON.parse(original);
  const body = Buffer.from(changed.body, 'base64'); body[0] ^= 1; changed.body = body.toString('base64');
  await writeFile(vault.file, JSON.stringify(changed));
  await assert.rejects(vault.unlock(master), /Wrong master/);
});

test('fresh salt/nonces, strong master requirement, persistent approval setting', async t => {
  const vault = await fixture(t);
  await assert.rejects(vault.unlock('short'), /12 characters/);
  await vault.unlock(master);
  await vault.mutate(data => { data.referenceMode = 'session'; });
  const first = JSON.parse(await readFile(vault.file, 'utf8'));
  await vault.mutate(data => { data.referenceMode = 'yolo'; });
  const second = JSON.parse(await readFile(vault.file, 'utf8'));
  assert.notEqual(first.iv, second.iv);
  vault.lock(); await vault.unlock(master);
  assert.equal((await vault.read()).referenceMode, 'yolo');
});

test('two writers merge fresh data; lock blocks writes; permissions and symlinks refused', async t => {
  const vault = await fixture(t);
  await vault.unlock(master);
  await vault.saveCredentials([{ name: 'first', value: 'secret' }]);
  const other = new Vault(vault.dir); await other.unlock(master);
  await other.saveCredentials([{ name: 'second', value: 'secret' }]);
  await vault.saveCredentials([{ name: 'third', value: 'secret' }]);
  assert.equal((await vault.read()).credentials.length, 3);
  const lock = join(vault.dir, 'write.lock'); await mkdir(lock);
  await assert.rejects(vault.saveCredentials([{ name: 'fourth', value: 'secret' }]), /busy/);
  await rm(lock, { recursive: true });
  if (windows) {
    await grantEveryone(vault.file);
    await assert.rejects(vault.read(), /permissions/);
    await revokeEveryone(vault.file);
    await grantEveryone(vault.dir);
    await assert.rejects(other.unlock(master), /permissions/);
    await revokeEveryone(vault.dir);
  } else {
    await chmod(vault.file, 0o644); await assert.rejects(vault.read(), /permissions/);
    await chmod(vault.file, 0o600);
  }
  const text = await readFile(vault.file); await rm(vault.file);
  await writeFile(join(vault.dir, 'target'), text, { mode: 0o600 });
  try { await symlink(join(vault.dir, 'target'), vault.file); }
  catch (error) {
    if (!windows || error.code !== 'EPERM') throw error;
    // Unprivileged Windows can create junctions even when file symlinks require Developer Mode.
    await symlink(vault.dir, vault.file, 'junction');
  }
  await assert.rejects(vault.read(), /safely/);
});

test('a disappeared vault is not silently recreated; a new writer cannot overwrite an independently created vault', async t => {
  const vault = await fixture(t);
  const other = new Vault(vault.dir);
  await vault.unlock(master); await other.unlock(master);
  await vault.saveCredentials([{ name: 'first', value: 'secret' }]);
  await assert.rejects(other.saveCredentials([{ name: 'second', value: 'secret' }]), /changed/);
  await rm(vault.file);
  await assert.rejects(vault.saveCredentials([{ name: 'third', value: 'secret' }]), /disappeared/);
});
