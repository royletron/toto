// The files the server keeps in its data directory, and what to do when one is unreadable. A Toto
// is unplugged whenever someone needs the socket, so any of them can be caught halfway through a
// write. None of that may stop the server starting: a Toto that will not start can only be
// mended at its own keyboard.
import { closeSync, copyFileSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, renameSync, writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

/** Writes a whole file so that a power cut leaves the old one or the new one, never part of either. */
export function writeKept(file: string, text: string, mode = 0o600) {
  const fd = openSync(`${file}.tmp`, 'w', mode);
  try {
    writeSync(fd, text);
    // Onto the card before the rename, or the rename can land first and leave an empty file.
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(`${file}.tmp`, file);
}

/** A JSON file, or undefined if there is none. One that cannot be read is put aside as `.broken`, so a fresh one can start. */
export function readKept(file: string): any {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    renameSync(file, `${file}.broken`);
    console.error(`${file} could not be read, so it was put aside as ${file}.broken.`);
    return undefined;
  }
}

/** The lines of a log that can be read. A write cut off by a power cut leaves the last one torn. */
export function readLines(file: string): { events: any[]; torn: number } {
  if (!existsSync(file)) return { events: [], torn: 0 };
  const events: any[] = [];
  let torn = 0;
  for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    try {
      events.push(JSON.parse(line));
    } catch {
      torn++;
    }
  }
  return { events, torn };
}

/**
 * Mends what the server reads when it starts, in `dir`, and says what it did, a line at a time.
 * Nothing is deleted: whatever cannot be read is kept beside it as `.broken`. Run it with the
 * server stopped, as the user the server runs as.
 */
export function repair(dir: string): string[] {
  const did: string[] = [];
  const aside = (file: string) => {
    if (existsSync(file)) renameSync(file, `${file}.broken`);
  };
  const readable = (file: string) => {
    try {
      JSON.parse(readFileSync(file, 'utf8'));
      return true;
    } catch {
      return false;
    }
  };

  // Projects, agents and phones: back to the copy kept when the server last started.
  const state = join(dir, 'state.json');
  const copy = `${state}.bak`;
  if (existsSync(state) && !readable(state)) {
    aside(state);
    if (existsSync(copy) && readable(copy)) {
      copyFileSync(copy, state);
      did.push('state.json could not be read. It is back to how it was when Toto last started; anything changed since is lost.');
    } else did.push('state.json could not be read, and there was no good copy. Toto starts with no projects listed; their files are still in /home.');
  }

  for (const [name, after] of [
    ['credentials.json', 'Sign in to Claude again from the app.'],
    ['plugin-tokens.json', 'Sign the plugins in again from the app.'],
    ['flags.json', 'The debugging switches are all off again.'],
  ]) {
    const file = join(dir, name);
    if (existsSync(file) && !readable(file)) {
      aside(file);
      did.push(`${name} could not be read and was put aside. ${after}`);
    }
  }

  const logs = join(dir, 'logs');
  for (const name of existsSync(logs) ? readdirSync(logs).filter((n) => n.endsWith('.jsonl')) : []) {
    const file = join(logs, name);
    const { events, torn } = readLines(file);
    if (!torn) continue;
    copyFileSync(file, `${file}.broken`);
    writeKept(file, events.map((e) => JSON.stringify(e) + '\n').join(''));
    did.push(`A conversation's log had ${torn === 1 ? 'a line' : `${torn} lines`} that could not be read, cut off by a power cut. ${torn === 1 ? 'It was' : 'They were'} taken out.`);
  }

  // Memories and tasks. SQLite mends a write that was cut off by itself; this is for a file it cannot open.
  const db = join(dir, 'toto.db');
  if (existsSync(db)) {
    let ok = false;
    try {
      const open = new DatabaseSync(db);
      ok = (open.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check === 'ok';
      open.close();
    } catch {}
    if (!ok) {
      for (const end of ['', '-wal', '-shm']) aside(db + end);
      did.push('The database of memories and tasks was damaged and was put aside. Toto starts with none.');
    }
  }
  return did;
}
