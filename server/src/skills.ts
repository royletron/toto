// The skill library: skills every agent on this Toto can use. A skill is a folder with a SKILL.md in
// it (a name and a description, then instructions), and whatever else it brings: templates, examples,
// scripts. The person reads, writes and removes them in the app, adds them from GitHub, or installs
// banks of them, and sees how often each is used.
//
// The library is kept in the server's own data directory, which nobody else may read, and copied to
// `shared` for agents, who run as their projects' users. They read that copy and cannot change it, so
// nothing one project's agent does reaches another's through a skill.
import { execFile } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { FoundSkill, Skill } from '../../protocol.ts';
import { type Db, transaction } from './db.ts';

const exec = promisify(execFile);

export const LIMITS = { skills: 500, files: 300, bytes: 20 * 1024 * 1024, text: 200_000 };
export const isSkillName = (n: unknown): n is string => typeof n === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(n);
/** What Claude calls the library's plugin, so its skills reach agents as `library:<name>`. */
export const PLUGIN = 'library';

/** The fields at the top of a SKILL.md: `name: …`, `description: …`, a value folded over several lines included. */
export function frontmatter(text: string): Record<string, string> {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out: Record<string, string> = {};
  let key: string | undefined;
  for (const line of block?.[1].split(/\r?\n/) ?? []) {
    const field = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (field) {
      key = field[1];
      out[key] = field[2].replace(/^[>|][-+]?$/, '').replace(/^(["'])(.*)\1$/, '$2');
    } else if (key && /^\s+\S/.test(line)) out[key] = (out[key] ? `${out[key]} ` : '') + line.trim();
  }
  return out;
}

const SCRIPT = /\.(py|sh|bash|js|mjs|cjs|ts|rb|pl|php|ps1)$/i;
/** How many files a skill's folder has, and whether any is something an agent could run. */
function filesIn(dir: string): { files: number; scripts: boolean } {
  let files = 0;
  let scripts = false;
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(at, entry.name));
      else if (entry.isFile()) {
        files++;
        scripts ||= SCRIPT.test(entry.name) || (statSync(join(at, entry.name)).mode & 0o111) !== 0;
      }
    }
  };
  walk(dir);
  return { files, scripts };
}

/**
 * Copies a skill's folder: files and folders only. A link is left out, because it could point at
 * anything on this machine, and the copy is readable by every project's user. Throws if it is too big.
 */
function copySkill(from: string, to: string) {
  let files = 0;
  let bytes = 0;
  const walk = (a: string, b: string) => {
    mkdirSync(b, { recursive: true });
    chmodSync(b, 0o755);
    for (const entry of readdirSync(a, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const [src, dst] = [join(a, entry.name), join(b, entry.name)];
      if (entry.isDirectory()) walk(src, dst);
      else if (entry.isFile()) {
        const { size, mode } = lstatSync(src);
        files++;
        bytes += size;
        if (files > LIMITS.files || bytes > LIMITS.bytes) throw new Error(`${basename(from)} is too big to add: a skill may have ${LIMITS.files} files and 20 MB at most.`);
        copyFileSync(src, dst);
        chmodSync(dst, mode & 0o111 ? 0o755 : 0o644);
      }
    }
  };
  walk(from, to);
}

/** A GitHub repository's address, as given: `https://github.com/owner/repo`, or a folder in it, `…/tree/<branch>/<path>`. */
export function parseRepo(url: unknown): { clone: string; ref?: string; path: string } | undefined {
  if (typeof url !== 'string') return undefined;
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/tree\/([A-Za-z0-9_.-]+)((?:\/[A-Za-z0-9_.-]+)*))?\/?$/.exec(url.trim());
  // ponytail: a branch with a slash in its name reads as a branch and a folder; give the commit's id instead.
  if (!m || m[3]?.startsWith('-') || [m[3], ...(m[4]?.split('/') ?? [])].includes('..')) return undefined;
  return { clone: `https://github.com/${m[1]}/${m[2]}.git`, ref: m[3], path: m[4]?.slice(1) ?? '' };
}

/** Fetches one commit of a repository, without its history, into a folder of its own. `ref`: a branch, a tag or a commit's id. */
export async function fetchRepo(clone: string, ref = 'HEAD'): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'toto-skills-'));
  // Never a prompt for a password: a private repository just fails.
  const git = (...args: string[]) => exec('git', args, { cwd: dir, timeout: 90_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' } });
  try {
    await git('init', '-q');
    await git('fetch', '-q', '--depth', '1', '--', clone, ref);
    await git('-c', 'advice.detachedHead=false', 'checkout', '-q', 'FETCH_HEAD');
    return dir;
  } catch {
    rmSync(dir, { recursive: true, force: true });
    throw new Error('That repository could not be fetched. Check the address, and that it is public.');
  }
}

/** The skills under `path` in a fetched repository: every folder with a SKILL.md, and not the folders inside one. */
export function findSkills(root: string, path = ''): Omit<FoundSkill, 'replaces'>[] {
  const base = resolve(root, path);
  if (base !== root && !base.startsWith(root + sep)) return [];
  const found: Omit<FoundSkill, 'replaces'>[] = [];
  const walk = (dir: string, depth: number) => {
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return;
    const file = join(dir, 'SKILL.md');
    if (existsSync(file) && lstatSync(file).isFile()) {
      const fields = frontmatter(readFileSync(file, 'utf8'));
      const name = isSkillName(fields.name) ? fields.name : basename(dir).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 64);
      if (isSkillName(name)) found.push({ path: relative(root, dir), name, description: (fields.description ?? '').slice(0, 1000), scripts: filesIn(dir).scripts });
      return;
    }
    if (depth >= 6) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }))
      if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') walk(join(dir, entry.name), depth + 1);
  };
  walk(base, 0);
  return found;
}

/** A bank's list of skills, as its signed manifest gives it: each one a folder in a repository, at a commit that was looked at. */
export type BankSkill = { repo: string; path: string; commit: string };
export const isBank = (list: unknown): list is BankSkill[] =>
  Array.isArray(list) &&
  list.length <= LIMITS.skills &&
  list.every((s) => parseRepo(s?.repo)?.path === '' && typeof s.path === 'string' && !s.path.split('/').includes('..') && typeof s.commit === 'string' && /^[0-9a-f]{40}$/.test(s.commit));

type Row = { name: string; source: string; added: number; edited: number };

export function openSkills(db: Db, dir: string, shared: string, now: () => number = Date.now) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const folder = (name: string) => join(dir, name);
  const have = (name: string) => isSkillName(name) && existsSync(join(folder(name), 'SKILL.md'));

  /** Copies the library to where agents read it, as a plugin Claude loads. Whole each time: it is small, and never half old, half new for long. */
  function publish() {
    mkdirSync(join(shared, '.claude-plugin'), { recursive: true });
    writeFileSync(join(shared, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: PLUGIN, version: '1.0.0', description: "Skills from this Toto's library, for every agent." }));
    const next = join(shared, '.next');
    rmSync(next, { recursive: true, force: true });
    mkdirSync(next);
    for (const name of readdirSync(dir).filter(have)) copySkill(folder(name), join(next, name));
    rmSync(join(shared, 'skills'), { recursive: true, force: true });
    renameSync(next, join(shared, 'skills'));
    for (const d of [shared, join(shared, '.claude-plugin'), join(shared, 'skills')]) chmodSync(d, 0o755);
    chmodSync(join(shared, '.claude-plugin', 'plugin.json'), 0o644);
  }

  /** Puts a folder in the library as skill `name`, in place of any there was. */
  function put(name: string, from: string, source: string, edited = false) {
    const incoming = join(dir, `.incoming-${name}`);
    rmSync(incoming, { recursive: true, force: true });
    try {
      copySkill(from, incoming);
    } catch (err) {
      rmSync(incoming, { recursive: true, force: true });
      throw err;
    }
    rmSync(folder(name), { recursive: true, force: true });
    renameSync(incoming, folder(name));
    db.prepare('INSERT INTO skills (name, source, added, edited) VALUES (?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET source = excluded.source, edited = excluded.edited').run(name, source, now(), edited ? 1 : 0);
  }

  const library = {
    list(): Skill[] {
      const rows = new Map((db.prepare('SELECT * FROM skills').all() as Row[]).map((r) => [r.name, r]));
      const uses = new Map((db.prepare('SELECT name, count(*) AS n, max(at) AS last FROM skill_uses GROUP BY name').all() as { name: string; n: number; last: number }[]).map((u) => [u.name, u]));
      return readdirSync(dir)
        .filter(have)
        .sort()
        .map((name) => {
          const row = rows.get(name);
          const use = uses.get(name);
          return {
            name,
            description: frontmatter(readFileSync(join(folder(name), 'SKILL.md'), 'utf8')).description ?? '',
            source: row?.source ?? 'you',
            added: row?.added ?? statSync(folder(name)).mtimeMs,
            edited: !!row?.edited,
            ...filesIn(folder(name)),
            uses: use?.n ?? 0,
            ...(use ? { lastUsed: use.last } : null),
          };
        });
    },

    read(name: unknown): string {
      if (!isSkillName(name) || !have(name)) throw new Error('That skill is not in the library any more.');
      return readFileSync(join(folder(name), 'SKILL.md'), 'utf8');
    },

    /** Writes a skill's SKILL.md: a new skill, or a change to one. Its name and description are checked, since that is how agents find it. */
    save(name: unknown, text: unknown) {
      if (!isSkillName(name)) throw new Error('A skill’s name is lowercase letters, numbers and dashes, 64 at most.');
      if (typeof text !== 'string' || text.length > LIMITS.text) throw new Error('That is too long for a SKILL.md.');
      const fields = frontmatter(text);
      if (fields.name !== name) throw new Error(`The top of the SKILL.md must say name: ${name}`);
      if (!fields.description?.trim()) throw new Error('The top of the SKILL.md must have a description: it is how an agent knows when to use the skill.');
      const fresh = !have(name);
      if (fresh && readdirSync(dir).filter(have).length >= LIMITS.skills) throw new Error(`The library holds ${LIMITS.skills} skills at most. Remove some first.`);
      mkdirSync(folder(name), { recursive: true });
      writeFileSync(join(folder(name), 'SKILL.md'), text);
      if (fresh) db.prepare('INSERT OR REPLACE INTO skills (name, source, added, edited) VALUES (?, ?, ?, 0)').run(name, 'you', now());
      else db.prepare("INSERT INTO skills (name, source, added, edited) VALUES (?, 'you', ?, 1) ON CONFLICT (name) DO UPDATE SET edited = 1").run(name, now());
      publish();
    },

    remove(name: unknown) {
      if (!isSkillName(name) || !have(name)) return;
      rmSync(folder(name), { recursive: true, force: true });
      transaction(db, () => {
        db.prepare('DELETE FROM skills WHERE name = ?').run(name);
        db.prepare('DELETE FROM skill_uses WHERE name = ?').run(name);
      });
      publish();
    },

    /** Notes that an agent used a skill. `skill` is as Claude names it: `library:<name>`, or just the name. */
    used(skill: unknown, agentId: string) {
      const name = typeof skill === 'string' ? skill.replace(new RegExp(`^${PLUGIN}:`), '') : undefined;
      if (name && have(name)) db.prepare('INSERT INTO skill_uses (name, agent, at) VALUES (?, ?, ?)').run(name, agentId, now());
    },

    /** What a fetched repository has under `path`, marked where it would replace a skill of the same name. */
    offered(root: string, path = ''): FoundSkill[] {
      return findSkills(root, path).map((s) => ({ ...s, replaces: have(s.name) }));
    },

    /** Adds the skills at `paths` in a fetched repository, from `source`. Returns how many. */
    add(root: string, paths: string[], source: string): number {
      const found = findSkills(root).filter((s) => paths.includes(s.path));
      const room = LIMITS.skills - readdirSync(dir).filter(have).length + found.filter((s) => have(s.name)).length;
      if (found.length > room) throw new Error(`The library holds ${LIMITS.skills} skills at most. Remove some first.`);
      try {
        for (const s of found) put(s.name, join(root, s.path), source);
      } finally {
        publish();
      }
      return found.length;
    },
  };
  publish();
  return library;
}
