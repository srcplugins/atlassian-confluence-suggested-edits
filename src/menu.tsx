// The selection menu's dialog: the selected text, which occurrence when it repeats, and the
// replacement (spec, Surfaces, Suggest an edit).
import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Inline,
  Label,
  LoadingButton,
  RadioGroup,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  TextArea,
} from '@forge/react';
import { invoke, view } from '@forge/bridge';
import { PublicResponseError } from './shared/response.mjs';
import { notPublished, readLocation, readSubmitted } from './client';

type Location = ReturnType<typeof readLocation>;

const failure = (error: unknown) =>
  error instanceof PublicResponseError ? error.message : 'Connection failed. Try again.';
const close = () => void view.close().catch(() => undefined);
// Shown in quotes inside the choice, with its context around it.
const quoted = (before: string, selected: string, after: string) =>
  `${before ? `…${before}` : ''}“${selected}”${after ? `${after}…` : ''}`;

function Failure({ message, retry }: { message: string; retry: () => void }) {
  // A draft, blog post or live doc is an expected state, not a failure: no retry to offer.
  const expected = message === notPublished;
  return (
    <SectionMessage appearance={expected ? 'warning' : 'error'} title="Suggest an edit">
      <Text>{message}</Text>
      <Inline space="space.100">
        {expected ? null : (
          <Button autoFocus onClick={retry}>
            Try again
          </Button>
        )}
        <Button appearance="subtle" autoFocus={expected} onClick={close}>
          Close
        </Button>
      </Inline>
    </SectionMessage>
  );
}

function Suggest({ location, done }: { location: Location; done: (manual: string) => void }) {
  const [occurrence, setOccurrence] = useState<number | null>(location.count === 1 ? 0 : null);
  // What the form shows. Suggest edit can be pressed before the last key's or choice's render
  // reaches the page, whose button then still holds the render before it: `send` reads this.
  const typed = useRef({ replacement: '', reason: '', occurrence });
  // A submit under way; a loading button still accepts presses.
  const running = useRef(false);
  // Whether the replacement is the selected text, which is never empty.
  const [unchanged, setUnchanged] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  // One per dialog: a retry after a lost answer stores the same suggestion, never a second one.
  const [key] = useState(() => crypto.randomUUID());
  const repeated = !location.manual && location.count > 1;
  const choice = occurrence === null ? undefined : location.choices[occurrence];
  // One place: shown with its surroundings, so the proposer sees which text it is.
  const only = location.count === 1 ? location.choices[0] : undefined;
  // Why an editor must apply it by hand: the whole selection, or the chosen occurrence.
  const manual = location.manual || choice?.manual || '';
  const chosen = !repeated || occurrence !== null;
  const send = () => {
    const { replacement, reason, occurrence: place } = typed.current;
    if (running.current || replacement === location.selected || (repeated && place === null))
      return;
    running.current = true;
    setSending(true);
    setError('');
    invoke<unknown>('submit', {
      key,
      count: location.count,
      occurrence: repeated ? place : 0,
      replacement,
      reason,
    })
      .then((response) => done(readSubmitted(response).manual))
      .catch((e: unknown) => {
        running.current = false;
        setError(failure(e));
        setSending(false);
      });
  };
  return (
    <Stack space="space.200">
      <Stack space="space.050">
        <Text weight="bold">Selected text</Text>
        <Text>{only ? quoted(only.before, location.selected, only.after) : location.selected}</Text>
      </Stack>
      {repeated ? (
        <Stack space="space.050">
          <Text weight="bold">
            This text appears {location.count} times. Which one do you mean?
          </Text>
          {/* Confluence gives the app the selected text only, never its position (measured). */}
          <Text size="small">Tip: select a few more words to pick the exact spot.</Text>
          {/* Measured on development: UI Kit passes neither aria-label nor aria-labelledby to
              the group (ids are prefixed), so the group has no name of its own. The question
              stands just before it, and each choice is named by its text in context. */}
          {/* Confluence's selection popup doesn't grow with the dialog: a long list pushed the
              buttons out of it (owner's manual testing), so the choices scroll past about four. */}
          <Box xcss={{ maxHeight: '160px', overflowY: 'auto' }}>
            {/* eslint-disable-next-line forge-local/ui-kit-label -- UI Kit drops the group's name. */}
            <RadioGroup
              name="occurrence"
              value={occurrence === null ? null : String(occurrence)}
              options={location.choices.map((c, i) => ({
                value: String(i),
                label: quoted(c.before, location.selected, c.after),
              }))}
              onChange={(e) => {
                typed.current.occurrence = Number(e.target.value);
                setOccurrence(typed.current.occurrence);
              }}
            />
          </Box>
        </Stack>
      ) : null}
      {manual ? (
        <SectionMessage appearance="information">
          <Text>{manual} An editor will apply this suggestion by hand.</Text>
        </SectionMessage>
      ) : null}
      <Stack space="space.050">
        <Label labelFor="replacement">Replace with</Label>
        {/*
          Neither field has a `value`: UI Kit puts one that does back to its last rendered text
          after each key, until the next render crosses the bridge, so a key pressed meanwhile
          would lose letters. Both start empty, and only the person typing changes them.
        */}
        <TextArea
          id="replacement"
          maxLength={2000}
          onChange={(e) => {
            typed.current.replacement = String(e.target.value ?? '');
            setUnchanged(typed.current.replacement === location.selected);
          }}
        />
        <Text size="small">Leave it empty to suggest deleting the text.</Text>
      </Stack>
      <Stack space="space.050">
        <Label labelFor="reason">Reason (optional)</Label>
        <TextArea
          id="reason"
          maxLength={500}
          onChange={(e) => {
            typed.current.reason = String(e.target.value ?? '');
          }}
        />
      </Stack>
      {error ? (
        <SectionMessage appearance="error">
          <Text>{error}</Text>
        </SectionMessage>
      ) : null}
      <Inline space="space.100">
        <LoadingButton
          appearance="primary"
          isLoading={sending}
          isDisabled={!chosen || unchanged}
          onClick={send}
        >
          Suggest edit
        </LoadingButton>
        <Button appearance="subtle" onClick={close}>
          Cancel
        </Button>
      </Inline>
    </Stack>
  );
}

function Menu() {
  const [state, setState] = useState<{
    value?: Location;
    error?: string;
    sent?: { manual: string };
  }>({});
  const [round, setRound] = useState(0);
  const latest = useRef(0);
  useEffect(() => {
    const n = ++latest.current;
    setState({});
    invoke<unknown>('locate')
      .then((response) => n === latest.current && setState({ value: readLocation(response) }))
      .catch((error: unknown) => n === latest.current && setState({ error: failure(error) }));
  }, [round]);
  if (state.sent)
    return (
      <SectionMessage appearance="success" title="Suggestion sent">
        <Text>
          {state.sent.manual
            ? 'Editors of this page will see it under Suggestions and apply it by hand.'
            : 'Editors of this page will see it under Suggestions.'}
        </Text>
        <Button autoFocus onClick={close}>
          Close
        </Button>
      </SectionMessage>
    );
  if (state.error) return <Failure message={state.error} retry={() => setRound((r) => r + 1)} />;
  if (!state.value) return <Spinner label="Finding the selected text…" />;
  return <Suggest location={state.value} done={(manual) => setState({ sent: { manual } })} />;
}
ForgeReconciler.render(<Menu />);
