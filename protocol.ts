// The messages toto-server and its clients exchange. Each travels as JSON inside an encrypted
// frame (see server/src/secure.ts), over a WebSocket to the device or through the relay.
// Types only: always `import type` so neither Node nor Metro resolves this file at runtime.

/** The common event stream every harness adapter maps onto. */
/**
 * A picture in a conversation, by reference: the picture itself stays on the device, and is asked
 * for with `image` when someone wants to look at it.
 */
export type ImageRef = { id: string; mime: string; bytes: number };

/** A file an agent sent, by reference like a picture, and asked for with `file`. */
export type FileRef = { id: string; name: string; mime: string; bytes: number };

// `parent`, where an event has one: it happened inside a subagent, and is the id of the tool call
// that started it (`Agent`, once called `Task`). Without it, the event is the agent's own.
export type AgentEvent =
  // `images`: pictures the person sent along with what they said.
  // `from`: another agent said it (see `AgentLink`), not the person.
  | { type: 'user'; text: string; images?: ImageRef[]; from?: { agentId: string; name: string } }
  | { type: 'text'; text: string; parent?: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown; parent?: string }
  // `images`: pictures the tool returned, such as a screenshot. `files`: files the agent sent.
  | { type: 'tool_result'; id: string; output: string; isError: boolean; images?: ImageRef[]; files?: FileRef[]; parent?: string }
  // `id` is the id of the tool call waiting on a decision.
  | { type: 'approval_request'; id: string; name: string; input: unknown }
  | { type: 'approval_resolved'; id: string; allowed: boolean }
  // `stopped`: the turn ended because someone pressed stop, not because it finished or failed.
  | { type: 'done'; isError: boolean; stopped?: boolean }
  | { type: 'error'; message: string };

// --- Setting a device up over Bluetooth, before the phone can reach it any other way.

/** What a device says about itself to anyone nearby, before any key is exchanged. */
export type SetupInfo = {
  /** The id this device is known by at the relay and in the app. */
  id: string;
  name: string;
  /** Whether it already has an owner. If so, only a phone holding its token can go further. */
  claimed: boolean;
  /** The Wi-Fi network it is on, if any. */
  wifi: string | null;
};

export type WifiNetwork = { ssid: string; signal: number; secure: boolean };

/** Phone -> device. */
export type SetupRequest =
  // `country` is where the phone thinks it is (two letters). A new Pi needs to be told before
  // its Wi-Fi radio will switch on, and it has no other way to find out.
  | { type: 'networks'; country?: string }
  | { type: 'join'; ssid: string; password: string }
  // Asks for what the app needs to add this device: the answer is its way of handing over the keys.
  | { type: 'claim' };

/** Device -> phone. */
export type SetupReply =
  | { type: 'networks'; list: WifiNetwork[]; current: string | null }
  | { type: 'joined'; ok: boolean; problem?: string }
  | { type: 'claimed'; name: string; address: string; token: string; relay: string }
  | { type: 'refused'; problem: string };

/** 'ask' pauses the agent for a decision on each risky action; 'auto' approves everything. */
export type Mode = 'ask' | 'auto';

/**
 * A cloned git repo. Every agent in it runs as the same Linux user. `lan` says whether those
 * agents may reach devices on the local network; it is absent where projects are not isolated.
 */
export type Project = { id: string; name: string; repo: string; lan?: boolean };

/** 'claude' is a chat with Claude Code, the only kind there is. Shells are a project's terminals, not agents. */
export type Harness = 'claude';

/** `worktree` agents work on their own branch and checkout; the rest share the project's main checkout. */
export type Agent = { id: string; projectId: string; name: string; harness: Harness; mode: Mode; worktree: boolean };

/** A key with no character of its own. `ctrl-` takes any letter, as in `ctrl-c`. */
export type TermKey =
  | 'enter' | 'tab' | 'escape' | 'backspace'
  | 'up' | 'down' | 'left' | 'right'
  | 'home' | 'end' | 'pageup' | 'pagedown'
  | `ctrl-${string}`;

/** How this device's agents are signed in to Claude, if they are. */
/** A phone a device was shared with. `pending` until it has used its invitation. */
/**
 * A phone this device is shared with. `projects`: the only ones it may see, or absent for all of them,
 * new ones included. `paused`: it may look but not change anything.
 */
export type Phone = { id: string; name: string; added: number; pending: boolean; projects?: string[]; paused?: boolean };

/**
 * A plugin: something that can be added to this device. `version` is set once it is installed;
 * `latest` when the relay lists a newer one (only a hint: the device checks what it installs).
 * `login` says it needs signing in to, and `signedIn` whether that has been done.
 */
export type Plugin = {
  name: string;
  description: string;
  version?: string;
  latest?: string;
  login?: boolean;
  signedIn?: boolean;
  /** Its sign-in is making a token at `url` and pasting it back, with `plugin_token`, not a code shown here. */
  paste?: { url: string; help: string; also?: { env: string; label: string }[] };
};

/**
 * Something to remember, kept on the Toto at one of three layers: for one agent, for every agent
 * in a project (`scope` is the project's id, or the agent's for the first layer), or for all of
 * them. `by` says who wrote it. A node-level memory an agent wrote is `pending` until accepted.
 */
/**
 * A skill in this Toto's library, which every agent can use. `source` is where it came from: `you`
 * for one written in the app, a GitHub address, or `bank:<plugin>`. `scripts`: it carries files an
 * agent may run, not only instructions.
 */
export type Skill = { name: string; description: string; source: string; added: number; edited: boolean; files: number; scripts: boolean; uses: number; lastUsed?: number };
/** A skill found in a repository, before it is added. `replaces`: one of that name is already in the library. */
export type FoundSkill = { path: string; name: string; description: string; scripts: boolean; replaces: boolean };

export type MemoryLayer = 'node' | 'project' | 'agent';
export type Memory = {
  id: string;
  layer: MemoryLayer;
  scope?: string;
  title: string;
  body: string;
  by: 'you' | 'agent';
  author?: string;
  created: number;
  updated: number;
  pending?: boolean;
};

/** Something to be done, kept on the Toto: raised by an agent or by hand, and worked on by one. */
export type TaskState = 'open' | 'working' | 'done';
/** A label for tasks, with the colour it is drawn in: made up from its name unless someone chose one. */
export type Tag = { name: string; color: string };

export type Task = {
  id: string;
  title: string;
  description: string;
  projectId: string;
  agentId?: string;
  by: 'you' | 'agent';
  created: number;
  updated: number;
  state: TaskState;
  files: FileRef[];
  /** Labels, lower case. Absent from a task made before there were tags. */
  tags?: string[];
};

/** A switch for finding things out, on a Toto. */
export type Flag = { name: string; label: string; about: string; on: boolean };

/** What a long job on the device (an update, a plugin install) is doing: `task` is 'update' or 'plugin:<name>'. `failed` when it ended badly. */
export type Progress = { task: string; text: string; step?: number; of?: number; failed?: boolean };

/** How a Toto is doing, for its owner to see. Sizes are in bytes, `cpu` is a percentage of all its cores, `temp` is in degrees Celsius. */
export type Stats = {
  cpu: number;
  cores: number;
  load: [number, number, number];
  memory: { total: number; available: number };
  swap: { total: number; free: number };
  /** The disk the projects are kept on. */
  disk: { total: number; free: number };
  uptime: number;
  temp?: number;
  /** A Raspberry Pi says when its power supply is not giving it enough. */
  undervoltage?: boolean;
  /** Bytes of the card (or disk) beyond the root partition, which `expand_disk` can add to it: a bigger card than was cloned from. Absent when there are none, or this cannot be said. */
  room?: number;
  /** Expanding has been set up and finishes when this Toto next restarts. */
  resizePending?: boolean;
};

export type ClaudeAccount = 'none' | 'subscription' | 'api_key';

/** Who agents' git commits are attributed to. */
export type Identity = { name: string; email: string };

/** Server -> client. */
export type ServerMessage =
  // The full picture, sent in answer to `sync` and again whenever it changes. `name` is what
  // this device is called. `sshKey` is its public key, for the user to add to their git host.
  | {
      type: 'state';
      name: string;
      claude: ClaudeAccount;
      projects: Project[];
      agents: Agent[];
      identity: Identity;
      sshKey?: string;
      // Present only while the disk is short of space, which is when the app should say so.
      lowDisk?: Disk;
      // Which agents may talk to each other.
      links?: AgentLink[];
      /** The version of Toto this device runs; `latest` is set when a newer one has been released. */
      version: string;
      latest?: string;
      /** An update is being installed. The device restarts when it is done. */
      updating: boolean;
      /** The phones this device has been shared with, and whether the phone being told is the one that owns it. */
      phones: Phone[];
      owner: boolean;
      /** What the phone being told may do, when it is one shared in with limits: see `Phone`. */
      paused?: boolean;
      limited?: boolean;
      /** Absent from a Toto that predates plugins. */
      plugins?: Plugin[];
      /** Absent from a Toto that predates them. */
      flags?: Flag[];
      /** It runs in a container, which is updated by pulling a newer image, not from here. */
      container?: boolean;
      /** A job under way, or one that failed in the last few minutes. */
      progress?: Progress;
    }
  // The answer to `share`: an invitation for one other phone, to hand over out of band (a QR code).
  // It works once, until `expires`, and only to collect that phone's own key.
  | { type: 'invite'; phoneId: string; secret: string; deviceId: string; relayKey: string; address: string; relay: string; name: string; expires: number }
  // The answer to `join`: the secret this phone uses from now on. The invitation is spent.
  | { type: 'joined'; secret: string }
  // The answer to `claude_login`: the page to open to sign in. It ends by showing a code to send back.
  | { type: 'claude_login'; url: string }
  // Everything this Toto has been asked to remember, and every task, sent on `sync` and whenever
  // either changes.
  | { type: 'memories'; items: Memory[] }
  // The skill library, whenever it changes. Absent from a Toto that predates it.
  | { type: 'skills'; items: Skill[] }
  // A skill's SKILL.md, in answer to `skill_read`.
  | { type: 'skill'; name: string; text: string }
  // What a repository has to offer, in answer to `skills_find`.
  | { type: 'skills_found'; repo: string; items: FoundSkill[] }
  | { type: 'tasks'; items: Task[] }
  // Every tag in use on a task, with its colour, sent with `tasks`.
  | { type: 'tags'; items: Tag[] }
  // How a job on the device is going, sent as it changes, so the whole `state` need not be (and so an
  // app that does not know this message is not told its own request has been answered). Absent: no job.
  | { type: 'progress'; progress?: Progress }
  // The answer to `plugin_login`: open `url` and enter `code` there. The device finishes by itself,
  // and says so with a new `state`, or with `failed`.
  | { type: 'plugin_login'; name: string; url: string; code: string }
  // The answer to `stats`.
  | { type: 'stats'; stats: Stats }
  // The answer to `disk_usage` and to `clean_disk`, which also says how much it freed.
  | { type: 'disk_usage'; usage: DiskUsage; freed?: number }
  // The answer to `display_log`: plain text, for the person to read or pass on.
  | { type: 'display_log'; text: string }
  // The answer to `job_log`: the latest update's or plugin install's steps and output, oldest first.
  | { type: 'job_log'; lines: string[] }
  // The answer to `image`: piece `at` of `of`, as base64. A picture is too big to send in one message.
  | { type: 'image'; agentId: string; id: string; at: number; of: number; data: string }
  // The answer to `file`, in pieces in the same way.
  | { type: 'file'; agentId: string; id: string; at: number; of: number; data: string }
  // The answer to `ping`: this device is here, and this is what it is called.
  | { type: 'pong'; name: string }
  // What is waiting to be said to a chat agent when its turn ends, in order. Sent whenever it changes.
  | { type: 'queue'; agentId: string; items: { text: string; images?: ImageRef[] }[] }
  // Words a chat agent is writing now, a few at a time. Not part of its history: the whole `text`
  // event follows, and replaces them.
  | { type: 'delta'; agentId: string; text: string }
  // `at` is the event's place in the agent's history, counted from 0, so the app can tell if one went missing.
  | { type: 'event'; agentId: string; event: AgentEvent; at?: number }
  // Sent in answer to `sync` before an agent's events: they are events number `from` onwards of its
  // history. If the app holds up to there it keeps what it has and adds them; if not it starts again
  // from them. An older device does not send it, which means the whole history, from 0.
  | { type: 'history'; agentId: string; from: number }
  // The answer to `older`: events number `from` onwards, up to where it was asked about. It sends a
  // page (about a hundred events, fewer if they are large) so that it fits in a message.
  | { type: 'older'; agentId: string; from: number; events: AgentEvent[] }
  // Sent once after `sync` has been answered in full; events after this are happening now.
  | { type: 'synced' }
  // A terminal's screen, sent to clients that have it open: recent scrollback and the
  // visible rows, with ANSI colour and style codes left in, and where the cursor is within it.
  | { type: 'term'; terminalId: string; screen: string; cursor: { row: number; col: number } }
  // A raw terminal's output, as base64 bytes for the emulator to write. `reset`: start the emulator
  // afresh first, as the first of these always does, and it holds the screen as it is now.
  | { type: 'term_out'; terminalId: string; data: string; reset?: boolean }
  // What is typed into an agent's message box and not yet sent. `drafts` is every one, sent on `sync`
  // (and saying this Toto keeps them); `draft` is one changed by another client.
  | { type: 'drafts'; items: Record<string, string> }
  | { type: 'draft'; agentId: string; text: string }
  // A project's terminals, oldest first: the answer to `term_list`, and sent again to whoever has
  // one of them open when one is opened or ends.
  // `titles` is the last command typed into each of them that has had one, for naming its tab.
  | { type: 'terms'; projectId: string; ids: string[]; titles?: Record<string, string> }
  // A request from this client could not be carried out.
  | { type: 'failed'; message: string };

/** Client -> server. */
export type ClientMessage =
  // First message of a connection: asks for the state and every agent's history. `have` is how far
  // into each agent's history this app already holds (the number of events from the very start), so
  // only what comes after need be sent. For an agent it holds nothing of, only the last `tail` events
  // are sent, and the rest can be had with `older`. An older device ignores both and sends everything.
  | { type: 'sync'; have?: Record<string, number>; tail?: number }
  // The page of an agent's history that ends just before event number `before`. Answered with `older`.
  | { type: 'older'; agentId: string; before: number }
  // First message of a connection that only wants to know the device is there.
  | { type: 'ping' }
  | { type: 'rename_device'; name: string }
  // Signing in to Claude with a subscription takes two steps: ask for the sign-in page, then
  // send back the code that page shows.
  | { type: 'claude_login' }
  | { type: 'claude_code'; code: string }
  // Or use an API key instead.
  | { type: 'claude_key'; key: string }
  | { type: 'claude_logout' }
  // Look for a newer release now; and install the one that was found.
  // Owner only: invite another phone, called `name` in the list; and take a phone's access away.
  | { type: 'share'; name: string }
  | { type: 'revoke'; phoneId: string }
  // Owner only: what a phone shared in may see and do. `projects` absent means every project, new ones too.
  | { type: 'set_access'; phoneId: string; projects?: string[]; paused: boolean }
  // The only thing an invitation may say: swap it for a key of this phone's own.
  | { type: 'join' }
  // Owner only: add a plugin to this device (or bring it up to date), take it away, and sign in
  // to it or out of it. Signing in is shared by every project on the device.
  // Memories: `id` edits one (a new layer or scope moves it), without it makes one. `accept` takes
  // an agent's suggestion for the node as it is.
  | { type: 'memory_save'; id?: string; layer: MemoryLayer; scope?: string; title: string; body: string }
  | { type: 'memory_accept'; id: string }
  | { type: 'memory_delete'; id: string }
  // The skill library. A skill is its SKILL.md: read it, write it (a new one or a change), or remove it.
  | { type: 'skill_read'; name: string }
  | { type: 'skill_save'; name: string; text: string }
  | { type: 'skill_delete'; name: string }
  // Look in a GitHub repository for skills; then add those picked, by `path` from `skills_found`.
  | { type: 'skills_find'; repo: string }
  | { type: 'skills_add'; repo: string; paths: string[] }
  // Tasks: `id` edits one (a new project or agent moves it), without it makes one. Files come from
  // `upload` pieces, as pictures do; `task_file` asks for one back, as `file` messages.
  | { type: 'task_save'; id?: string; title: string; description: string; projectId: string; agentId?: string; state: TaskState; tags?: string[] }
  // Tags: `color` is a #rrggbb, or absent to go back to the one made up from the name. Renaming onto a tag that exists joins them; deleting takes the tag off every task.
  | { type: 'tag_color'; name: string; color?: string }
  | { type: 'tag_rename'; name: string; to: string }
  | { type: 'tag_delete'; name: string }
  | { type: 'task_delete'; id: string }
  | { type: 'task_attach'; id: string; upload: string; name: string }
  | { type: 'task_detach'; id: string; fileId: string }
  | { type: 'task_file'; taskId: string; id: string }
  // Gives a task to an agent to work on now: it is told, and the task becomes `working`.
  | { type: 'task_push'; id: string; agentId: string }
  // Owner only: turn a debugging switch (see `flags` in `state`) on or off.
  | { type: 'set_flag'; name: string; on: boolean }
  | { type: 'plugin_install'; name: string }
  | { type: 'plugin_remove'; name: string }
  | { type: 'plugin_login'; name: string }
  // The other kind of sign-in: a token the person made for themselves. It is tried before it is kept.
  // `also` holds what else its sign-in asks for beside the token (see `paste.also`), by the name of each.
  | { type: 'plugin_token'; name: string; token: string; also?: Record<string, string> }
  | { type: 'plugin_logout'; name: string }
  | { type: 'check_update' }
  // Ask what is using the disk, by project. Answered with `disk_usage`; can take a while on a full card.
  | { type: 'disk_usage' }
  // Use the rest of the card: grow the root partition to the end of it, which finishes when the device next restarts.
  // Only for a card that has room beyond it (see `room` in `stats`). Answered with `stats`.
  | { type: 'expand_disk' }
  // Restart the device, as from its settings. Refused while agents are working.
  | { type: 'reboot' }
  // Clear what is only a cache, in every project and the system's downloaded packages. Answered with `disk_usage`.
  | { type: 'clean_disk' }
  // Let two agents talk to each other (`ask`, or `ask` and `work`), or stop them (`none`). Only the owner's phone.
  | { type: 'set_link'; a: string; b: string; level: 'none' | 'ask' | 'work' }
  // Ask how the device is doing: its processor, memory, disk and so on. Answered with `stats`, as often as asked.
  | { type: 'stats' }
  // Ask why this device's own screen is not showing Toto's screen. Answered with `display_log`.
  | { type: 'display_log' }
  // Ask for the log of the latest update or plugin install. Answered with `job_log`, which does not
  // answer anything else, so asking again as it goes costs the app nothing.
  | { type: 'job_log' }
  | { type: 'update' }
  // This phone's push token, so the device can tell it when an agent needs attention.
  | { type: 'register_push'; token: string }
  // This phone is forgetting this Toto: stop sending it notifications. A phone that was shared in may only take back its own.
  | { type: 'unregister_push'; token: string }
  | { type: 'set_identity'; name: string; email: string }
  | { type: 'create_project'; name: string; repo: string }
  | { type: 'set_lan'; projectId: string; allow: boolean }
  // Removes the project's files and every agent in it.
  | { type: 'delete_project'; projectId: string }
  | { type: 'create_agent'; projectId: string; name: string; harness: Harness; mode: Mode; worktree: boolean }
  // Stops the agent and removes its history and, if it has one, its worktree. Its branch is kept.
  | { type: 'delete_agent'; agentId: string }
  // `images` are ones this client has just sent with `upload`, by the ids it gave them.
  // `later`: if the agent is partway through a turn, hold this until it ends (see `queue`) and not
  // before; without it, a message sent mid-turn goes in at once and steers the turn in progress.
  | { type: 'prompt'; agentId: string; text: string; images?: { id: string; mime: string }[]; later?: boolean }
  // Takes the `index`th waiting message out of the line and says it now, partway through the turn, to steer it.
  | { type: 'steer'; agentId: string; index: number }
  // Takes the `index`th waiting message back.
  | { type: 'unqueue'; agentId: string; index: number }
  // Stops the turn in progress. Open approvals are refused, and what is waiting stays waiting.
  | { type: 'interrupt'; agentId: string }
  // Ask for a picture from an agent's conversation. It comes back as `image` messages.
  | { type: 'image'; agentId: string; id: string }
  // Ask for a file an agent sent. It comes back as `file` messages.
  | { type: 'file'; agentId: string; id: string }
  // One piece of a picture being sent to an agent: piece `at` of `of`, as base64. The client
  // chooses `id` (16 hex characters) and names it in the `prompt` that follows.
  | { type: 'upload'; id: string; at: number; of: number; data: string }
  // `answers` is for Claude's questions to the user (the AskUserQuestion tool): question text -> the label chosen,
  // several labels joined with ', ' when the question allows more than one.
  | { type: 'approve'; agentId: string; id: string; allow: boolean; answers?: Record<string, string> }
  | { type: 'set_mode'; agentId: string; mode: Mode }
  // What is typed into an agent's message box so far, kept so it is there on coming back and on other phones.
  | { type: 'draft'; agentId: string; text: string }
  // A project has any number of terminals, each a tab. `term_list` asks which there are.
  // `term_open` starts receiving one's screen, making it if there is none by that id (the app picks
  // a new one, of up to 16 lowercase letters and digits). `cols` and `rows` are what fits the viewer.
  | { type: 'term_list'; projectId: string }
  // `raw`: send the terminal as bytes (`term_out`) for an emulator in the app, not as screens (`term`); the
  // app then types with `term_raw` and fits the terminal with `term_resize`. An older device sends screens.
  | { type: 'term_open'; projectId: string; terminalId: string; cols: number; rows: number; raw?: boolean }
  | { type: 'term_raw'; terminalId: string; data: string }
  | { type: 'term_resize'; terminalId: string; cols: number; rows: number }
  | { type: 'term_close'; terminalId: string }
  // Ends a terminal and whatever is running in it.
  | { type: 'term_kill'; projectId: string; terminalId: string }
  // Types `text`, then presses `key`, into a terminal this client has open. Sent per keystroke.
  | { type: 'term_input'; terminalId: string; text?: string; key?: TermKey };

/** Two agents the person has allowed to talk to each other: `ask` lets them ask each other questions, `work` also lets them ask each other to do something. */
export type AgentLink = { a: string; b: string; level: 'ask' | 'work' };

/** How full the disk a Toto keeps its projects on is. `level` is how short of space it is. */
export type Disk = { total: number; free: number; level: 'ok' | 'low' | 'critical' };

/** What is using the space, by project, for its owner. Sizes in bytes; `cache` is the part that can be cleared, `apt` the system's downloaded packages (also clearable). */
export type DiskUsage = { projects: { id: string; name: string; bytes: number; cache: number }[]; apt: number; data: number; disk: Disk };
