import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { useConnection, type Skill } from '../connection';
import { ago } from '../notes';
import { gutter } from '../theme';
import { Btn, Check, Empty, Field, Header, Reaching, Rule, Screen, Txt, styles } from '../ui';

/** Where a skill came from, briefly. */
export const sourceOf = (source: string) => (source === 'you' ? 'written here' : source.startsWith('bank:') ? `from the ${source.slice(5)} bank` : `from ${source.replace(/^https:\/\//, '')}`);
export const usesOf = (s: Skill) => (s.uses ? `used ${s.uses === 1 ? 'once' : `${s.uses} times`}, last ${ago(s.lastUsed!)}` : 'not used yet');

/** The skill library: what every agent on this Toto can use, most used first. */
export default function Skills() {
  const { skills, loaded, node, paused, limited } = useConnection();
  const router = useRouter();
  const [adding, setAdding] = useState(false);
  const mayChange = !paused && !limited;
  const sorted = [...(skills ?? [])].sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name));

  return (
    <Screen>
      <Header parent={node?.name ?? 'toto'} title="skills" right={mayChange ? <Btn label="+ write" onPress={() => router.push({ pathname: '/skill/[name]', params: { name: 'new' } })} style={{ minHeight: 32, paddingHorizontal: 10 }} /> : undefined} />
      {!loaded || !skills ? (
        <Reaching what="the skill library" />
      ) : (
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={[{ paddingBottom: 32 }, styles.readable]}>
          <Txt tone="ghost" small style={{ paddingHorizontal: gutter, paddingTop: 12 }}>
            Every agent on this Toto can use these. An agent picks one up by itself when a job fits its description.
          </Txt>
          {mayChange && (adding ? <AddFromGitHub onDone={() => setAdding(false)} /> : (
            <Pressable onPress={() => setAdding(true)} style={styles.row} accessibilityRole="button">
              <Txt tone="amber">+ Add skills from GitHub</Txt>
              <Txt tone="ghost" small>Or install a bank of them, picked and checked, under Plugins in settings.</Txt>
            </Pressable>
          ))}
          <Rule />
          {sorted.length === 0 && <Empty>No skills yet. Write one, add some from GitHub, or install a bank.</Empty>}
          {sorted.map((s) => (
            <Pressable key={s.name} onPress={() => router.push({ pathname: '/skill/[name]', params: { name: s.name } })} accessibilityRole="button" style={({ pressed }) => [styles.row, { paddingVertical: 12 }, pressed && { opacity: 0.6 }]}>
              <View style={{ flexDirection: 'row', gap: 12 }}>
                <Txt weight="bold" numberOfLines={1} style={{ flex: 1 }}>{s.name}</Txt>
                <Txt tone={s.uses ? 'phosphor' : 'ghost'} small>{s.uses ? `${s.uses}×` : 'unused'}</Txt>
              </View>
              <Txt tone="ghost" small numberOfLines={2}>{s.description}</Txt>
              <Txt tone="ghost" small numberOfLines={1}>{sourceOf(s.source)}{s.edited ? ', changed here' : ''}{s.scripts ? ' · runs scripts' : ''}</Txt>
            </Pressable>
          ))}
        </ScrollView>
      )}
    </Screen>
  );
}

/** Looks in a GitHub repository for skills, then adds the ones picked. */
function AddFromGitHub({ onDone }: { onDone: () => void }) {
  const { request, pending, found, skills, status } = useConnection();
  const [repo, setRepo] = useState('');
  const [picked, setPicked] = useState<string[]>();
  // The library as it was when Add was pressed: once the request is over, a different one means it worked.
  const [before, setBefore] = useState<Skill[]>();
  const online = status === 'open';
  const here = found && found.repo === repo.trim() ? found : undefined;
  const chosen = picked ?? here?.items.map((s) => s.path) ?? [];
  const adding = pending?.type === 'skills_add';
  if (before && !adding) {
    setBefore(undefined);
    if (skills !== before) onDone();
  }

  return (
    <View style={[styles.row, { gap: 4 }]}>
      <Field label="GitHub address" value={repo} onChangeText={(t) => { setRepo(t); setPicked(undefined); }} placeholder="https://github.com/owner/repository" autoCapitalize="none" autoCorrect={false} keyboardType="url" editable={online} />
      {!here ? (
        <View style={{ flexDirection: 'row', gap: 12, paddingTop: 8 }}>
          <Btn kind="primary" label={pending?.type === 'skills_find' ? 'Looking…' : 'Look for skills'} busy={pending?.type === 'skills_find'} onPress={() => request({ type: 'skills_find', repo: repo.trim() })} disabled={!online || !repo.trim()} style={{ flex: 1 }} />
          <Btn label="Cancel" onPress={onDone} />
        </View>
      ) : (
        <>
          <Txt tone="amber" small style={{ paddingVertical: 8 }}>
            Nobody at Toto has checked these. A skill is instructions every agent will follow, so read what you add, and add only from people you trust.
          </Txt>
          {here.items.map((s) => (
            <View key={s.path}>
              <Check label={s.name} value={chosen.includes(s.path)} onChange={(on) => setPicked(on ? [...chosen, s.path] : chosen.filter((p) => p !== s.path))} />
              <Txt tone="ghost" small numberOfLines={2} style={{ paddingLeft: 36 }}>{s.description || 'No description.'}</Txt>
              {(s.scripts || s.replaces) && (
                <Txt tone="amber" small style={{ paddingLeft: 36 }}>{[s.scripts && 'Has scripts an agent may run.', s.replaces && 'Replaces the one of this name you have.'].filter(Boolean).join(' ')}</Txt>
              )}
            </View>
          ))}
          <View style={{ flexDirection: 'row', gap: 12, paddingTop: 12 }}>
            <Btn
              kind="primary"
              label={adding ? 'Adding…' : `Add ${chosen.length === 1 ? 'it' : `these ${chosen.length}`}`}
              busy={adding}
              onPress={() => { setBefore(skills); request({ type: 'skills_add', repo: repo.trim(), paths: chosen }); }}
              disabled={!online || !chosen.length}
              style={{ flex: 1 }}
            />
            <Btn label="Cancel" onPress={onDone} />
          </View>
        </>
      )}
    </View>
  );
}
