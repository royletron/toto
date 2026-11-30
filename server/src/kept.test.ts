import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readKept, repair, writeKept } from './kept.ts';
import { startServer } from './testserver.ts';

const state = { name: 'Kept', claimed: true, projects: [], agents: [{ id: 'a1', projectId: 'p1', name: 'a', harness: 'claude', mode: 'ask', worktree: false, cwd: '/tmp' }], pushTokens: [], phones: [], identity: { name: 'T', email: 't@example.test' } };
const said = { type: 'user', text: 'before the power cut' };

test('what a power cut spoils is mended, and what cannot be is put aside, never deleted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toto-kept-'));
  mkdirSync(join(dir, 'logs'));
  writeFileSync(join(dir, 'state.json'), '{"name": "Ke');
  writeFileSync(join(dir, 'state.json.bak'), JSON.stringify(state));
  writeFileSync(join(dir, 'logs', 'a1.jsonl'), JSON.stringify(said) + '\n{"type":"te');
  writeFileSync(join(dir, 'logs', 'a2.jsonl'), JSON.stringify(said) + '\n');
  writeFileSync(join(dir, 'credentials.json'), '');
  writeFileSync(join(dir, 'flags.json'), '["debugStream"]');
  writeFileSync(join(dir, 'toto.db'), 'not a database at all, and long enough to look like one '.repeat(100));

  const did = repair(dir);
  assert.equal(did.length, 4, did.join('\n'));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')), state);
  assert.equal(readFileSync(join(dir, 'logs', 'a1.jsonl'), 'utf8'), JSON.stringify(said) + '\n');
  for (const kept of ['state.json.broken', 'logs/a1.jsonl.broken', 'credentials.json.broken', 'toto.db.broken']) assert.ok(existsSync(join(dir, kept)), kept);
  assert.ok(!existsSync(join(dir, 'logs', 'a2.jsonl.broken')) && !existsSync(join(dir, 'flags.json.broken')), 'what was fine is left alone');
  assert.ok(!existsSync(join(dir, 'toto.db')));

  // Mended, there is nothing more to do, and a good database is left alone.
  new DatabaseSync(join(dir, 'toto.db')).exec('CREATE TABLE t (x)');
  assert.deepEqual(repair(dir), []);
});

test('a file written whole is read back, and one that is not is put aside', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toto-kept-'));
  writeKept(join(dir, 'f.json'), '{"a":1}');
  assert.deepEqual(readKept(join(dir, 'f.json')), { a: 1 });
  assert.ok(!existsSync(join(dir, 'f.json.tmp')));
  writeFileSync(join(dir, 'g.json'), '{"a"');
  assert.equal(readKept(join(dir, 'g.json')), undefined);
  assert.ok(existsSync(join(dir, 'g.json.broken')));
  assert.equal(readKept(join(dir, 'missing.json')), undefined);
});

test('the server starts on a torn log and a spoiled state, from the copy it kept', async () => {
  const { dial, dataDir } = startServer({}, (dir) => {
    mkdirSync(join(dir, 'logs'));
    writeFileSync(join(dir, 'state.json'), '');
    writeFileSync(join(dir, 'state.json.bak'), JSON.stringify(state));
    writeFileSync(join(dir, 'logs', 'a1.jsonl'), JSON.stringify(said) + '\n{"type":"te');
  });
  const phone = await dial('owner-token');
  phone.send({ type: 'sync' });
  assert.equal((await phone.next('state')).name, 'Kept');
  assert.deepEqual((await phone.next('event')).event, said);
  assert.equal(readFileSync(join(dataDir, 'logs', 'a1.jsonl'), 'utf8'), JSON.stringify(said) + '\n', 'the torn line is gone from the file too');
});
