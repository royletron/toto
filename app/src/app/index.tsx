import { useRouter } from 'expo-router';
import { useState } from 'react';
import { FlatList, Pressable, View } from 'react-native';
import { useConnection, type Project } from '../connection';
import { DiskWarning } from '../diskview';
import { repoName } from '../names';
import { Face } from '../face';
import { moodOfMany } from '../moods';
import { Btn, Empty, Field, Header, Reaching, Screen, StatusLine, Txt, Waiting, styles, useWide } from '../ui';

function ProjectRow({ project }: { project: Project }) {
  const { agents, activity } = useConnection();
  const router = useRouter();
  const mine = agents.filter((a) => a.projectId === project.id);
  const count = (state: string) => mine.filter((a) => activity[a.id] === state).length;
  const waiting = count('waiting');
  const working = count('working');
  return (
    <Pressable onPress={() => router.push({ pathname: '/project/[id]', params: { id: project.id } })} style={({ pressed }) => [styles.row, { flexDirection: 'row', alignItems: 'center' }, pressed && { opacity: 0.6 }]} accessibilityRole="button">
      {/* One face for the project: whichever of its agents most needs attention sets it. */}
      <View style={styles.faceCol}><Face mood={moodOfMany(mine.filter((a) => a.harness === 'claude').map((a) => activity[a.id] ?? 'idle'))} size={13} /></View>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: 'row', gap: 12 }}>
          <Txt weight="bold" numberOfLines={1} style={{ flex: 1 }}>{project.name}</Txt>
          {waiting > 0 ? (
            <Txt tone="amber" weight="bold">{waiting} waiting on you</Txt>
          ) : working > 0 ? (
            <Txt tone="signal">{working} working</Txt>
          ) : (
            <Txt tone="ghost">{mine.length === 0 ? 'no agents' : mine.length === 1 ? '1 agent' : `${mine.length} agents`}</Txt>
          )}
        </View>
        <Txt tone="ghost" small numberOfLines={1}>{project.repo.replace(/^(https:\/\/|git@)/, '').replace(/\.git$/, '')}</Txt>
      </View>
    </Pressable>
  );
}

/** The two lists that cut across projects: what is left for later, and what is remembered. */
function Lists() {
  const { tasks, memories, skills, status, notes } = useConnection();
  const router = useRouter();
  if (status !== 'open' || !notes) return null;
  const open = tasks.filter((t) => t.state !== 'done').length;
  const suggested = memories.filter((m) => m.pending).length;
  return (
    <>
      <Pressable onPress={() => router.push('/tasks')} style={styles.row} accessibilityRole="button">
        <Txt weight="bold">Tasks</Txt>
        <Txt tone="ghost" small>{open ? `${open} open` : 'Nothing open. Agents add things for later here.'}</Txt>
      </Pressable>
      <Pressable onPress={() => router.push('/memory')} style={styles.row} accessibilityRole="button">
        <Txt weight="bold">Memory</Txt>
        {suggested > 0 ? <Txt tone="amber" small>{suggested === 1 ? '1 suggestion waits for you' : `${suggested} suggestions wait for you`}</Txt> : <Txt tone="ghost" small>{memories.length ? `${memories.length} remembered` : 'What agents are asked to remember.'}</Txt>}
      </Pressable>
      {skills && (
        <Pressable onPress={() => router.push('/skills')} style={styles.row} accessibilityRole="button">
          <Txt weight="bold">Skills</Txt>
          <Txt tone="ghost" small>{skills.length ? `${skills.length} in the library, for every agent` : 'Know-how every agent can use.'}</Txt>
        </Pressable>
      )}
    </>
  );
}

function AddProject() {
  const { request, busy, sshKey, status, paused, limited } = useConnection();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [repo, setRepo] = useState('');
  // A phone given some projects, or paused, cannot add one; the Toto would refuse it.
  if (paused || limited) return null;
  // Nothing can be asked of a Toto that is not there, and asking would silently do nothing.
  if (status !== 'open')
    return (
      <View style={styles.row} accessibilityState={{ disabled: true }}>
        <Txt tone="ghost">+ Add a project</Txt>
        <Txt tone="ghost" small>Once your Toto is reached again.</Txt>
      </View>
    );
  if (!open)
    return (
      <Pressable onPress={() => setOpen(true)} style={styles.row} accessibilityRole="button">
        <Txt tone="amber">+ Add a project</Txt>
      </Pressable>
    );
  const add = () => {
    request({ type: 'create_project', name: name.trim() || repoName(repo), repo });
    setName('');
    setRepo('');
    setOpen(false);
  };
  return (
    <View style={styles.form}>
      <Field label="name" value={name} onChangeText={setName} placeholder={repoName(repo) || 'what to call it'} autoFocus autoCapitalize="sentences" />
      <Field label="repo" value={repo} onChangeText={setRepo} placeholder="git@github.com:you/repo.git" />
      {!!sshKey && <Txt tone="ghost" small style={{ paddingTop: 8 }}>For a private repo, add this Toto&apos;s SSH key to your git host first. It is under device settings, on the bottom line.</Txt>}
      <View style={{ flexDirection: 'row', gap: 12, paddingTop: 12 }}>
        <Btn kind="primary" label="Clone it" onPress={add} disabled={busy || !(name.trim() || repoName(repo)) || !repo.trim()} style={{ flex: 1 }} />
        <Btn label="Cancel" onPress={() => setOpen(false)} />
      </View>
    </View>
  );
}

export default function Projects() {
  const { projects, pending, loaded, node, claude } = useConnection();
  const router = useRouter();
  // Beside the sidebar, which already names the Toto, links to its settings and says if Claude needs signing in.
  const wide = useWide();
  return (
    <Screen>
      <Header
        parent="totos"
        onBack={() => router.push('/nodes')}
        title={wide ? 'projects' : (node?.name ?? 'toto')}
        right={wide ? undefined : <Btn label="settings" onPress={() => router.push('/device')} spoken={`Settings for ${node?.name ?? 'this Toto'}`} style={{ minHeight: 32, paddingHorizontal: 10 }} />}
      />
      {/* Nothing an agent does works until this is done, so it sits above everything until it is. */}
      {claude === 'none' && !wide && (
        <Pressable onPress={() => router.push('/claude')} style={[styles.row, { flexDirection: 'row', alignItems: 'center' }]} accessibilityRole="button">
          <View style={styles.faceCol}><Face mood="waiting" size={13} /></View>
          <View style={{ flex: 1 }}>
            <Txt tone="amber" weight="bold">Sign in to Claude</Txt>
            <Txt tone="ghost" small>Your agents cannot work until this Toto is signed in.</Txt>
          </View>
        </Pressable>
      )}
      {/* A full disk stops the Toto answering, so a short one is said at the top, to be seen without looking. */}
      <DiskWarning />
      <View style={{ flex: 1 }}>
        {/* Until the Toto has said what it holds, an empty list would be a guess. */}
        {!loaded ? <Reaching what="your projects" /> : (
        <FlatList
          data={projects}
          keyExtractor={(p) => p.id}
          keyboardShouldPersistTaps="handled"
          renderItem={({ item }) => <ProjectRow project={item} />}
          ListEmptyComponent={pending?.type === 'create_project' ? null : <Empty>No projects yet. A project is a git repo your agents work in.</Empty>}
          ListFooterComponent={
            pending?.type === 'create_project' ? (
              // Where the project will be, while it is being fetched.
              <View style={[styles.row, { flexDirection: 'row', alignItems: 'center', paddingVertical: 12 }]}>
                <View style={styles.faceCol}><Face mood="working" size={13} /></View>
                <View style={{ flex: 1 }}>
                  <Txt weight="bold" numberOfLines={1}>{pending.name}</Txt>
                  <Waiting hint="A large repository can take a few minutes. You can leave this screen." after={15}>Cloning…</Waiting>
                </View>
              </View>
            ) : (
              <>
                <AddProject />
                <Lists />
              </>
            )
          }
        />
        )}
      </View>
      <StatusLine />
    </Screen>
  );
}
