import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkManifest, install, isLogin, isName } from '../../bin/toto-plugin.mjs';

const pem = (k) => k.export({ type: 'spki', format: 'pem' });
const ours = generateKeyPairSync('ed25519');
const publicKey = pem(ours.publicKey);

/** A signed bundle holding `files`, the way plugins/pack.mjs makes one. */
function bundle(files, key = ours.privateKey) {
  const src = mkdtempSync(join(tmpdir(), 'toto-bundle-'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(src, name, '..'), { recursive: true });
    writeFileSync(join(src, name), text);
  }
  const tgz = execFileSync('tar', ['czf', '-', '-C', src, '.']);
  return { tgz, sig: sign(null, tgz, key) };
}
const manifest = (extra = {}) => JSON.stringify({ name: 'gh', version: '1.0.0', apt: ['gh'], ...extra });
const target = () => {
  const dir = mkdtempSync(join(tmpdir(), 'toto-plugins-'));
  const installed = [];
  return { dir, installed, deps: { publicKey, dir, apt: (p) => installed.push(...p), npm: (p) => installed.push(...p) } };
};

test('a plugin signed with the plugin key is installed, and its packages asked for', async () => {
  const { dir, installed, deps } = target();
  const { tgz, sig } = bundle({ 'manifest.json': manifest(), 'skills/gh/SKILL.md': 'use gh' });
  assert.equal(await install('gh', tgz, sig, deps), '1.0.0');
  assert.deepEqual(installed, ['gh']);
  assert.equal(readFileSync(`${dir}/gh/skills/gh/SKILL.md`, 'utf8'), 'use gh');
});

test('a plugin that is not signed by the plugin key, or was altered, installs nothing', async () => {
  const { dir, installed, deps } = target();
  const theirs = generateKeyPairSync('ed25519');
  const forged = bundle({ 'manifest.json': manifest() }, theirs.privateKey);
  await assert.rejects(install('gh', forged.tgz, forged.sig, deps), /not signed/);
  const real = bundle({ 'manifest.json': manifest() });
  await assert.rejects(install('gh', Buffer.concat([real.tgz, Buffer.from('x')]), real.sig, deps), /not signed/);
  assert.deepEqual(installed, []);
  assert.ok(!existsSync(`${dir}/gh`));
});

test('a signed bundle for a different plugin is refused, and so is an older version', async () => {
  const { installed, deps } = target();
  const other = bundle({ 'manifest.json': manifest({ name: 'other' }) });
  await assert.rejects(install('gh', other.tgz, other.sig, deps), /not the gh plugin/);
  const v2 = bundle({ 'manifest.json': manifest({ version: '2.0.0' }) });
  await install('gh', v2.tgz, v2.sig, deps);
  const v1 = bundle({ 'manifest.json': manifest() });
  await assert.rejects(install('gh', v1.tgz, v1.sig, deps), /already installed/);
  assert.deepEqual(installed, ['gh']);
});

test('names and packages that are not plain are refused', () => {
  for (const bad of ['', 'Gh', '../gh', 'gh;reboot', '-gh', 'a'.repeat(32), undefined]) assert.ok(!isName(bad), String(bad));
  for (const apt of [['-o=APT::Foo'], ['gh', 'a b'], 'gh', Array(11).fill('gh')]) assert.throws(() => checkManifest({ name: 'gh', version: '1.0.0', apt }, 'gh'), /packages/);
  assert.throws(() => checkManifest({ name: 'gh', version: '1.0' }, 'gh'), /version/);
});

test('the plugin key in the repository is one the installer can read', () => {
  assert.match(readFileSync(new URL('../../plugin.pub', import.meta.url), 'utf8'), /BEGIN PUBLIC KEY/);
  assert.notEqual(readFileSync(new URL('../../plugin.pub', import.meta.url), 'utf8'), readFileSync(new URL('../../release.pub', import.meta.url), 'utf8'));
});

test('the gh plugin in the repository is one the installer accepts, and a sign-in must name a secret', () => {
  const gh = JSON.parse(readFileSync(new URL('../../plugins/gh/manifest.json', import.meta.url), 'utf8'));
  checkManifest(gh, 'gh');
  for (const env of ['PATH', 'LD_PRELOAD', 'gh_token', 'X', undefined]) assert.ok(!isLogin({ ...gh.login, env }), String(env));
  assert.ok(!isLogin({ ...gh.login, url: '(' }) && !isLogin({ ...gh.login, run: 'gh auth login' }) && !isLogin({ ...gh.login, token: [] }));
});

test('npm packages must be one exact version, and the wrangler plugin is accepted', () => {
  const wrangler = JSON.parse(readFileSync(new URL('../../plugins/wrangler/manifest.json', import.meta.url), 'utf8'));
  checkManifest(wrangler, 'wrangler');
  for (const npm of [['wrangler'], ['wrangler@latest'], ['wrangler@^4.1.0'], ['-g@1.0.0'], ['a@1.0.0; reboot'], 'wrangler@4.0.0']) assert.throws(() => checkManifest({ ...wrangler, npm }, 'wrangler'), /packages/, String(npm));
  for (const paste of [{ ...wrangler.login.paste, url: 'http://example.test/' }, { ...wrangler.login.paste, url: 'javascript:alert(1)' }, { ...wrangler.login.paste, pattern: '(' }, { ...wrangler.login.paste, check: 'wrangler whoami' }]) assert.ok(!isLogin({ ...wrangler.login, paste }), JSON.stringify(paste));
  assert.ok(!isLogin({ ...wrangler.login, run: ['wrangler'] }));
});

test('a plugin that lists npm packages has them installed, and says where it is up to', async () => {
  const { installed, deps } = target();
  const { tgz, sig } = bundle({ 'manifest.json': manifest({ apt: undefined, npm: ['wrangler@4.149.0'] }) });
  const said = [];
  await install('gh', tgz, sig, { ...deps, steps: { next: (text) => said.push(text) } });
  assert.deepEqual(installed, ['wrangler@4.149.0']);
  assert.deepEqual(said, ['Installing packages', 'Putting it in place']);
});

test('every plugin in the repository is one the installer accepts, with a skill named for it', () => {
  const dir = new URL('../../plugins/', import.meta.url).pathname;
  const names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  assert.ok(['docker', 'gh', 'slurp', 'spacevim', 'wrangler'].every((n) => names.includes(n)));
  for (const name of names) {
    const manifest = JSON.parse(readFileSync(`${dir}${name}/manifest.json`, 'utf8'));
    checkManifest(manifest, name);
    // A bank has no skill of its own: it lists other people's, for the library (see skills.test.ts).
    if (manifest.skills) continue;
    const skill = readFileSync(`${dir}${name}/skills/${name}/SKILL.md`, 'utf8');
    assert.match(skill, new RegExp(`^---\\nname: ${name}\\ndescription: .+\\n---\\n`), name);
  }
});

test('the docker plugin installs what rootless containers need, because the installer leaves out what is only recommended', () => {
  const docker = JSON.parse(readFileSync(new URL('../../plugins/docker/manifest.json', import.meta.url), 'utf8'));
  // Not installed with the rest, but needed: user id mapping, rootless networking and its DNS, an init for --init, the docker command.
  for (const needed of ['podman', 'podman-docker', 'podman-compose', 'uidmap', 'passt', 'aardvark-dns', 'catatonit']) assert.ok(docker.apt.includes(needed), needed);
  // A daemon run as root, which anyone with its socket could use to become root, is not what this is.
  assert.ok(!docker.apt.some((p) => /^docker(\.io|-ce|-cli)?$/.test(p)));
});

test('a plugin may name a script to set up each project user, which must be in the bundle and be a plain file name', () => {
  const ok = { name: 'x', version: '1.0.0' };
  checkManifest({ ...ok, setup: 'setup.sh' }, 'x');
  for (const setup of ['../setup.sh', '/etc/passwd', 'a/b.sh', 'setup', 'setup.sh; reboot', '', 5, ['setup.sh'], '.sh', 'a b.sh']) assert.throws(() => checkManifest({ ...ok, setup }, 'x'), /setup script/, String(setup));
});

test('a setup script that is not in the bundle stops the install, and one that is installs', async () => {
  const withScript = bundle({ 'manifest.json': manifest({ apt: undefined, setup: 'setup.sh' }), 'setup.sh': 'echo hi\n' });
  const missing = bundle({ 'manifest.json': manifest({ apt: undefined, setup: 'setup.sh' }) });
  const a = target();
  await assert.rejects(install('gh', missing.tgz, missing.sig, a.deps), /setup script that is not in it/);
  assert.ok(!existsSync(join(a.dir, 'gh')), 'nothing was put in place');
  const b = target();
  await install('gh', withScript.tgz, withScript.sig, b.deps);
  assert.equal(readFileSync(join(b.dir, 'gh', 'setup.sh'), 'utf8'), 'echo hi\n');
});

test('a sign-in may ask for more than a token, but what it asks for must be named for the plugin, and shaped', () => {
  const slurp = JSON.parse(readFileSync(new URL('../../plugins/slurp/manifest.json', import.meta.url), 'utf8'));
  checkManifest(slurp, 'slurp');
  const also = slurp.login.paste.also;
  const withAlso = (extra) => ({ ...slurp, login: { ...slurp.login, paste: { ...slurp.login.paste, also: extra } } });
  // Named for the plugin, so it cannot be PATH, LD_PRELOAD or another plugin's: it goes in every agent's environment.
  for (const env of ['PATH', 'LD_PRELOAD', 'OTHER_BACKEND', 'SLURP', 'slurp_backend', 'SLURP_TOKEN']) assert.throws(() => checkManifest(withAlso([{ ...also[0], env }]), 'slurp'), /sign-in/, env);
  assert.throws(() => checkManifest(withAlso([{ ...also[0], pattern: '(' }]), 'slurp'), /sign-in/);
  assert.throws(() => checkManifest(withAlso([{ ...also[0], label: '' }]), 'slurp'), /sign-in/);
  assert.throws(() => checkManifest(withAlso('SLURP_BACKEND'), 'slurp'), /sign-in/);
  assert.throws(() => checkManifest(withAlso(Array(4).fill(also[0])), 'slurp'), /sign-in/);
  checkManifest(withAlso([also[0], { env: 'SLURP_PROJECT', label: 'project', pattern: '^prj_[a-z0-9]+$' }]), 'slurp');
  // The check keeps the token off the command line: it is read from the environment inside the shell, and given to curl on its input.
  assert.ok(!slurp.login.paste.check.join(' ').includes('SLURP_TOKEN" ') || slurp.login.paste.check[2].includes("printf 'Authorization: Bearer %s"));
});
