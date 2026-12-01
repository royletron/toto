import { randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { type BankSkill, fetchRepo, isBank, openSkills, parseRepo } from './skills.ts';
import { readKept, readLines, writeKept } from './kept.ts';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { hostname, networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { cardRoom, resizePending } from './card.ts';
import { cleanDisk, diskUsage, readDisk } from './disk.ts';
import { keepalive } from './keepalive.ts';
import { readStats } from './stats.ts';
import type { Agent, AgentEvent, ClaudeAccount, ClientMessage, Identity, ImageRef, Mode, Project, ServerMessage } from '../../protocol.ts';
import { MAX_FILE, MAX_IMAGE, dropImages, readFile, readImage, saveFile, saveImage } from './images.ts';
import { cancelLogin, credentialsWork, finishLogin, startLogin } from './login.ts';
import { type Screen, adoptTerminal, isTerminalId, killTerminal, listTerminals, openTerminal, snapshotTerminal, streamTerminal, typing, watchTerminal } from './terminal.ts';
import { startBluetooth } from './ble.ts';
import { startClaude } from './claude.ts';
import { cancelPluginLogin, checkAlso, checkToken, describe, installPlugin, installed, isPluginName, keepToken, listed, loginNames, removePlugin, setUpPlugins, startPluginLogin, useTokens } from './plugins.ts';
import { apiToken, sameToken, startAgentApi } from './agentapi.ts';
import { describeFlags, setFlag } from './flags.ts';
import { openDb, transaction } from './db.ts';
import { importLegacy } from './legacy.ts';
import { openMemories } from './memory.ts';
import { openTalk } from './talk.ts';
import { openTasks } from './tasks.ts';
import { readLog, readProgress } from './progress.ts';
import { type PushKind, isPushToken, push } from './push.ts';
import { type Frame, NONCE_BYTES, keysFromToken, session } from './secure.ts';
import {
  addWorktree,
  applyIdentity,
  createProject,
  dataDir,
  deviceKey,
  installEnv,
  expandRootfs,
  killAgent,
  reboot,
  asksUser,
  openApprovals,
  readAs,
  startUpdate,
  removeProject,
  removeWorktree,
  secretNames,
  setLan,
  wifiCountry,
  wifiJoin,
  wifiList,
  displayLog,
} from './projects.ts';

const port = Number(process.env.TOTO_PORT ?? 7860);
// ponytail: one shared token stands in for auth until M2 pairing exchanges real keys.
const token = process.env.TOTO_TOKEN ?? randomBytes(16).toString('hex');
const { psk, deviceId, relayKey } = keysFromToken(token);
// Where clients away from the local network reach this device. Unset means local network only.
const relayUrl = process.env.TOTO_RELAY_URL;

/** A connected client that has proved it holds the key. */
// A phone this device was shared with. Its `key` is its own secret, never the device's token, so
// it can be taken away without disturbing anyone else. While `invite` is set it is an unused
// invitation, good until that time and for nothing but collecting a fresh key.
// `projects`: the only ones it may see, or absent for every project. `paused`: it may look but not change anything.
type PhoneRecord = { id: string; name: string; key: string; added: number; invite?: number; push?: string[]; projects?: string[]; paused?: boolean };
/** `phone` is who is at the other end when it is not the owner; `close` hangs up on them. */
type Client = { send: (msg: ServerMessage) => void; close: () => void; phone?: PhoneRecord; /** Pictures being sent to an agent, piece by piece, until a prompt uses them. */ uploads?: Map<string, string[]> };
const INVITE_FOR = 10 * 60_000;
// A picture is sent in pieces of this many bytes. Sealed and written out as hex, one comes to
// well under the relay's limit on a single message.
const IMAGE_PIECE = 48 * 1024;
const MAX_PHONES = 20;
const clients = new Set<Client>();

type ProjectRecord = Project & { user?: string; dir: string };
type AgentRecord = Agent & { cwd: string; sessionId?: string; draft?: string };

// --- State on disk: one JSON file for projects and agents, one append-only log per agent.
const logDir = join(dataDir, 'logs');
mkdirSync(logDir, { recursive: true });
const stateFile = join(dataDir, 'state.json');
const used = existsSync(stateFile) || existsSync(`${stateFile}.bak`);
// One a power cut left unreadable falls back to the copy made when the server last started, rather than stopping it starting.
const kept = readKept(stateFile) ?? readKept(`${stateFile}.bak`);
const state: { name: string; claimed: boolean; projects: ProjectRecord[]; agents: AgentRecord[]; identity: Identity; pushTokens: string[]; phones: PhoneRecord[] } = {
  // Whether anyone has connected yet. Until someone has, a phone nearby may set this device up
  // over Bluetooth and be handed its keys; afterwards only a phone that already holds them may.
  // A device with saved state from before this was recorded has been in use, so it has one.
  claimed: used,
  // What this device is called, until someone gives it a better name from the app.
  // A container's hostname is a string of hex, so it can be given a name from outside.
  name: process.env.TOTO_NAME?.trim().slice(0, 60) || hostname(),
  projects: [],
  agents: [],
  pushTokens: [],
  phones: [],
  // A placeholder so commits never fail for want of an author; the app asks for the real one.
  identity: { name: 'Toto', email: `toto@${hostname()}` },
  ...(kept ?? {}),
};
if (kept) writeKept(`${stateFile}.bak`, JSON.stringify(kept));
const logFile = (agentId: string) => join(logDir, `${agentId}.jsonl`);

// --- What agents are asked to remember, and what is left for later. Agents reach them through a small
// server on the loopback address (see agentapi.ts); a project's agents carry its token, which is
// derived from this device's and so is not stored.
const db = openDb(join(dataDir, 'toto.db'));
// Memories and tasks used to be JSON files: this brings in any that are still there, once.
importLegacy(db, dataDir);
const memories = openMemories(db);
const tasks = openTasks(db, join(dataDir, 'task-files'));
const talk = openTalk(db);
// The skill library, kept here and copied for agents to where their projects' users can read it, which an install makes.
const sharedSkills = process.env.TOTO_SKILLS_DIR ?? (existsSync('/var/lib/toto-skills') ? '/var/lib/toto-skills' : join(dataDir, 'skills-shared'));
const skills = openSkills(db, join(dataDir, 'skills'), sharedSkills);
const API_PORT = Number(process.env.TOTO_API_PORT ?? 7861);
const apiUrl = `http://127.0.0.1:${API_PORT}`;
/** What a project's agents are given to call this device with. */
const projectEnv = (p: { id: string }) => ({ TOTO_API_URL: apiUrl, TOTO_API_TOKEN: apiToken(token, p.id) });

// --- How agents are signed in to Claude. Set from the app and kept in a private file; whatever
// was put in the service's environment by hand is the fallback. Either way it reaches agents
// through this process's environment (see installEnv).
type Credential = { kind: 'oauth_token' | 'api_key'; value: string };
const credentialFile = join(dataDir, 'credentials.json');
const useCredential = (c: Credential | undefined) => {
  if (!c) return;
  process.env[c.kind === 'api_key' ? 'ANTHROPIC_API_KEY' : 'CLAUDE_CODE_OAUTH_TOKEN'] = c.value;
  delete process.env[c.kind === 'api_key' ? 'CLAUDE_CODE_OAUTH_TOKEN' : 'ANTHROPIC_API_KEY'];
};
useCredential(readKept(credentialFile));
// Plugins' sign-ins are kept the same way, and given to agents as the variables the plugins name.
const plugged = () => loginNames().forEach((name) => secretNames.add(name));
plugged();
useTokens();
const claude = (): ClaudeAccount => (process.env.CLAUDE_CODE_OAUTH_TOKEN ? 'subscription' : process.env.ANTHROPIC_API_KEY ? 'api_key' : 'none');
// ponytail: every log is held in memory, and a phone that has none of it is sent it whole. Page it when logs get long.
const logs = new Map<string, AgentEvent[]>(
  state.agents.map((a) => [
    a.id,
    readEvents(a.id),
  ]),
);
/** An agent's conversation. Lines a power cut tore are left out, and the file written again without them. */
function readEvents(agentId: string): AgentEvent[] {
  const { events, torn } = readLines(logFile(agentId));
  if (torn) {
    console.error(`${logFile(agentId)}: ${torn} unreadable line(s) left out.`);
    writeKept(logFile(agentId), events.map((e) => JSON.stringify(e) + '\n').join(''));
  }
  return events;
}
for (const a of state.agents) a.harness ??= 'claude'; // agents saved before there was a choice
const running = new Map<string, ReturnType<typeof startClaude>>();
// Agents partway through a turn. A process stays in `running` while it waits for the next prompt,
// so that alone does not say an agent is working.
const thinking = new Set<string>();
// Terminals someone has open, by id: whose they are, who is watching, and how to stop.
const terminals = new Map<string, { projectId: string; viewers: Set<Client>; screen?: Screen } & ReturnType<typeof watchTerminal>>();
// The same terminals for apps that draw them with an emulator, which are sent bytes instead. `joining`
// are viewers being given the screen as it is, and are held what the terminal prints meanwhile.
const streams = new Map<string, { projectId: string; viewers: Set<Client>; joining: Map<Client, Buffer[]> } & ReturnType<typeof streamTerminal>>();
const shell = (project: ProjectRecord) => ({ user: project.user, cwd: project.dir, projectId: project.id });
const sshKey = await deviceKey();
// Credentials change by editing the server's environment and restarting, so this is where projects catch up.
await Promise.all(state.projects.map((p) => installEnv(p.user, projectEnv(p)).catch((err) => console.error(`credentials for ${p.name}: ${err.message}`))));
// What plugins keep in a project user's home, for any that is not there yet (a project made, or a plugin added, while this was off).
for (const p of state.projects) void setUpPlugins(p.user);
// Firewall rules do not survive a reboot, so every start puts each project back where it should be.
// ponytail: if something else wipes the rules while we run, they stay gone until the next start.
for (const p of state.projects) {
  if (!p.user) continue;
  p.lan ??= false;
  await setLan(p.user, p.lan).catch((err) => console.error(`FIREWALL NOT APPLIED for ${p.name}: ${err.message}`));
}
// --- Updates. The server only notices that a release exists and asks for it; fetching, checking
// its signature and installing are the root updater's job (bin/toto-update.mjs), which does not
// take our word for anything.
const version: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
// Where releases are looked for, as the updater does (TOTO_RELEASES); tests point it at nothing.
const RELEASES = process.env.TOTO_RELEASES ?? 'https://github.com/royletron/toto/releases/latest/download';
let latest: string | undefined;
let updating = false;
// What a root job (an update, a plugin install) says it is doing. An update restarts this server in
// the middle of itself, so whatever is under way when we start is followed from there.
let progress: ReturnType<typeof readProgress>['shown'];
let following: ReturnType<typeof setInterval> | undefined;
/** Starts watching. A job takes a moment to write its first word, so an empty answer is not believed for `grace` ms. */
function follow(grace = 5000) {
  if (following) return;
  const began = Date.now();
  const look = () => {
    const now = readProgress();
    if (JSON.stringify(now.shown) !== JSON.stringify(progress)) {
      progress = now.shown;
      // Not a whole `state`: an app takes that as the answer to whatever it asked for last.
      broadcast({ type: 'progress', progress });
    }
    if (now.active || Date.now() - began < grace) return;
    clearInterval(following);
    following = undefined;
    // Over: if it was an update that failed, this server is the old one, still here.
    if (updating) {
      updating = false;
      broadcast(snapshot());
    }
  };
  following = setInterval(look, 1000);
  look();
}
// What the relay lists as plugins; only a hint, like `latest`.
let offered: Awaited<ReturnType<typeof listed>> = [];
// A container is updated by pulling a newer image, not by installing over itself.
const container = process.env.TOTO_CONTAINER === '1';
async function checkForUpdate() {
  if (container) return;
  const res = await fetch(`${RELEASES}/version`, { signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
  const found = res?.ok ? (await res.text()).trim() : undefined;
  // Only a hint for the app to show: the updater decides for itself what is newer.
  if (!found || !/^\d+\.\d+\.\d+$/.test(found) || found === latest) return;
  latest = found;
  broadcast(snapshot());
}
const checkForPlugins = async () => {
  const found = await listed(version);
  const changed = JSON.stringify(found) !== JSON.stringify(offered);
  offered = found;
  // The first look finishes after the first app has connected, which would otherwise keep seeing none.
  if (changed) broadcast(snapshot());
};

// How full the disk is, as of the last look (see watchDisk), and when the owner was last told it is short.
let disk = readDisk(dataDir);
let toldAboutDisk = 0;

const snapshot = (): ServerMessage => ({
  type: 'state',
  name: state.name,
  claude: claude(),
  projects: state.projects,
  agents: state.agents,
  identity: state.identity,
  sshKey,
  ...(disk.level !== 'ok' ? { lowDisk: disk } : null),
  ...(talk.links().length ? { links: talk.links() } : null),
  version,
  latest: latest === version ? undefined : latest,
  updating,
  progress,
  phones: livePhones().map(({ id, name, added, invite, projects, paused }) => ({ id, name, added, pending: !!invite, ...(projects ? { projects } : null), ...(paused ? { paused } : null) })),
  // Each client is told the truth about itself as its copy is sent (see accept).
  owner: true,
  plugins: describe(installed(), offered),
  flags: describeFlags(),
  ...(container ? { container: true } : null),
});

/** The phones this device is shared with, less any invitation that ran out unused. */
function livePhones() {
  const live = state.phones.filter((p) => !p.invite || p.invite > Date.now());
  if (live.length !== state.phones.length) state.phones = live;
  return live;
}

// --- What a phone shared in may see and do. The owner's phone, which has no record here, may do anything.

const sees = (phone: PhoneRecord | undefined, projectId: string | undefined) => !phone?.projects || (!!projectId && phone.projects.includes(projectId));
const projectOfAgent = (agentId: unknown) => state.agents.find((a) => a.id === agentId)?.projectId;

/** A message as this phone is to be told it: with what it may not see taken out, or nothing at all. */
function view(phone: PhoneRecord | undefined, m: ServerMessage): ServerMessage | undefined {
  if (m.type === 'state') m = { ...m, owner: !phone, ...(phone?.paused ? { paused: true } : null), ...(phone?.projects ? { limited: true } : null) };
  if (!phone?.projects) return m;
  const agentSeen = (id: string | undefined) => sees(phone, projectOfAgent(id));
  switch (m.type) {
    case 'state':
      return { ...m, projects: m.projects.filter((p) => sees(phone, p.id)), agents: m.agents.filter((a) => sees(phone, a.projectId)), ...(m.links?.some((l) => agentSeen(l.a) && agentSeen(l.b)) ? { links: m.links.filter((l) => agentSeen(l.a) && agentSeen(l.b)) } : { links: undefined }) };
    case 'event':
    case 'history':
    case 'older':
    case 'delta':
    case 'queue':
    case 'draft':
    case 'image':
      return agentSeen(m.agentId) ? m : undefined;
    case 'file': // an agent's, or a task's
      return agentSeen(m.agentId) || sees(phone, tasks.get(m.agentId)?.projectId) ? m : undefined;
    case 'drafts':
      return { ...m, items: Object.fromEntries(Object.entries(m.items).filter(([id]) => agentSeen(id))) };
    case 'memories':
      return { ...m, items: m.items.filter((x) => x.layer === 'node' || (x.layer === 'project' ? sees(phone, x.scope) : agentSeen(x.scope))) };
    case 'tasks':
      return { ...m, items: m.items.filter((t) => sees(phone, t.projectId)) };
    case 'terms':
      return sees(phone, m.projectId) ? m : undefined;
  }
  return m;
}

// What a paused phone may still ask for: nothing that changes anything. (Watching a terminal is checked where it opens.)
const READS = new Set(['sync', 'ping', 'image', 'file', 'task_file', 'skill_read', 'term_list', 'term_open', 'term_close', 'term_resize', 'register_push', 'unregister_push', 'check_update']);

/**
 * The projects a message reaches into, or undefined for one about the whole Toto. An id that is not
 * there gives a project nobody may see, so it is refused rather than guessed at.
 */
function projectsOf(msg: ClientMessage): string[] | undefined {
  const none = '';
  const ofTask = (id: unknown) => tasks.get(id)?.projectId ?? none;
  const ofMemory = (m?: { layer: string; scope?: string }) => (!m ? [none] : m.layer === 'node' ? undefined : [m.layer === 'project' ? m.scope ?? none : projectOfAgent(m.scope) ?? none]);
  switch (msg.type) {
    case 'sync':
    case 'ping':
    case 'register_push':
    case 'unregister_push':
    case 'check_update':
    case 'skill_read':
    case 'upload': // pieces of a picture or file, which the message that uses them is checked for
    case 'term_close':
      return [];
    case 'term_input':
      return [terminals.get(msg.terminalId)?.projectId ?? none];
    case 'term_raw':
    case 'term_resize':
      return [streams.get(msg.terminalId)?.projectId ?? none];
    case 'memory_save':
      return ofMemory({ layer: msg.layer, scope: msg.scope })?.concat(typeof msg.id === 'string' ? ofMemory(memories.get(msg.id)) ?? [none] : []);
    case 'memory_accept':
    case 'memory_delete':
      return ofMemory(memories.get(msg.id));
    case 'task_save':
      return [msg.projectId, ...(typeof msg.id === 'string' ? [ofTask(msg.id)] : [])];
    case 'task_delete':
    case 'task_attach':
    case 'task_detach':
      return [ofTask(msg.id)];
    case 'task_file':
      return [ofTask(msg.taskId)];
    case 'task_push':
      return [ofTask(msg.id), projectOfAgent(msg.agentId) ?? none];
  }
  if ('projectId' in msg) return [msg.projectId];
  if ('agentId' in msg) return [projectOfAgent(msg.agentId) ?? none];
  return undefined;
}

/** Throws, in words for the person, if this phone may not do what it asks. */
function mayDo(phone: PhoneRecord | undefined, msg: ClientMessage) {
  if (!phone) return;
  if (phone.paused && !READS.has(msg.type)) throw new Error('This phone is paused. It can see what is going on, but not change anything.');
  if (!phone.projects) return;
  const reaches = projectsOf(msg);
  if (!reaches) throw new Error('Only a phone that can see every project can change that.');
  if (!reaches.every((id) => sees(phone, id))) throw new Error('That project is not shared with this phone.');
}

/** Refuses to start anything new when the disk is nearly full: it would only make the Toto stop answering. */
function needSpace() {
  disk = readDisk(dataDir);
  if (disk.level === 'critical') throw new Error('This Toto’s disk is almost full, so it is not starting anything new. Clear some space from its settings first.');
}

const isMode = (m: unknown): m is Mode => m === 'ask' || m === 'auto';
const isName = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && s.length <= 60;
// One line, and not something git could take for an option.
const isGitValue = (s: unknown): s is string => typeof s === 'string' && /^[^-\s][^\n\r]{0,99}$/.test(s);
/** The answers a client sent to Claude's questions: text to text, or nothing. */
const answersOf = (a: unknown): Record<string, string> | undefined =>
  a && typeof a === 'object' && Object.values(a).every((v) => typeof v === 'string') ? (a as Record<string, string>) : undefined;
const newId = () => randomBytes(4).toString('hex');

const send = (client: Client, msg: ServerMessage) => client.send(msg);
const broadcast = (msg: ServerMessage) => {
  for (const client of clients) send(client, msg);
};

const save = () => writeKept(stateFile, JSON.stringify(state, null, 2));

// Terminal agents became a project's terminals: each keeps its session, as a tab, and is no longer an agent.
const shells = state.agents.filter((a) => (a.harness as string) === 'terminal');
for (const a of shells) {
  const project = state.projects.find((p) => p.id === a.projectId);
  if (project) await adoptTerminal(shell(project), a.id);
  logs.delete(a.id);
}
if (shells.length) {
  state.agents = state.agents.filter((a) => !shells.includes(a));
  save();
}

// The last command typed into each terminal, by id, for naming its tab. Not kept across a restart.
const typists = new Map<string, ReturnType<typeof typing>>();
const titlesOf = (ids: string[]) => Object.fromEntries(ids.flatMap((id) => (typists.get(id)?.last ? [[id, typists.get(id)!.last!]] : [])));

/** Tells everyone with one of a project's terminals open (and `also`) which terminals it has. */
async function tellTerms(project: ProjectRecord, also: Iterable<Client> = []) {
  const ids = await listTerminals(shell(project));
  const watching = new Set([...also, ...[...terminals.values(), ...streams.values()].filter((t) => t.projectId === project.id).flatMap((t) => [...t.viewers])]);
  for (const client of watching) send(client, { type: 'terms', projectId: project.id, ids, titles: titlesOf(ids) });
}

/** Persists projects and agents, then tells every client. */
const commit = () => {
  save();
  broadcast(snapshot());
};

/** Tells every registered phone, and forgets any that have since uninstalled. */
const notify = (kind: PushKind, agent: AgentRecord) => {
  // Not to a phone that cannot see the agent, nor asking one that is paused for an answer it cannot give.
  const left = state.phones.filter((p) => !sees(p, agent.projectId) || (kind === 'approval' && p.paused)).flatMap((p) => p.push ?? []);
  notifyAll(state.pushTokens.filter((t) => !left.includes(t)), kind, agent);
};
const notifyAll = (tokens: string[], kind: PushKind, agent: { id: string }) =>
  void push(tokens, kind, agent.id, { name: state.name, id: deviceId }).then((dead) => {
    if (!dead.length) return;
    state.pushTokens = state.pushTokens.filter((t) => !dead.includes(t));
    save();
  });

// Words as an agent writes them, sent a few times a second rather than word by word.
const deltas = new Map<string, { text: string; timer?: ReturnType<typeof setTimeout> }>();
const flushDeltas = (agentId: string) => {
  const held = deltas.get(agentId);
  if (!held) return;
  clearTimeout(held.timer);
  deltas.delete(agentId);
  broadcast({ type: 'delta', agentId, text: held.text });
};
const delta = (agent: AgentRecord, text: string) => {
  const held = deltas.get(agent.id) ?? { text: '' };
  held.text += text;
  held.timer ??= setTimeout(() => flushDeltas(agent.id), 80);
  deltas.set(agent.id, held);
};

// What people have asked to say to an agent once its turn ends. ponytail: kept in memory, so a
// restart of the server forgets it; write it beside the conversation if that proves to matter.
const queues = new Map<string, { text: string; images: ImageRef[]; from?: { agentId: string; name: string } }[]>();
const MAX_QUEUED = 10;
// Agents whose turn is being stopped. The turn they end is not followed by what was waiting, nor a "done" notification.
const stopping = new Set<string>();
const tellQueue = (agentId: string) =>
  broadcast({ type: 'queue', agentId, items: (queues.get(agentId) ?? []).map(({ text, images }) => ({ text, ...(images.length ? { images } : null) })) });

/** One agent says something to another: at once if it is idle, and when its turn ends if it is not. Throws a sentence for the sender if it cannot. */
function tellAgent(toId: string, fromId: string, text: string) {
  const [target, sender] = [state.agents.find((a) => a.id === toId), state.agents.find((a) => a.id === fromId)];
  if (!target || target.harness !== 'claude' || !sender) throw new Error('That agent is not there any more.');
  needSpace();
  const from = { agentId: sender.id, name: sender.name };
  if (!thinking.has(target.id)) return deliver(target, text, [], from);
  const waiting = queues.get(target.id) ?? [];
  if (waiting.length >= MAX_QUEUED) throw new Error(`${target.name} has as many messages waiting as can wait. Try again later.`);
  queues.set(target.id, [...waiting, { text, images: [], from }]);
  tellQueue(target.id);
}

/** Says something to an agent now: shows it in the conversation, and gives it to the agent. */
function deliver(agent: AgentRecord, text: string, pictures: { ref: ImageRef; mime: string; data: string }[], from?: { agentId: string; name: string }) {
  emit(agent, { type: 'user', text, ...(from ? { from } : null), ...(pictures.length ? { images: pictures.map((p) => p.ref) } : null) });
  thinking.add(agent.id);
  stopping.delete(agent.id); // a stop that came too late for the last turn is not for this one
  (running.get(agent.id) ?? start(agent)).send(text, pictures);
}

/** The pictures a waiting message held, read back from where they were kept. */
const picturesOf = (agent: AgentRecord, refs: ImageRef[]) =>
  refs.flatMap((ref) => {
    const bytes = readImage(agent.id, ref.id);
    return bytes ? [{ ref, mime: ref.mime, data: bytes.toString('base64') }] : [];
  });

/** Its turn is over: says the next thing that was waiting, if anything was. Resolves to whether it did. */
function sayNext(agent: AgentRecord) {
  const next = queues.get(agent.id)?.shift();
  if (!next) return false;
  tellQueue(agent.id);
  deliver(agent, next.text, picturesOf(agent, next.images), next.from);
  return true;
}

const tellMemories = () => broadcast({ type: 'memories', items: memories.list() });
const tellSkills = () => broadcast({ type: 'skills', items: skills.list() });
/** After the library changes: agents not mid-turn start over, so their next turn has it. Their conversations carry on. */
const freshSessions = () => {
  for (const [id, proc] of running) if (!thinking.has(id)) proc.stop();
};

// A repository fetched to choose skills from, kept a few minutes for the choice to be made. ponytail: in memory and
// one at a time per address; enough for a person picking, not for many phones adding at once.
const fetched = new Map<string, { root: string; timer: ReturnType<typeof setTimeout> }>();
async function fetchedRepo(clone: string, ref?: string) {
  const key = `${clone}#${ref ?? ''}`;
  const have = fetched.get(key);
  if (have && existsSync(have.root)) return have.root;
  const root = await fetchRepo(clone, ref);
  const timer = setTimeout(() => {
    rmSync(root, { recursive: true, force: true });
    fetched.delete(key);
  }, 10 * 60_000);
  timer.unref();
  fetched.set(key, { root, timer });
  return root;
}

/** Puts a bank's skills in the library, each fetched at the commit its signed list gives. A bank is a plugin whose manifest lists `skills`. */
async function importBank(name: string) {
  const list = (installed().find((m) => m.name === name) as { skills?: unknown } | undefined)?.skills;
  if (list === undefined) return;
  if (!isBank(list)) throw new Error(`${name} lists its skills in a way this Toto cannot read.`);
  const at = new Map<string, BankSkill[]>();
  for (const s of list) at.set(`${s.repo} ${s.commit}`, [...(at.get(`${s.repo} ${s.commit}`) ?? []), s]);
  let added = 0;
  for (const group of at.values()) {
    const root = await fetchRepo(parseRepo(group[0].repo)!.clone, group[0].commit);
    try {
      added += skills.add(root, group.map((s) => s.path.replace(/\/+$/, '')), `bank:${name}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  tellSkills();
  freshSessions();
  return added;
}
const tellTasks = () => {
  broadcast({ type: 'tasks', items: tasks.list() });
  broadcast({ type: 'tags', items: tasks.tags() });
};

/** Gives an agent a task to work on: said now, or when its turn ends if it is partway through one. */
function giveTask(agent: AgentRecord, task: ReturnType<typeof tasks.list>[number]) {
  const text = [
    `A task from your list: ${task.title}`,
    task.description,
    task.files.length ? `Files are attached to it: ${task.files.map((f) => f.name).join(', ')}. Use get_task_file with task ${task.id} to save one into the project.` : '',
    `This is task ${task.id}. Call done_task when you have finished it.`,
  ]
    .filter(Boolean)
    .join('\n\n');
  if (!thinking.has(agent.id)) return deliver(agent, text, []);
  const waiting = queues.get(agent.id) ?? [];
  if (waiting.length >= MAX_QUEUED) throw new Error('That agent has as many messages waiting as can wait. Let it catch up first.');
  queues.set(agent.id, [...waiting, { text, images: [] }]);
  tellQueue(agent.id);
}

const emit = (agent: AgentRecord, event: AgentEvent) => {
  if (event.type === 'tool_call' && event.name === 'Skill') {
    skills.used((event.input as { skill?: unknown } | null)?.skill, agent.id);
    tellSkills();
  }
  // A turn that was being stopped ends as a stop, whether Claude ended it as an error, which it does, or its processes were killed.
  const stopped = (event.type === 'done' || event.type === 'error') && stopping.delete(agent.id);
  // Claude ends a stopped turn as an error; it is not one. Older apps ignore `stopped` and see a quiet end.
  if (stopped) event = { type: 'done', isError: false, stopped: true };
  // Whatever was being written comes before whatever happened next.
  flushDeltas(agent.id);
  if (!logs.has(agent.id)) return; // deleted while its process was still winding down
  logs.get(agent.id)!.push(event);
  appendFileSync(logFile(agent.id), JSON.stringify(event) + '\n');
  broadcast({ type: 'event', agentId: agent.id, event, at: logs.get(agent.id)!.length - 1 });
  if (event.type === 'approval_request') {
    if (agent.mode === 'auto' && !asksUser(event.name)) running.get(agent.id)?.resolve(event.id, true);
    else notify('approval', agent);
  }
  if (event.type === 'done' || event.type === 'error') thinking.delete(agent.id);
  // What was waiting goes in when the turn ends, even when Claude died partway through it, or it would wait for ever.
  // One more thing waiting means it is not finished, so nobody needs telling it is.
  const over = event.type === 'done' || event.type === 'error';
  if (over && !stopped && !sayNext(agent) && event.type === 'done') notify('done', agent);
};

// Approvals left open by a previous run have nobody to answer to any more.
for (const agent of state.agents)
  for (const id of openApprovals(logs.get(agent.id)!)) emit(agent, { type: 'approval_resolved', id, allowed: false });

// ponytail: agents are direct children, so a server restart ends any turn in flight;
// the conversation itself resumes from its session id on the next prompt.
// A file an agent sends is a call to the `send_file` tool; once it has said it worked, this reads the
// file (as the project's user, so no more than the agent could read itself) and attaches it to the result.
const fileCalls = new Map<string, string>();
async function withFiles(agent: AgentRecord, user: string | undefined, e: AgentEvent): Promise<AgentEvent> {
  if (e.type === 'tool_call' && e.name.endsWith('__send_file') && typeof (e.input as any)?.path === 'string') fileCalls.set(e.id, (e.input as any).path);
  if (e.type !== 'tool_result' || !fileCalls.has(e.id)) return e;
  const path = fileCalls.get(e.id)!;
  fileCalls.delete(e.id);
  if (e.isError) return e;
  const bytes = await readAs(user, agent.cwd, resolve(agent.cwd, path), MAX_FILE);
  const file = bytes && saveFile(agent.id, bytes, path);
  return file ? { ...e, files: [file] } : { ...e, isError: true, output: `${path} could not be sent.` };
}
const chains = new Map<string, Promise<void>>();

const start = (agent: AgentRecord) => {
  const project = state.projects.find((p) => p.id === agent.projectId)!;
  const proc = startClaude({
    library: sharedSkills,
    cwd: agent.cwd,
    user: project.user,
    sessionId: agent.sessionId,
    onEvent: (e) => {
      // In order, even when sending a file means waiting to read it.
      chains.set(agent.id, (chains.get(agent.id) ?? Promise.resolve()).then(() => withFiles(agent, project.user, e)).then((out) => emit(agent, out)).catch(console.error));
    },
    keepImage: (mime, data) => saveImage(agent.id, mime, data),
    agent: { id: agent.id, apiUrl, apiToken: apiToken(token, project.id) },
    onDelta: (text) => delta(agent, text),
    onSession: (id) => {
      agent.sessionId = id;
      if (logs.has(agent.id)) commit();
    },
    onExit: () => {
      running.delete(agent.id);
      thinking.delete(agent.id);
      stopping.delete(agent.id);
    },
  });
  running.set(agent.id, proc);
  return proc;
};

const where = (agent: AgentRecord) => ({
  user: state.projects.find((p) => p.id === agent.projectId)?.user,
  cwd: agent.cwd,
  agentId: agent.id,
});

const unwatch = (terminalId: string, ws: Client) => {
  const stream = streams.get(terminalId);
  if (stream) {
    stream.joining.delete(ws);
    if (stream.viewers.delete(ws) && !stream.viewers.size && !stream.joining.size) {
      stream.stop();
      streams.delete(terminalId);
    }
  }
  const term = terminals.get(terminalId);
  if (!term?.viewers.delete(ws) || term.viewers.size) return;
  term.stop();
  terminals.delete(terminalId);
};

// A byte stream is sent in pieces this size, gathered over a few milliseconds so a burst of output is a few messages.
const RAW_PIECE = 48 * 1024;
const dim = (n: unknown, max: number) => Math.min(max, Math.max(10, Math.floor(Number(n)) || 10));

/** Opens a terminal for an app with an emulator: the screen as it is now, then everything the terminal prints. */
async function joinStream(ws: Client, project: ProjectRecord, id: string, cols: number, rows: number) {
  // Makes the session if there is none, and fits it to this viewer before it is described to them.
  await openTerminal(shell(project), id, cols, rows);
  let stream = streams.get(id);
  if (!stream) {
    const viewers = new Set<Client>();
    const joining = new Map<Client, Buffer[]>();
    let batch: Buffer[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      timer = undefined;
      const all = Buffer.concat(batch);
      batch = [];
      for (let at = 0; at < all.length; at += RAW_PIECE) {
        const data = all.subarray(at, at + RAW_PIECE).toString('base64');
        for (const viewer of viewers) send(viewer, { type: 'term_out', terminalId: id, data });
      }
    };
    const handle = streamTerminal(
      shell(project),
      id,
      (bytes) => {
        for (const queue of joining.values()) queue.push(bytes);
        if (!viewers.size) return;
        batch.push(bytes);
        timer ??= setTimeout(flush, 12);
      },
      () => {
        clearTimeout(timer);
        if (streams.get(id)?.viewers === viewers) streams.delete(id);
        void tellTerms(project, [...viewers, ...joining.keys()]);
      },
    );
    stream = { projectId: project.id, viewers, joining, ...handle };
    streams.set(id, stream);
  }
  if (stream.projectId !== project.id) return;
  const joining: Buffer[] = [];
  stream.joining.set(ws, joining);
  // Not before the session is being listened to, or what it printed in between would be lost.
  await stream.ready;
  const screen = await snapshotTerminal(shell(project), id);
  // Left, or the terminal ended, while the screen was being taken.
  if (streams.get(id) !== stream || stream.joining.get(ws) !== joining) return;
  send(ws, { type: 'term_out', terminalId: id, data: screen.toString('base64'), reset: true });
  for (const piece of joining) for (let at = 0; at < piece.length; at += RAW_PIECE) send(ws, { type: 'term_out', terminalId: id, data: piece.subarray(at, at + RAW_PIECE).toString('base64') });
  stream.joining.delete(ws);
  stream.viewers.add(ws);
  void tellTerms(project, [ws]);
}

/** Stops an agent and forgets it. The caller removes it from `state.agents`. */
const forget = (agent: AgentRecord) => {
  talk.dropAgent(agent.id);
  running.get(agent.id)?.stop();
  clearTimeout(deltas.get(agent.id)?.timer);
  deltas.delete(agent.id);
  queues.delete(agent.id);
  logs.delete(agent.id);
  rmSync(logFile(agent.id), { force: true });
  dropImages(agent.id);
};

/** Changes how agents are signed in to Claude, or signs them out, and lets everything know. */
async function signIn(credential: Credential | undefined) {
  if (credential) {
    writeKept(credentialFile, JSON.stringify(credential));
    useCredential(credential);
  } else {
    rmSync(credentialFile, { force: true });
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  }
  await Promise.all(state.projects.map((p) => installEnv(p.user, projectEnv(p)).catch(() => {})));
  // Agents already running hold the old sign-in; stopping them means their next turn starts with the new one.
  for (const proc of running.values()) proc.stop();
  commit();
}

/** After a plugin or its sign-in changes: agents get the new variables, and ones not mid-turn start over with the new plugins. */
async function refreshAgents() {
  plugged();
  await Promise.all(state.projects.map((p) => installEnv(p.user, projectEnv(p)).catch(() => {})));
  for (const [id, proc] of running) if (!thinking.has(id)) proc.stop();
  broadcast(snapshot());
}

/** The plugin an owner's message names, if it is one that is installed. */
function installedPlugin(ws: Client, name: unknown) {
  if (ws.phone) throw new Error('Only the phone that set this Toto up can change its plugins.');
  const found = isPluginName(name) ? installed().find((m) => m.name === name) : undefined;
  if (!found) throw new Error('That plugin is not installed.');
  return found;
}

async function handle(msg: ClientMessage, ws: Client) {
  mayDo(ws.phone, msg);
  const agent = 'agentId' in msg ? state.agents.find((a) => a.id === msg.agentId) : undefined;
  switch (msg?.type) {
    case 'share': {
      if (ws.phone) throw new Error('Only the phone that set this Toto up can share it.');
      if (!isName(msg.name)) throw new Error('Say whose phone it is, in 60 characters or fewer.');
      if (livePhones().length >= MAX_PHONES) throw new Error('This Toto is shared with as many phones as it allows. Remove one first.');
      const phone: PhoneRecord = { id: newId(), name: msg.name.trim(), key: randomBytes(16).toString('hex'), added: Date.now(), invite: Date.now() + INVITE_FOR };
      state.phones.push(phone);
      commit();
      return send(ws, { type: 'invite', phoneId: phone.id, secret: phone.key, deviceId, relayKey, address: lanAddress(), relay: relayUrl ?? '', name: state.name, expires: phone.invite! });
    }
    case 'revoke': {
      if (ws.phone) throw new Error('Only the phone that set this Toto up can remove a phone.');
      const gone = state.phones.find((p) => p.id === msg.phoneId);
      if (!gone) return;
      state.phones = state.phones.filter((p) => p !== gone);
      // It stops being told about agents, and anything it has open is closed now, not at its next message.
      state.pushTokens = state.pushTokens.filter((t) => !gone.push?.includes(t));
      for (const client of [...clients]) if (client.phone === gone) client.close();
      return commit();
    }
    case 'set_access': {
      if (ws.phone) throw new Error('Only the phone that set this Toto up can change what another phone may do.');
      const phone = state.phones.find((p) => p.id === msg.phoneId);
      if (!phone) throw new Error('That phone is not shared with any more.');
      if (msg.projects !== undefined && !(Array.isArray(msg.projects) && msg.projects.every((id) => typeof id === 'string'))) throw new Error('Pick the projects it may see.');
      phone.projects = msg.projects && state.projects.filter((p) => msg.projects!.includes(p.id)).map((p) => p.id);
      phone.paused = msg.paused === true || undefined;
      commit();
      // Its connections start again, so what it holds is what it may now see and not what it saw before.
      for (const client of [...clients]) if (client.phone === phone) client.close();
      return;
    }
    case 'sync':
      if (!state.claimed) {
        state.claimed = true;
        save();
      }
      send(ws, snapshot());
      // A history only grows, so a phone that has the first `have` events of one needs only the rest.
      // One that has none of it, or a count that makes no sense (more than there are), gets the last
      // `tail` and can ask for earlier ones when they are wanted.
      const tail = Number.isInteger(msg.tail) && msg.tail! > 0 ? msg.tail! : Infinity;
      for (const [agentId, log] of logs) {
        const had = msg.have && typeof msg.have === 'object' && Object.hasOwn(msg.have, agentId) ? msg.have[agentId] : 0;
        const from = Number.isInteger(had) && had > 0 && had <= log.length ? had : Math.max(0, log.length - tail);
        send(ws, { type: 'history', agentId, from });
        for (let i = from; i < log.length; i++) send(ws, { type: 'event', agentId, event: log[i], at: i });
      }
      send(ws, { type: 'memories', items: memories.list() });
      send(ws, { type: 'skills', items: skills.list() });
      send(ws, { type: 'tasks', items: tasks.list() });
      send(ws, { type: 'tags', items: tasks.tags() });
      send(ws, { type: 'drafts', items: Object.fromEntries(state.agents.filter((a) => a.draft).map((a) => [a.id, a.draft!])) });
      // Every agent's, empty ones too: a phone that was away when a line emptied still shows what was in it.
      for (const agent of state.agents) send(ws, { type: 'queue', agentId: agent.id, items: (queues.get(agent.id) ?? []).map(({ text, images }) => ({ text, ...(images.length ? { images } : null) })) });
      return send(ws, { type: 'synced' });
    case 'older': {
      const log = logs.get(msg.agentId);
      if (!log || !Number.isInteger(msg.before)) throw new Error('That conversation is not here any more.');
      const before = Math.min(Math.max(msg.before, 0), log.length);
      // A hundred events, or fewer if they are big: a message the relay will pass on.
      let from = before;
      for (let size = 0; from > 0 && before - from < 100; from--) {
        size += JSON.stringify(log[from - 1]).length;
        if (size > 100_000 && from < before) break;
      }
      return send(ws, { type: 'older', agentId: msg.agentId, from, events: log.slice(from, before) });
    }
    case 'ping':
      return send(ws, { type: 'pong', name: state.name });
    case 'rename_device':
      if (!isName(msg.name)) throw new Error('A name needs to be between 1 and 60 characters.');
      state.name = msg.name.trim();
      return commit();
    case 'claude_login':
      return send(ws, { type: 'claude_login', url: await startLogin() });
    case 'claude_code': {
      if (typeof msg.code !== 'string' || !msg.code.trim() || msg.code.length > 2000) throw new Error('Paste the code the sign-in page showed you.');
      return signIn({ kind: 'oauth_token', value: await finishLogin(msg.code) });
    }
    case 'claude_key': {
      if (typeof msg.key !== 'string' || !/^sk-ant-[\w-]{20,}$/.test(msg.key.trim())) throw new Error('That does not look like an Anthropic API key. They start with sk-ant-.');
      // Try it before keeping it, so a mistyped key is caught here and not by the first agent.
      const before = { key: process.env.ANTHROPIC_API_KEY, token: process.env.CLAUDE_CODE_OAUTH_TOKEN };
      useCredential({ kind: 'api_key', value: msg.key.trim() });
      if (await credentialsWork()) return signIn({ kind: 'api_key', value: msg.key.trim() });
      delete process.env.ANTHROPIC_API_KEY;
      if (before.key) process.env.ANTHROPIC_API_KEY = before.key;
      if (before.token) process.env.CLAUDE_CODE_OAUTH_TOKEN = before.token;
      throw new Error('Claude did not accept that key.');
    }
    case 'claude_logout':
      await cancelLogin();
      return signIn(undefined);
    case 'register_push':
      if (!isPushToken(msg.token)) return;
      // Remembered against the phone too, so removing the phone stops its notifications.
      if (ws.phone && !ws.phone.push?.includes(msg.token)) ws.phone.push = [...(ws.phone.push ?? []), msg.token].slice(-3);
      if (state.pushTokens.includes(msg.token)) return save();
      // The newest few: a phone gets a fresh token now and then, and old ones would otherwise pile up.
      state.pushTokens = [...state.pushTokens, msg.token].slice(-10);
      return save();
    case 'unregister_push':
      if (!isPushToken(msg.token)) return;
      // The owner's phone has no record of its own and may take back any token; a phone shared in, only its own.
      if (ws.phone && !ws.phone.push?.includes(msg.token)) return;
      state.pushTokens = state.pushTokens.filter((t) => t !== msg.token);
      for (const phone of state.phones) phone.push = phone.push?.filter((t) => t !== msg.token);
      return save();
    case 'create_project': {
      if (!isName(msg.name) || typeof msg.repo !== 'string') throw new Error('A project needs a name and a repository.');
      needSpace();
      const id = newId();
      const { user, dir } = await createProject(id, msg.repo.trim(), state.identity, projectEnv({ id }));
      // A new project user starts off the local network; toto-priv saw to that when it made the user.
      state.projects.push({ id, name: msg.name.trim(), repo: msg.repo.trim(), user, dir, lan: user ? false : undefined });
      void setUpPlugins(user);
      return commit();
    }
    case 'set_identity': {
      if (!isGitValue(msg.name) || !isGitValue(msg.email) || !msg.email.includes('@'))
        throw new Error('Enter a name and an email address.');
      state.identity = { name: msg.name.trim(), email: msg.email.trim() };
      commit();
      for (const project of state.projects) await applyIdentity(project, state.identity);
      return;
    }
    case 'set_lan': {
      const project = state.projects.find((p) => p.id === msg.projectId);
      if (!project?.user) return;
      // Change the firewall first, so the app never shows a state the device is not in.
      await setLan(project.user, msg.allow === true);
      project.lan = msg.allow === true;
      return commit();
    }
    case 'delete_project': {
      const project = state.projects.find((p) => p.id === msg.projectId);
      if (!project) return;
      // Out of state first, so nothing new can start in it while its files go.
      // Together, so a project is not half gone from the database if the server stops in between.
      transaction(db, () => {
        memories.forget([project.id, ...state.agents.filter((a) => a.projectId === project.id).map((a) => a.id)]);
        tasks.removeProject(project.id);
      });
      tellMemories();
      tellTasks();
      state.agents.filter((a) => a.projectId === project.id).forEach(forget);
      // A project without a user of its own shares tmux with the server, so its sessions would outlive it.
      for (const id of await listTerminals(shell(project))) await killTerminal(shell(project), id);
      state.agents = state.agents.filter((a) => a.projectId !== project.id);
      state.projects = state.projects.filter((p) => p !== project);
      commit();
      return removeProject(project.id, project.user);
    }
    case 'delete_agent': {
      if (!agent) return;
      transaction(db, () => {
        memories.forget([agent.id]);
        tasks.unassign(agent.id);
      });
      tellMemories();
      tellTasks();
      forget(agent);
      state.agents = state.agents.filter((a) => a !== agent);
      commit();
      const project = state.projects.find((p) => p.id === agent.projectId);
      if (agent.worktree && project) await removeWorktree(project, agent.cwd);
      return;
    }
    case 'create_agent': {
      const project = state.projects.find((p) => p.id === msg.projectId);
      if (!project || !isName(msg.name) || !isMode(msg.mode)) throw new Error('An agent needs a project and a name.');
      needSpace();
      const harness = 'claude';
      const id = newId();
      const cwd = msg.worktree === true ? await addWorktree(project, id) : project.dir;
      logs.set(id, []);
      state.agents.push({ id, projectId: project.id, name: msg.name.trim(), harness, mode: msg.mode, worktree: msg.worktree === true, cwd });
      return commit();
    }
    case 'draft': {
      if (!agent || typeof msg.text !== 'string' || msg.text.length > 20_000) return;
      agent.draft = msg.text || undefined;
      save();
      for (const client of clients) if (client !== ws) send(client, { type: 'draft', agentId: agent.id, text: msg.text });
      return;
    }
    case 'term_list': {
      const project = state.projects.find((p) => p.id === msg.projectId);
      if (!project) throw new Error('This project is no longer on this Toto.');
      const ids = await listTerminals(shell(project));
      return send(ws, { type: 'terms', projectId: project.id, ids, titles: titlesOf(ids) });
    }
    case 'term_open': {
      const project = state.projects.find((p) => p.id === msg.projectId);
      const id = msg.terminalId;
      if (!project || !isTerminalId(id)) return;
      if (msg.raw === true) {
        if (ws.phone?.paused && !streams.has(id) && !terminals.has(id) && !(await listTerminals(shell(project))).some((t) => t === id)) throw new Error('This phone is paused. It can watch the terminals there are, but not open new ones.');
        return joinStream(ws, project, id, dim(msg.cols, 300), dim(msg.rows, 100));
      }
      let term = terminals.get(id);
      if (term && term.projectId !== project.id) return;
      // Opening a tab that is not there makes one, which a paused phone may not.
      if (ws.phone?.paused && !term && !(await listTerminals(shell(project))).some((t) => t === id)) throw new Error('This phone is paused. It can watch the terminals there are, but not open new ones.');
      await openTerminal(shell(project), id, dim(msg.cols, 300), dim(msg.rows, 100));
      term = terminals.get(id);
      if (!term) {
        const viewers = new Set<Client>();
        const watching = watchTerminal(
          shell(project),
          id,
          (screen) => {
            const open = terminals.get(id);
            if (open) open.screen = screen;
            for (const viewer of viewers) send(viewer, { type: 'term', terminalId: id, ...screen });
          },
          () => {
            if (terminals.get(id)?.viewers === viewers) terminals.delete(id);
            void tellTerms(project, viewers);
          },
        );
        term = { projectId: project.id, viewers, ...watching };
        terminals.set(id, term);
      }
      const fresh = !term.viewers.size;
      term.viewers.add(ws);
      if (term.screen) send(ws, { type: 'term', terminalId: id, ...term.screen });
      // A new tab, or one somebody else has just opened, should show on every phone looking at this project's terminals.
      if (fresh) void tellTerms(project, [ws]);
      return;
    }
    case 'term_close':
      return unwatch(msg.terminalId, ws);
    case 'term_kill': {
      const project = state.projects.find((p) => p.id === msg.projectId);
      if (!project || !isTerminalId(msg.terminalId)) return;
      await killTerminal(shell(project), msg.terminalId);
      typists.delete(msg.terminalId);
      return tellTerms(project, [ws]);
    }
    case 'term_input': {
      // Only into a terminal this client has open, which is also what gives us somewhere to send it.
      const term = terminals.get(msg.terminalId);
      if (!term?.viewers.has(ws)) return;
      const text = typeof msg.text === 'string' ? msg.text.slice(0, 10_000) : undefined;
      if (!typists.has(msg.terminalId)) typists.set(msg.terminalId, typing());
      const project = state.projects.find((p) => p.id === term.projectId);
      if (typists.get(msg.terminalId)!.feed(text, msg.key) && project) void tellTerms(project);
      return term.type(text, msg.key);
    }
    case 'term_raw': {
      // Whatever an emulator sends for its keys, as it sends it, into a terminal this client has open.
      const stream = streams.get(msg.terminalId);
      if (!stream?.viewers.has(ws) || typeof msg.data !== 'string') return;
      const text = msg.data.slice(0, 10_000);
      if (!typists.has(msg.terminalId)) typists.set(msg.terminalId, typing());
      const project = state.projects.find((p) => p.id === stream.projectId);
      if (typists.get(msg.terminalId)!.feed(text) && project) void tellTerms(project);
      return stream.type(text);
    }
    case 'term_resize': {
      const stream = streams.get(msg.terminalId);
      if (!stream?.viewers.has(ws)) return;
      return stream.resize(dim(msg.cols, 300), dim(msg.rows, 100));
    }
    case 'image': {
      const bytes = readImage(msg.agentId, msg.id);
      if (!bytes) throw new Error('That picture is no longer on this Toto.');
      // In pieces small enough for the relay, which will not pass a large message.
      const of = Math.ceil(bytes.length / IMAGE_PIECE);
      for (let at = 0; at < of; at++)
        send(ws, { type: 'image', agentId: msg.agentId, id: msg.id, at, of, data: bytes.subarray(at * IMAGE_PIECE, (at + 1) * IMAGE_PIECE).toString('base64') });
      return;
    }
    case 'file': {
      const bytes = readFile(msg.agentId, msg.id);
      if (!bytes) throw new Error('That file is no longer on this Toto.');
      const of = Math.ceil(bytes.length / IMAGE_PIECE);
      for (let at = 0; at < of; at++)
        send(ws, { type: 'file', agentId: msg.agentId, id: msg.id, at, of, data: bytes.subarray(at * IMAGE_PIECE, (at + 1) * IMAGE_PIECE).toString('base64') });
      return;
    }
    case 'upload': {
      if (typeof msg.id !== 'string' || !/^[0-9a-f]{16}$/.test(msg.id) || typeof msg.data !== 'string') return;
      if (!Number.isInteger(msg.at) || !Number.isInteger(msg.of) || msg.at < 0 || msg.at >= msg.of || msg.of > 400) return;
      const uploads = (ws.uploads ??= new Map());
      const pieces = uploads.get(msg.id) ?? [];
      pieces[msg.at] = msg.data;
      uploads.set(msg.id, pieces);
      // One client may not hold more than a few pictures' worth in memory at once.
      let held = 0;
      for (const p of uploads.values()) for (const piece of p) held += piece?.length ?? 0;
      if (held > 4 * MAX_IMAGE) {
        ws.uploads = undefined;
        throw new Error('Those pictures are too large to send.');
      }
      return;
    }
    case 'prompt': {
      if (agent?.harness !== 'claude' || typeof msg.text !== 'string') return;
      needSpace();
      const sent = Array.isArray(msg.images) ? msg.images.slice(0, 6) : [];
      const pictures = sent.flatMap((p) => {
        const data = ws.uploads?.get(p?.id)?.join('');
        ws.uploads?.delete(p?.id);
        const ref = data ? saveImage(agent.id, p.mime, data) : undefined;
        return ref && data ? [{ ref, mime: ref.mime, data }] : [];
      });
      if (sent.length && pictures.length < sent.length) throw new Error('A picture did not arrive whole, or is not one this Toto can take. Nothing was sent; try again.');
      if (!msg.text.trim() && !pictures.length) return;
      if (msg.later === true && thinking.has(agent.id)) {
        const waiting = queues.get(agent.id) ?? [];
        if (waiting.length >= MAX_QUEUED) throw new Error('That is as many messages as can wait. Let it catch up first.');
        queues.set(agent.id, [...waiting, { text: msg.text, images: pictures.map((p) => p.ref) }]);
        return tellQueue(agent.id);
      }
      return deliver(agent, msg.text, pictures);
    }
    case 'steer': {
      const waiting = queues.get(msg.agentId);
      const [next] = agent && waiting && Number.isInteger(msg.index) && waiting[msg.index] ? waiting.splice(msg.index, 1) : [];
      if (!agent || !next) return;
      tellQueue(agent.id);
      return deliver(agent, next.text, picturesOf(agent, next.images), next.from);
    }
    case 'unqueue': {
      const waiting = queues.get(msg.agentId);
      if (!agent || !waiting || !Number.isInteger(msg.index) || !waiting[msg.index]) return;
      waiting.splice(msg.index, 1);
      return tellQueue(agent.id);
    }
    case 'interrupt': {
      if (!agent || !thinking.has(agent.id) || !running.has(agent.id)) return;
      const again = stopping.has(agent.id);
      stopping.add(agent.id);
      running.get(agent.id)!.interrupt();
      // Claude is asked to stop. One that is stuck (in a tool that does not end, or with nowhere to write) never
      // answers, so if the turn is still going after a few seconds, or the person asks again, what it started is killed.
      const project = state.projects.find((p) => p.id === agent.projectId);
      const kill = () => thinking.has(agent.id) && stopping.has(agent.id) && void killAgent(project?.user, agent.cwd, agent.id).catch((err) => console.error(`stopping ${agent.name}: ${err.message}`));
      return again ? kill() : void setTimeout(kill, 8_000).unref();
    }
    case 'approve':
      if (agent && typeof msg.id === 'string') running.get(agent.id)?.resolve(msg.id, msg.allow === true, answersOf(msg.answers));
      return;
    case 'set_mode':
      if (!agent || !isMode(msg.mode)) return;
      agent.mode = msg.mode;
      commit();
      if (agent.mode === 'auto')
        for (const id of openApprovals(logs.get(agent.id)!)) {
          const asked = logs.get(agent.id)!.find((e) => e.type === 'approval_request' && e.id === id);
          if (!(asked?.type === 'approval_request' && asksUser(asked.name))) running.get(agent.id)?.resolve(id, true);
        }
      return;
    case 'plugin_install':
      if (ws.phone) throw new Error('Only the phone that set this Toto up can change its plugins.');
      if (!isPluginName(msg.name)) throw new Error('That is not a plugin name.');
      needSpace();
      follow();
      await installPlugin(msg.name);
      progress = undefined;
      await importBank(msg.name);
      for (const p of state.projects) void setUpPlugins(p.user);
      return refreshAgents();
    case 'plugin_remove': {
      const { name, login } = installedPlugin(ws, msg.name);
      await cancelPluginLogin(name);
      if (login) keepToken(login.env, undefined);
      await removePlugin(name);
      return refreshAgents();
    }
    case 'plugin_login': {
      const { name, login } = installedPlugin(ws, msg.name);
      if (!login?.run) throw new Error(login ? 'That plugin is signed in to with a token. Make one and paste it.' : 'That plugin has no sign-in.');
      const shown = await startPluginLogin({ run: login.run, url: login.url!, code: login.code!, token: login.token! }, name, (token, why) => {
        if (!token) return send(ws, { type: 'failed', message: why ?? 'The sign-in did not finish.' });
        keepToken(login.env, token);
        void refreshAgents();
      });
      return send(ws, { type: 'plugin_login', name, ...shown });
    }
    case 'skill_read':
      return send(ws, { type: 'skill', name: msg.name, text: skills.read(msg.name) });
    case 'skill_save':
      skills.save(msg.name, msg.text);
      freshSessions();
      return tellSkills();
    case 'skill_delete':
      skills.remove(msg.name);
      freshSessions();
      return tellSkills();
    case 'skills_find': {
      const repo = parseRepo(msg.repo);
      if (!repo) throw new Error('That is not a GitHub address. It looks like https://github.com/owner/repository, or a folder in one.');
      const root = await fetchedRepo(repo.clone, repo.ref);
      const items = skills.offered(root, repo.path);
      if (!items.length) throw new Error('There are no skills there: no folder with a SKILL.md in it.');
      return send(ws, { type: 'skills_found', repo: msg.repo, items });
    }
    case 'skills_add': {
      const repo = parseRepo(msg.repo);
      if (!repo || !Array.isArray(msg.paths) || !msg.paths.every((p) => typeof p === 'string')) throw new Error('Pick the skills to add.');
      skills.add(await fetchedRepo(repo.clone, repo.ref), msg.paths, msg.repo.trim());
      freshSessions();
      return tellSkills();
    }
    case 'memory_save': {
      // Where it is kept has to be somewhere there is: a project or an agent that exists.
      const scoped = msg.layer === 'project' ? state.projects.some((p) => p.id === msg.scope) : msg.layer === 'agent' ? state.agents.some((a) => a.id === msg.scope) : true;
      if (!scoped) throw new Error('That project or agent is not there any more.');
      memories.save(msg, { by: 'you' }, typeof msg.id === 'string' ? msg.id : undefined);
      return tellMemories();
    }
    case 'memory_accept':
      memories.accept(msg.id);
      return tellMemories();
    case 'memory_delete':
      memories.remove(msg.id, { by: 'you' });
      return tellMemories();
    case 'task_save': {
      const project = state.projects.find((p) => p.id === msg.projectId);
      const worker = msg.agentId ? state.agents.find((a) => a.id === msg.agentId) : undefined;
      if (!project) throw new Error('That project is not there any more.');
      if (msg.agentId && worker?.projectId !== project.id) throw new Error('That agent does not work in that project.');
      const input = { title: msg.title, description: msg.description, projectId: project.id, agentId: worker?.id, state: msg.state, tags: msg.tags };
      if (typeof msg.id === 'string') tasks.update(msg.id, input);
      else tasks.create(input, 'you');
      return tellTasks();
    }
    case 'tag_color':
      tasks.setColor(msg.name, msg.color);
      return tellTasks();
    case 'tag_rename':
      tasks.renameTag(msg.name, msg.to);
      return tellTasks();
    case 'tag_delete':
      tasks.deleteTag(msg.name);
      return tellTasks();
    case 'task_delete':
      tasks.remove(msg.id);
      return tellTasks();
    case 'task_attach': {
      const pieces = ws.uploads?.get(msg.upload);
      ws.uploads?.delete(msg.upload);
      if (!pieces || typeof msg.name !== 'string') throw new Error('That file did not arrive whole. Try again.');
      const data = pieces.join('');
      if (data.length > (MAX_FILE * 4) / 3 + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error('That file is larger than 10 MB.');
      tasks.addFile(msg.id, Buffer.from(data, 'base64'), msg.name);
      return tellTasks();
    }
    case 'task_detach':
      tasks.removeFile(msg.id, msg.fileId);
      return tellTasks();
    case 'task_file': {
      const bytes = tasks.readFile(msg.taskId, msg.id);
      if (!bytes) throw new Error('That file is no longer on this Toto.');
      const of = Math.ceil(bytes.length / IMAGE_PIECE);
      for (let at = 0; at < of; at++)
        send(ws, { type: 'file', agentId: msg.taskId, id: msg.id, at, of, data: bytes.subarray(at * IMAGE_PIECE, (at + 1) * IMAGE_PIECE).toString('base64') });
      return;
    }
    case 'task_push': {
      const task = tasks.get(msg.id);
      const worker = state.agents.find((a) => a.id === msg.agentId);
      if (!task) throw new Error('That task is not there any more.');
      if (worker?.harness !== 'claude') throw new Error('A task can be given to a chat agent. Pick one.');
      const pushed = tasks.update(task.id, { title: task.title, description: task.description, projectId: worker.projectId, agentId: worker.id, state: 'working' });
      tellTasks();
      return giveTask(worker, pushed);
    }
    case 'set_link': {
      if (ws.phone) throw new Error('Only the phone that set this Toto up can connect agents.');
      const [x, y] = [state.agents.find((a) => a.id === msg.a), state.agents.find((a) => a.id === msg.b)];
      if (!x || !y) throw new Error('One of those agents is not there any more.');
      talk.setLink(x.id, y.id, msg.level);
      return broadcast(snapshot());
    }
    case 'set_flag':
      if (ws.phone) throw new Error('Only the phone that set this Toto up can change its settings.');
      setFlag(msg.name, msg.on);
      return broadcast(snapshot());
    case 'plugin_token': {
      const { login } = installedPlugin(ws, msg.name);
      if (!login?.paste) throw new Error('That plugin is not signed in to with a token.');
      const also = checkAlso(login, msg.also);
      keepToken(login.env, await checkToken(login, msg.token, also));
      for (const [name, value] of Object.entries(also)) keepToken(name, value);
      return refreshAgents();
    }
    case 'plugin_logout': {
      const { name, login } = installedPlugin(ws, msg.name);
      await cancelPluginLogin(name);
      if (login) for (const name of [login.env, ...(login.paste?.also ?? []).map((f) => f.env)]) keepToken(name, undefined);
      return refreshAgents();
    }
    case 'disk_usage':
      if (ws.phone) throw new Error('Only the phone that set this Toto up can see this.');
      return send(ws, { type: 'disk_usage', usage: await diskUsage(state.projects, dataDir) });
    case 'clean_disk': {
      if (ws.phone) throw new Error('Only the phone that set this Toto up can do this.');
      const before = readDisk(dataDir).free;
      await cleanDisk(state.projects);
      const usage = await diskUsage(state.projects, dataDir);
      watchDisk();
      return send(ws, { type: 'disk_usage', usage, freed: Math.max(0, usage.disk.free - before) });
    }
    case 'expand_disk': {
      if (ws.phone) throw new Error('Only the phone that set this Toto up can do this.');
      if (cardRoom() === undefined) throw new Error(resizePending() ? 'That is already set up. It finishes when this Toto restarts.' : 'There is no room on this Toto’s card beyond what it already uses.');
      await expandRootfs();
      return send(ws, { type: 'stats', stats: await readStats(dataDir) });
    }
    case 'reboot':
      if (ws.phone) throw new Error('Only the phone that set this Toto up can restart it.');
      // As with an update: a restart would cut off whatever an agent is in the middle of.
      if (thinking.size) throw new Error('Agents are working. Restart when they have finished.');
      return void (await reboot());
    case 'stats':
      if (ws.phone) throw new Error('Only the phone that set this Toto up can see this.');
      return send(ws, { type: 'stats', stats: await readStats(dataDir) });
    case 'job_log':
      if (ws.phone) throw new Error('Only the phone that set this Toto up can see this.');
      return send(ws, { type: 'job_log', lines: readLog() });
    case 'display_log':
      if (ws.phone) throw new Error('Only the phone that set this Toto up can see this.');
      return send(ws, { type: 'display_log', text: await displayLog() });
    case 'check_update':
      await Promise.all([checkForUpdate(), checkForPlugins()]);
      return send(ws, snapshot());
    case 'update': {
      if (container) throw new Error('This Toto runs in a container. Pull a newer image to update it.');
      // The install restarts the server, which would cut off anything mid-thought.
      if (thinking.size) throw new Error('Agents are working. Update when they have finished.');
      updating = true;
      follow();
      broadcast(snapshot());
      try {
        await startUpdate();
      } catch (err) {
        updating = false;
        broadcast(snapshot());
        throw err;
      }
      return;
    }
    default:
      // An app newer than this server asking for something added since. Say so: silence leaves it waiting for ever.
      throw new Error('This Toto does not know how to do that yet. It needs updating.');
  }
}

/**
 * One client connection, over any transport that carries text frames. Runs the handshake, then
 * turns sealed frames into client messages and server messages into sealed frames.
 */
function accept(wire: { send: (frame: string) => void; close: () => void }) {
  let secure: ReturnType<typeof session> | undefined;
  let client: Client | undefined;
  // Who is calling, when it is not the owner, and whether all they hold is an unused invitation.
  let phone: PhoneRecord | undefined;
  let invited = false;
  const closed = () => {
    if (!client) return;
    clients.delete(client);
    for (const terminalId of new Set([...terminals.keys(), ...streams.keys()])) unwatch(terminalId, client);
    client = undefined;
  };
  const receive = (raw: string) => {
    try {
      const frame: Frame = JSON.parse(raw);
      if (frame.t === 'hello' && !secure) {
        if (frame.p !== undefined) {
          phone = livePhones().find((p) => p.id === frame.p);
          // Told plainly, so a phone whose access was taken away can say so instead of "offline".
          // It gives nothing away: the caller already knows the id, and without the key learns no more.
          if (!phone) {
            wire.send(JSON.stringify({ t: 'refused' } satisfies Frame));
            return wire.close();
          }
          invited = !!phone.invite;
        }
        const nonce = randomBytes(NONCE_BYTES).toString('hex');
        secure = session(phone ? keysFromToken(phone.key).psk : psk, 'device', frame.n, nonce);
        return wire.send(JSON.stringify({ t: 'hello', n: nonce } satisfies Frame));
      }
      if (frame.t !== 'data' || !secure) throw new Error('unexpected frame');
      const msg: ClientMessage = JSON.parse(secure.open(frame.b));
      if (!msg || typeof msg !== 'object') throw new Error('not a message');
      // A phone removed since it connected has no business here, whatever it holds.
      if (phone && !state.phones.includes(phone)) throw new Error('removed');
      if (!client) {
        // Opening a frame is the proof that this client holds the key. Until now it was sent nothing.
        const { seal } = secure;
        client = {
          phone,
          send: (m) => {
            // Every message to a phone goes through here, so this is the one place what it may see is decided.
            const seen = view(phone, m);
            if (seen) wire.send(JSON.stringify({ t: 'data', b: seal(JSON.stringify(seen)) } satisfies Frame));
          },
          close: () => {
            closed();
            wire.close();
          },
        };
        // Someone holding only an invitation is told nothing that is broadcast.
        if (!invited) clients.add(client);
      }
      if (invited) {
        // An invitation does one thing, once: it is swapped for a key nobody else has seen. So a
        // photograph of the QR code is worthless afterwards, and two phones cannot both use it.
        if (msg.type !== 'join' || !phone?.invite || phone.invite < Date.now()) throw new Error('spent');
        phone.key = randomBytes(16).toString('hex');
        phone.added = Date.now();
        delete phone.invite;
        commit();
        client.send({ type: 'joined', secret: phone.key });
        return client.close();
      }
      const to = client;
      handle(msg, to).catch((err) => send(to, { type: 'failed', message: err.message }));
    } catch {
      // Anything malformed or that fails to open ends the connection; a session cannot recover from it.
      closed();
      wire.close();
    }
  };
  return { receive, closed };
}

// --- Local network: clients connect straight to us.
const wss = new WebSocketServer({ port, maxPayload: 1 << 20 });
wss.on('connection', (ws) => {
  const conn = accept({
    send: (frame) => void (ws.readyState === ws.OPEN && ws.send(frame)),
    close: () => ws.close(),
  });
  ws.on('message', (raw) => conn.receive(String(raw)));
  ws.on('close', conn.closed);
});

// --- Relay: we hold one outbound connection, and the relay multiplexes clients over it. Each of
// our frames is wrapped as { c: client id, m: frame }; { c, t: 'close' } ends that client either way.
function dialRelay() {
  const ws = new WebSocket(`${relayUrl}/v1/${deviceId}?role=device&k=${relayKey}`);
  const conns = new Map<string, ReturnType<typeof accept>>();
  const tell = (msg: object) => void (ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg)));
  // A half-dead connection looks open forever, so check it answers.
  const beat = keepalive(ws, () => lost());
  let over = false;
  const lost = () => {
    if (over) return;
    over = true;
    beat.stop();
    for (const conn of conns.values()) conn.closed();
    // Not waited on: closing a connection that has gone silent never finishes, and the next one must not depend on it.
    try {
      ws.close();
    } catch {}
    // ponytail: fixed retry. Add backoff with jitter if many devices ever reconnect at once.
    setTimeout(dialRelay, 5_000);
  };
  ws.onopen = () => console.log('relay: connected');
  ws.onmessage = ({ data }) => {
    if (data === 'pong') return beat.heard();
    let msg: { c?: unknown; t?: unknown; m?: unknown };
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }
    const c = msg.c;
    // The relay passing on that a release was published. Worth a look; nothing is taken on its word.
    if (c === undefined && msg.t === 'update') return void Promise.all([checkForUpdate(), checkForPlugins()]);
    if (typeof c !== 'string') return;
    if (msg.t === 'close') {
      conns.get(c)?.closed();
      return void conns.delete(c);
    }
    if (typeof msg.m !== 'string') return;
    let conn = conns.get(c);
    if (!conn) {
      conn = accept({
        send: (frame) => tell({ c, m: frame }),
        close: () => {
          conns.delete(c);
          tell({ c, t: 'close' });
        },
      });
      conns.set(c, conn);
    }
    conn.receive(msg.m);
  };
  ws.onerror = () => {}; // 'close' follows and does the work
  ws.onclose = lost;
}
if (relayUrl) dialRelay();

// --- Bluetooth: how a phone sets this device up before it can be reached any other way.
//
// A phone can only find this device while it is advertising, and it advertises only when there
// is a reason to: it has no owner yet, someone at the device has opened pairing mode, or it has
// lost its network and its owner needs a way back in.
const lanIp = () => {
  for (const addresses of Object.values(networkInterfaces()))
    for (const a of addresses ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  return undefined;
};
// In a container the address it can see is not one a phone can use, so it can be told its real one.
const lanAddress = () => (process.env.TOTO_ADDRESS ? `ws://${process.env.TOTO_ADDRESS}` : `ws://${lanIp() ?? `${hostname()}.local`}:${port}`);

// Pairing mode, opened by hand at the device: for a while, a new phone may claim it as if it had no owner.
let pairingUntil = 0;
const pairing = () => Date.now() < pairingUntil;
const openToClaim = () => !state.claimed || pairing();

// What the device says about itself is read without any waiting, so the network it is on is looked up ahead of time.
let wifiNow: string | null = null;
let offlineSince: number | undefined;
let bluetooth: Awaited<ReturnType<typeof startBluetooth>>;
const visible = () => openToClaim() || (offlineSince !== undefined && Date.now() - offlineSince > 60_000);
const look = async () => {
  await wifiList().then((w) => (wifiNow = w.current)).catch(() => {});
  offlineSince = lanIp() ? undefined : (offlineSince ?? Date.now());
  await bluetooth?.show(visible());
};

startBluetooth({
  psk,
  // "Has an owner" is what makes the phone need the token, so pairing mode reports it as having none.
  info: () => ({ id: deviceId, name: state.name, claimed: !openToClaim(), wifi: wifiNow }),
  handle: async (request) => {
    switch (request?.type) {
      case 'networks': {
        if (typeof request.country === 'string' && /^[A-Z]{2}$/.test(request.country)) await wifiCountry(request.country);
        const found = await wifiList();
        wifiNow = found.current;
        return { type: 'networks', ...found };
      }
      case 'join': {
        if (typeof request.ssid !== 'string' || typeof request.password !== 'string') return { type: 'refused', problem: 'A network needs a name.' };
        try {
          await wifiJoin(request.ssid, request.password);
        } catch (err) {
          return { type: 'joined', ok: false, problem: (err as Error).message };
        } finally {
          await look();
        }
        return { type: 'joined', ok: true };
      }
      case 'claim':
        // Reaching here means the conversation's key was right: for a device with an owner,
        // that took its token. Handing the token over is what makes a phone an owner, and
        // once that has happened there is nothing left to advertise for.
        state.claimed = true;
        pairingUntil = 0;
        save();
        setTimeout(look, 2_000); // after the answer has gone out
        return { type: 'claimed', name: state.name, address: lanAddress(), token, relay: relayUrl ?? '' };
      default:
        return { type: 'refused', problem: 'Not something this device understands.' };
    }
  },
}).then((ready) => {
  bluetooth = ready;
  if (!ready) return;
  look().then(() => console.log(`bluetooth: ${visible() ? 'offering setup' : 'ready, not advertising'}`));
  setInterval(look, 20_000).unref();
});

// --- The device's own console tool (`toto`) talks to us here: one JSON request per line, one
// JSON answer back. The socket's permissions are the access control: this user and root only.
const control = join(process.env.RUNTIME_DIRECTORY ?? dataDir, 'ctl.sock');
rmSync(control, { force: true });
createServer((socket) => {
  socket.on('error', () => {});
  const lines = createInterface({ input: socket });
  lines.on('error', () => {});
  lines.on('line', async (line) => {
    let request: { cmd?: string; minutes?: number; name?: string };
    try {
      request = JSON.parse(line);
    } catch {
      return socket.end();
    }
    if (request.cmd === 'pair') {
      pairingUntil = Date.now() + Math.min(Math.max(Number(request.minutes) || 10, 1), 60) * 60_000;
      await look();
    }
    if (request.cmd === 'stop-pairing') {
      pairingUntil = 0;
      await look();
    }
    if (request.cmd === 'rename' && isName(request.name)) {
      state.name = request.name.trim();
      commit();
    }
    const activities = state.agents.filter((a) => a.harness === 'claude').map((a) => logs.get(a.id) ?? []);
    const waiting = activities.filter((log) => openApprovals(log).length > 0).length;
    socket.write(
      JSON.stringify({
        name: state.name,
        claimed: state.claimed,
        pairingSeconds: Math.max(0, Math.round((pairingUntil - Date.now()) / 1000)),
        advertising: !!bluetooth && visible(),
        bluetooth: !!bluetooth,
        wifi: wifiNow,
        ip: lanIp() ?? null,
        relay: relayUrl ?? null,
        phones: clients.size,
        projects: state.projects.length,
        agents: state.agents.length,
        running: running.size,
        waiting,
      }) + '\n',
    );
  });
})
  // The console tool is a convenience; failing to offer it (a path too long for a socket, say) must not stop the server.
  .on('error', (err) => console.error(`console tool unavailable: ${err.message}`))
  .listen(control, () => chmodSync(control, 0o660));

wss.on('listening', () => {
  console.log(`toto-server on :${port}, data in ${dataDir}${relayUrl ? `, relay ${relayUrl}` : ''}`);
  if (!process.env.TOTO_TOKEN) console.log(`token: ${token}`);
});

// --- The disk. A full one stops this Toto answering at all, so it is looked at every minute, and said so
// to the owner's phones when it gets short, then once a day while it stays short. At critical, the caches
// that only make things faster are cleared at once: losing them costs a download, and running out costs more.
function watchDisk() {
  const was = disk.level;
  disk = readDisk(dataDir);
  if (disk.level === was && (disk.level === 'ok' || Date.now() - toldAboutDisk < 24 * 3600_000)) return;
  broadcast(snapshot());
  if (disk.level === 'ok') return;
  toldAboutDisk = Date.now();
  // Not the phones shared in, which have no say over the disk.
  const owner = state.pushTokens.filter((t) => !state.phones.some((p) => p.push?.includes(t)));
  notifyAll(owner, 'disk', { id: '' });
  if (disk.level === 'critical' && was !== 'critical') void cleanDisk(state.projects).then(watchDisk);
}
setInterval(watchDisk, 60_000).unref();
watchDisk();

// Look for a release now and once a day, so a Toto the relay never reaches still finds out.
void checkForUpdate();
void checkForPlugins();
void startAgentApi(API_PORT, {
  memories,
  tasks,
  who: (presented, agentId) => {
    const agent = state.agents.find((a) => a.id === agentId);
    return agent && sameToken(presented, apiToken(token, agent.projectId)) ? { agentId: agent.id, projectId: agent.projectId } : undefined;
  },
  readFiles: async (who, paths) => {
    const agent = state.agents.find((a) => a.id === who.agentId);
    const project = state.projects.find((p) => p.id === who.projectId);
    if (!agent || !project) return paths.map((path) => ({ path }));
    return Promise.all(paths.map(async (path) => {
      const bytes = await readAs(project.user, agent.cwd, resolve(agent.cwd, path), MAX_FILE);
      return { path, bytes: bytes && bytes.length <= MAX_FILE ? bytes : undefined };
    }));
  },
  changed: (what) => (what === 'memories' ? tellMemories() : tellTasks()),
  talk,
  agent: (id) => {
    const found = state.agents.find((a) => a.id === id);
    return found && { id: found.id, name: found.name, projectId: found.projectId, project: state.projects.find((p) => p.id === found.projectId)?.name ?? '', working: thinking.has(found.id) };
  },
  tell: (toId, fromId, text) => tellAgent(toId, fromId, text),
});
// An update that was under way when this server started is still going.
if (readProgress().active) {
  updating = readProgress().shown?.task === 'update';
  follow(0);
}
setInterval(checkForUpdate, 24 * 60 * 60_000).unref();
