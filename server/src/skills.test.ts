import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDb } from './db.ts';
import { fetchRepo, frontmatter, isBank, openSkills, parseRepo } from './skills.ts';

const skillMd = (name: string, description = `Use for ${name}.`) => `---\nname: ${name}\ndescription: ${description}\n---\n\nDo the ${name} thing.\n`;
const library = () => {
  const dir = mkdtempSync(join(tmpdir(), 'toto-skills-test-'));
  let clock = 1000;
  return { dir, skills: openSkills(openDb(':memory:'), join(dir, 'library'), join(dir, 'shared'), () => clock++) };
};

test('a skill is written, read, counted when used, and removed, and agents see the library as a plugin', () => {
  const { dir, skills } = library();
  skills.save('tidy', skillMd('tidy'));
  assert.equal(skills.read('tidy'), skillMd('tidy'));
  const shared = join(dir, 'shared');
  assert.equal(JSON.parse(readFileSync(join(shared, '.claude-plugin', 'plugin.json'), 'utf8')).name, 'library');
  assert.equal(statSync(join(shared, 'skills', 'tidy', 'SKILL.md')).mode & 0o777, 0o644, 'every project user can read it, none can change it');

  skills.used('library:tidy', 'a1');
  skills.used('tidy', 'a2');
  skills.used('library:not-here', 'a1');
  assert.deepEqual(skills.list().map(({ name, source, uses, lastUsed, edited }) => ({ name, source, uses, lastUsed, edited })), [{ name: 'tidy', source: 'you', uses: 2, lastUsed: 1002, edited: false }]);

  skills.save('tidy', skillMd('tidy', 'Use when things are untidy.'));
  assert.deepEqual([skills.list()[0].description, skills.list()[0].edited], ['Use when things are untidy.', true]);

  assert.throws(() => skills.save('tidy', skillMd('other')), /name: tidy/);
  assert.throws(() => skills.save('tidy', '---\nname: tidy\n---\nno description'), /description/);
  assert.throws(() => skills.save('../escape', skillMd('../escape')), /lowercase/);

  skills.remove('tidy');
  assert.deepEqual(skills.list(), []);
  assert.ok(!existsSync(join(shared, 'skills', 'tidy')));
});

test('skills come from a repository whole, without links out of it, at the commit asked for', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'toto-skill-repo-'));
  const secret = join(mkdtempSync(join(tmpdir(), 'toto-secret-')), 'token');
  writeFileSync(secret, 'do not copy');
  mkdirSync(join(repo, 'skills', 'alpha', 'nested'), { recursive: true });
  mkdirSync(join(repo, 'skills', 'beta'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'alpha', 'SKILL.md'), skillMd('alpha'));
  writeFileSync(join(repo, 'skills', 'alpha', 'nested', 'SKILL.md'), skillMd('nested'));
  symlinkSync(secret, join(repo, 'skills', 'alpha', 'leak'));
  writeFileSync(join(repo, 'skills', 'beta', 'SKILL.md'), skillMd('beta'));
  writeFileSync(join(repo, 'skills', 'beta', 'run.py'), 'print(1)');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  const first = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'skills', 'beta', 'SKILL.md'), skillMd('beta', 'Changed later.'));
  git('commit', '-qam', 'two');

  const { dir, skills } = library();
  skills.save('beta', skillMd('beta', 'Mine.'));
  const root = await fetchRepo(repo, first);
  const offered = skills.offered(root, 'skills');
  assert.deepEqual(offered.map(({ name, scripts, replaces }) => ({ name, scripts, replaces })), [{ name: 'alpha', scripts: false, replaces: false }, { name: 'beta', scripts: true, replaces: true }], 'a skill inside a skill is part of it');

  assert.equal(skills.add(root, offered.map((s) => s.path), 'https://github.com/example/skills'), 2);
  const added = Object.fromEntries(skills.list().map((s) => [s.name, s]));
  assert.equal(added.beta.description, 'Use for beta.', 'as it was at that commit, in place of the one there was');
  assert.equal(added.alpha.source, 'https://github.com/example/skills');
  assert.ok(existsSync(join(dir, 'shared', 'skills', 'alpha', 'nested', 'SKILL.md')));
  assert.ok(!existsSync(join(dir, 'shared', 'skills', 'alpha', 'leak')) && !existsSync(join(dir, 'library', 'alpha', 'leak')), 'a link is never followed or copied');
});

test('only a GitHub address is taken, and a bank names exact commits', () => {
  assert.deepEqual(parseRepo('https://github.com/anthropics/skills'), { clone: 'https://github.com/anthropics/skills.git', ref: undefined, path: '' });
  assert.deepEqual(parseRepo('https://github.com/anthropics/skills/tree/main/skills/pdf/'), { clone: 'https://github.com/anthropics/skills.git', ref: 'main', path: 'skills/pdf' });
  for (const bad of ['http://github.com/a/b', 'https://gitlab.com/a/b', 'https://github.com/a/b/tree/main/../../etc', 'https://github.com/a/b/tree/--upload-pack=x', 'git@github.com:a/b.git', 'https://github.com/a'])
    assert.equal(parseRepo(bad), undefined, bad);
  const sha = 'a'.repeat(40);
  assert.ok(isBank([{ repo: 'https://github.com/a/b', path: 'skills/x', commit: sha }]));
  assert.ok(!isBank([{ repo: 'https://github.com/a/b', path: 'skills/x', commit: 'main' }]), 'a branch can change after it was looked at');
  assert.ok(!isBank([{ repo: 'https://github.com/a/b', path: '../x', commit: sha }]));
});

test('a description folded over several lines is read whole', () => {
  assert.deepEqual(frontmatter('---\nname: x\ndescription: >\n  First line,\n  second line.\n---\nbody'), { name: 'x', description: 'First line, second line.' });
  assert.deepEqual(frontmatter('---\nname: "x"\ndescription: \'Quoted.\'\n---'), { name: 'x', description: 'Quoted.' });
  assert.deepEqual(frontmatter('no frontmatter'), {});
});

test('each bank names only skills at a commit someone looked at', () => {
  for (const name of ['anthropic-skills']) {
    const manifest = JSON.parse(readFileSync(new URL(`../../plugins/${name}/manifest.json`, import.meta.url), 'utf8'));
    assert.ok(isBank(manifest.skills) && manifest.skills.length > 0, name);
    assert.ok(!existsSync(new URL(`../../plugins/${name}/.claude-plugin`, import.meta.url)), 'a bank is not itself loaded into agents; its skills are copied into the library');
  }
});
