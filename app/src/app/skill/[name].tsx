import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Alert, ScrollView, View } from 'react-native';
import { useConnection, type Skill } from '../../connection';
import { Writing } from '../../notes';
import { gutter } from '../../theme';
import { Btn, Field, Header, Screen, Txt, styles } from '../../ui';
import { sourceOf, usesOf } from '../skills';

const template = (name: string) => `---\nname: ${name}\ndescription: Use when … (say when an agent should reach for this, in a sentence or two)\n---\n\n# ${name}\n\nWhat to do, step by step.\n`;

/** One skill: its SKILL.md to read and change, how much it is used, and where it came from. `new` writes one. */
export default function SkillScreen() {
  const { name } = useLocalSearchParams<{ name: string }>();
  const { skills, skillText, post, status } = useConnection();
  const skill = skills?.find((s) => s.name === name);
  useEffect(() => {
    if (name !== 'new' && status === 'open') post({ type: 'skill_read', name });
    // `post` is new each render; it is read again only when the connection comes back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, status]);
  if (name === 'new') return <Form />;
  const text = skillText[name];
  if (!skill || text === undefined)
    return (
      <Screen>
        <Header parent="skills" title={name} />
        <View style={{ padding: gutter }}>
          <Txt tone="ghost">{skills && !skill ? 'That skill is not in the library any more.' : 'Fetching…'}</Txt>
        </View>
      </Screen>
    );
  return <Form key={`${name}:${text.length}`} skill={skill} text={text} />;
}

function Form({ skill, text }: { skill?: Skill; text?: string }) {
  const { request, post, pending, status, paused, limited } = useConnection();
  const router = useRouter();
  const online = status === 'open';
  const mayChange = !paused && !limited;
  const [name, setName] = useState(skill?.name ?? '');
  const [body, setBody] = useState(text ?? template('my-skill'));
  const [saving, setSaving] = useState(false);
  // Saved: the request is over, and it did not fail (a failure leaves it pending until the alert).
  if (saving && pending?.type !== 'skill_save') {
    setSaving(false);
    // What is kept is what the Toto has: read it back, which also shows the save worked.
    if (skill) post({ type: 'skill_read', name: skill.name });
    else router.back();
  }
  const validName = /^[a-z0-9][a-z0-9-]{0,63}$/.test(name);
  // A new skill's name is in its SKILL.md too: keep the two together while it is being named.
  const rename = (next: string) => {
    setName(next);
    if (!skill) setBody((b) => b.replace(/^(---\r?\nname:)[^\n]*/, `$1 ${next}`).replace(/^# .*$/m, `# ${next}`));
  };
  const save = () => {
    setSaving(true);
    request({ type: 'skill_save', name, text: body });
  };
  const remove = () =>
    Alert.alert(`Remove ${skill!.name}?`, 'No agent can use it after this. If it came from GitHub or a bank, you can add it again.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: () => {
          post({ type: 'skill_delete', name: skill!.name });
          router.back();
        },
      },
    ]);

  return (
    <Screen bare>
      <Header parent="skills" title={skill?.name ?? 'new skill'} />
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={[{ paddingHorizontal: gutter, paddingVertical: 16, gap: 4 }, styles.readable]}>
        {skill ? (
          <>
            <Txt>{skill.description}</Txt>
            <Txt tone="ghost" small style={{ paddingTop: 6 }}>{usesOf(skill)}. {sourceOf(skill.source).replace(/^./, (c) => c.toUpperCase())}{skill.edited ? ', changed here since' : ''}. {skill.files === 1 ? 'Just its SKILL.md.' : `${skill.files} files, this one shown.`}</Txt>
            {skill.scripts && <Txt tone="amber" small>It has scripts an agent may run, which are not shown here.</Txt>}
          </>
        ) : (
          <Field label="name" value={name} onChangeText={rename} placeholder="lowercase-with-dashes" autoCapitalize="none" autoCorrect={false} />
        )}
        {mayChange ? (
          <Writing label="SKILL.md: a name and description at the top, then instructions" value={body} onChangeText={setBody} />
        ) : (
          <Txt selectable style={{ paddingTop: 12 }}>{body}</Txt>
        )}
        {mayChange && (
          <View style={{ flexDirection: 'row', gap: 12, paddingTop: 16 }}>
            <Btn kind="primary" label={skill ? 'Save' : 'Add it'} busy={saving} onPress={save} disabled={!online || !validName || !body.trim() || (!!skill && body === text)} style={{ flex: 1 }} />
            {!!skill && <Btn kind="danger" label="Remove" onPress={remove} disabled={!online} />}
          </View>
        )}
      </ScrollView>
    </Screen>
  );
}
