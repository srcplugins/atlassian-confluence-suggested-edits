// The page's Suggestions popup: open suggestions for editors to accept, decline or apply by hand,
// and each viewer's own suggestions (spec, Surfaces, Suggestions).
import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Inline,
  Label,
  LoadingButton,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  TextArea,
  User,
  useProductContext,
} from '@forge/react';
import { invoke, router } from '@forge/bridge';
import { PublicResponseError } from './shared/response.mjs';
import {
  notPublished,
  readList,
  readOutcome,
  readPreview,
  readStatus,
  updateRefused,
  type PreviewView,
  type Status,
  type SuggestionView,
} from './client';

let dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function setConfluenceDates(locale: unknown, timeZone: unknown) {
  try {
    const language = typeof locale === 'string' && locale ? locale.replace('_', '-') : undefined;
    dateFormat = new Intl.DateTimeFormat(language, {
      dateStyle: 'medium',
      timeStyle: 'short',
      ...(typeof timeZone === 'string' && timeZone ? { timeZone } : {}),
    });
  } catch {
    // An unknown language or zone keeps the browser's.
  }
}
const when = (at: string | null) => (at ? dateFormat.format(new Date(at)) : '');
const failure = (error: unknown) =>
  error instanceof PublicResponseError ? error.message : 'Connection failed. Try again.';
const person = (id: string | null) => (id ? <User accountId={id} /> : <Text>Former user</Text>);
const reload = () => void router.reload().catch(() => undefined);
const unpublishedWarning =
  'Someone has unpublished edits on this page. Accepting can overwrite them.';

const statusLabel: Record<
  Status,
  [string, 'default' | 'success' | 'removed' | 'inprogress' | 'moved']
> = {
  open: ['Open', 'inprogress'],
  accepted: ['Accepted', 'success'],
  applied: ['Applied by hand', 'success'],
  declined: ['Declined', 'removed'],
  withdrawn: ['Withdrawn', 'default'],
};

/** The change as a reader sees it: the old text, then its replacement. */
function Change({
  s,
}: {
  s: Pick<SuggestionView, 'before' | 'after' | 'selected' | 'replacement'>;
}) {
  return (
    <Stack space="space.050">
      <Text>
        {s.before ? `…${s.before}` : ''}
        <Text weight="bold">{`“${s.selected}”`}</Text>
        {s.after ? `${s.after}…` : ''}
      </Text>
      <Text>
        {s.replacement ? (
          <>
            Replace with <Text weight="bold">{`“${s.replacement}”`}</Text>
          </>
        ) : (
          'Delete this text'
        )}
      </Text>
    </Stack>
  );
}

type Busy = '' | 'preview' | 'accept' | 'check' | 'decline' | 'withdraw' | 'applied';

/** One suggestion with the actions the viewer may take on it. */
function Item({
  s,
  canUpdate,
  answers,
  refresh,
  notify,
}: {
  s: SuggestionView;
  canUpdate: boolean;
  // How many list reads have been answered: a focus given for one ends with the next.
  answers: number;
  refresh: () => void;
  notify: (message: Notice | null) => void;
}) {
  const [busy, setBusy] = useState<Busy>('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<PreviewView | null>(null);
  // What the note field shows, kept while it is closed. Decline suggestion reads this: it can be
  // pressed before the last key's render reaches the page.
  const note = useRef('');
  // While the note is open, the text its field started with.
  const [declining, setDeclining] = useState<string | null>(null);
  // Confluence refused the app's write: the editor may apply it by hand instead.
  const [refused, setRefused] = useState(false);
  // Accepted: the card offers nothing more while the list is read again.
  const [done, setDone] = useState(false);
  // The confirmation or the note closed without a result: the card's first action takes the focus,
  // until the list read the close started (if any) has been answered, and no longer.
  const [refocusUntil, setRefocusUntil] = useState(-1);
  const refocus = answers <= refocusUntil;
  // The pressed button shows its request and keeps the focus; the others wait.
  const loading = (name: Busy) => busy === name;
  const held = (name: Busy) => Boolean(busy) && busy !== name;
  const call = (name: Exclude<Busy, ''>, payload: object, then: (response: unknown) => void) => {
    if (busy) return;
    setBusy(name);
    setError('');
    setRefocusUntil(-1);
    // An earlier outcome no longer describes the list once something else is done.
    notify(null);
    invoke<unknown>(name, payload)
      .then((response) => {
        setBusy('');
        then(response);
      })
      .catch((e: unknown) => {
        setBusy('');
        if (name === 'accept') {
          setPreview(null);
          setRefocusUntil(answers + 1);
          setRefused(
            e instanceof PublicResponseError && e.message.startsWith(`${updateRefused} (`),
          );
        }
        if (name === 'accept' && !(e instanceof PublicResponseError)) {
          // The write may have landed: say so above the list and read it again, rather than offer
          // to retry a confirmation that may be used.
          notify({ kind: 'lost', suggestionId: s.id });
          refresh();
          return;
        }
        setError(failure(e));
        // A refusal can mean someone else changed it: show the list as it is now, and the reason
        // above it should the suggestion leave the list.
        if (e instanceof PublicResponseError) {
          notify({ kind: 'refused', suggestionId: s.id, message: e.message });
          refresh();
        }
      });
  };
  const id = { suggestionId: s.id };
  const status = statusLabel[s.status];
  const open = s.status === 'open';
  const appliable = s.state === 'ready' || s.state === 'changed';
  const byHand = s.state === 'manual' || s.state === 'outdated';
  const stuck = s.state === 'stuck';
  const claimed = s.state === 'accepting' || s.state === 'unconfirmed';
  // The card's actions, in order: the first takes the focus when `refocus` is set.
  const shown: [Busy | 'decline-open', boolean][] = [
    ['preview', canUpdate && appliable],
    ['applied', canUpdate && (byHand || stuck || (refused && appliable))],
    ['check', canUpdate && (claimed || stuck)],
    ['decline-open', canUpdate && !claimed],
    ['withdraw', s.mine && !claimed],
  ];
  const first = shown.find(([, on]) => on)?.[0];
  const focus = (name: Busy | 'decline-open') => refocus && first === name;
  const accepted = (outcome: ReturnType<typeof readOutcome>) => {
    if (outcome.outcome === 'accepted') {
      setDone(true);
      notify({ kind: 'accepted', version: outcome.version });
    } else if (outcome.outcome === 'unconfirmed') notify({ kind: 'unconfirmed' });
    else if (outcome.outcome === 'not-applied') notify({ kind: 'not-applied' });
    refresh();
  };
  return (
    <Box
      padding="space.150"
      xcss={{
        borderColor: 'color.border',
        borderWidth: 'border.width',
        borderStyle: 'solid',
        borderRadius: 'radius.medium',
      }}
    >
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance={status[1]}>{status[0]}</Lozenge>
          {person(s.proposer)}
          <Text>{when(s.createdAt)}</Text>
        </Inline>
        <Change s={s} />
        {s.reason ? <Text>Reason: {s.reason}</Text> : null}
        {open && s.state === 'changed' && !preview ? (
          <Text>
            The page changed since this suggestion. The text and its surroundings are unchanged.
          </Text>
        ) : null}
        {open && byHand ? (
          <Text>
            {s.why}{' '}
            {canUpdate
              ? 'Apply it in the editor, then mark it applied by hand.'
              : 'An editor will apply it by hand.'}
          </Text>
        ) : null}
        {open && s.state === 'accepting' ? (
          <Text>Someone is accepting this suggestion.</Text>
        ) : null}
        {open && s.state === 'unconfirmed' ? (
          <Text>
            Confluence didn&apos;t confirm whether the accept updated the page. Check again reads
            the page history and settles it; nothing is written twice.
          </Text>
        ) : null}
        {open && stuck ? (
          <Text>
            A day later, Confluence&apos;s page history still doesn&apos;t say whether the accept
            updated the page. Check the page yourself, then mark it applied by hand or decline it.
          </Text>
        ) : null}
        {!open && s.decidedBy ? (
          <Inline space="space.050" alignBlock="center" shouldWrap>
            <Text>{status[0]} by</Text>
            {person(s.decidedBy)}
            <Text>{when(s.decidedAt)}</Text>
            {s.appliedVersion ? <Text>(version {s.appliedVersion})</Text> : null}
          </Inline>
        ) : null}
        {!open && !s.decidedBy && s.decidedAt ? (
          <Text>{`${status[0]} ${when(s.decidedAt)}`}</Text>
        ) : null}
        {s.note ? <Text>Note: {s.note}</Text> : null}

        {preview ? (
          // The change is shown just above: the confirmation is its buttons, one line when the
          // page changed since the suggestion (Accept's read is newer than the list's), and a
          // warning when someone's unpublished edits are at risk. Cancel comes first and takes the
          // focus, where Accept was: an impatient second click or Enter cancels.
          <Stack space="space.100">
            {preview.changed ? <Text>The page changed since this was suggested.</Text> : null}
            {preview.unpublished ? (
              <SectionMessage appearance="warning">
                <Text>{unpublishedWarning}</Text>
              </SectionMessage>
            ) : null}
            <Inline space="space.100">
              <Button
                appearance="subtle"
                autoFocus
                isDisabled={held('')}
                onClick={() => {
                  setPreview(null);
                  setRefocusUntil(answers);
                }}
              >
                Cancel
              </Button>
              <LoadingButton
                appearance="primary"
                isLoading={loading('accept')}
                isDisabled={held('accept')}
                onClick={() =>
                  call('accept', { previewId: preview.previewId }, (r) => {
                    setPreview(null);
                    accepted(readOutcome(r));
                  })
                }
              >
                Accept and update page
              </LoadingButton>
            </Inline>
          </Stack>
        ) : null}

        {declining !== null ? (
          <Stack space="space.050">
            <Label labelFor={`note-${s.id}`}>Note to the person who suggested it (optional)</Label>
            {/*
              No `value`: UI Kit would put the field back to its last rendered text after each key,
              until the next render crosses the bridge, and a key pressed meanwhile would lose
              letters. `defaultValue` is only the text a newly opened field starts with.
            */}
            <TextArea
              id={`note-${s.id}`}
              autoFocus
              defaultValue={declining}
              maxLength={500}
              onChange={(e) => {
                note.current = String(e.target.value ?? '');
              }}
            />
            <Inline space="space.100">
              <LoadingButton
                appearance="danger"
                isLoading={loading('decline')}
                isDisabled={held('decline')}
                onClick={() =>
                  call('decline', { ...id, note: note.current }, (r) => (readStatus(r), refresh()))
                }
              >
                Decline suggestion
              </LoadingButton>
              <Button
                appearance="subtle"
                isDisabled={held('')}
                onClick={() => {
                  setDeclining(null);
                  setRefocusUntil(answers);
                }}
              >
                Cancel
              </Button>
            </Inline>
          </Stack>
        ) : null}

        {open && !preview && declining === null && !done ? (
          <Inline space="space.100" shouldWrap>
            {canUpdate && appliable ? (
              <LoadingButton
                appearance="primary"
                autoFocus={focus('preview')}
                isLoading={loading('preview')}
                isDisabled={held('preview')}
                onClick={() => call('preview', id, (r) => setPreview(readPreview(r)))}
              >
                Accept
              </LoadingButton>
            ) : null}
            {canUpdate && (byHand || stuck || (refused && appliable)) ? (
              <LoadingButton
                autoFocus={focus('applied')}
                isLoading={loading('applied')}
                isDisabled={held('applied')}
                onClick={() => call('applied', id, (r) => (readStatus(r), refresh()))}
              >
                Applied by hand
              </LoadingButton>
            ) : null}
            {canUpdate && (claimed || stuck) ? (
              <LoadingButton
                appearance="primary"
                autoFocus={focus('check')}
                isLoading={loading('check')}
                isDisabled={held('check')}
                onClick={() => call('check', id, (r) => accepted(readOutcome(r)))}
              >
                Check again
              </LoadingButton>
            ) : null}
            {canUpdate && !claimed ? (
              <Button
                autoFocus={focus('decline-open')}
                isDisabled={held('')}
                onClick={() => setDeclining(note.current)}
              >
                Decline
              </Button>
            ) : null}
            {s.mine && !claimed ? (
              <LoadingButton
                appearance="subtle"
                autoFocus={focus('withdraw')}
                isLoading={loading('withdraw')}
                isDisabled={held('withdraw')}
                onClick={() => call('withdraw', id, (r) => (readStatus(r), refresh()))}
              >
                Withdraw
              </LoadingButton>
            ) : null}
          </Inline>
        ) : null}
        {error ? (
          <SectionMessage appearance="error">
            <Text>{error}</Text>
          </SectionMessage>
        ) : null}
      </Stack>
    </Box>
  );
}

type Notice =
  | { kind: 'accepted'; version: number | null }
  | { kind: 'unconfirmed' }
  | { kind: 'not-applied' }
  | { kind: 'lost'; suggestionId: string }
  | { kind: 'refused'; suggestionId: string; message: string };

/** `open`: the IDs of the open suggestions in the list shown now, or null when none is shown. */
function NoticeMessage({ notice, open }: { notice: Notice; open: string[] | null }) {
  const gone = 'suggestionId' in notice && open !== null && !open.includes(notice.suggestionId);
  if (notice.kind === 'refused')
    // Shown under the suggestion while it is listed; here once it has left the list.
    return gone ? (
      <SectionMessage appearance="error">
        <Text>{notice.message}</Text>
      </SectionMessage>
    ) : null;
  if (notice.kind === 'lost') {
    // Accepted, declined or withdrawn meanwhile: only the page says which.
    return (
      <SectionMessage appearance="warning" title="No answer from the app">
        <Text>
          The connection failed after you chose Accept and update page, so the page may have been
          updated. Nothing is written twice; the list below is read again to show where the
          suggestion stands.
          {gone ? ' The suggestion is no longer open. Reload the page to see it.' : ''}
        </Text>
        {gone ? (
          <Button autoFocus onClick={reload}>
            Reload page
          </Button>
        ) : null}
      </SectionMessage>
    );
  }
  if (notice.kind === 'accepted')
    return (
      <SectionMessage appearance="success" title="Page updated">
        <Text>
          {notice.version
            ? `The suggestion is in version ${notice.version} of the page.`
            : 'The suggestion is applied.'}{' '}
          Reload the page to see it.
        </Text>
        <Button autoFocus onClick={reload}>
          Reload page
        </Button>
      </SectionMessage>
    );
  if (notice.kind === 'unconfirmed')
    return (
      <SectionMessage appearance="warning" title="Update not confirmed">
        <Text>
          Confluence didn&apos;t confirm the update. In a minute, choose Check again: it reads the
          page history and never writes twice.
        </Text>
      </SectionMessage>
    );
  return (
    <SectionMessage appearance="information" title="Not applied">
      <Text>The page wasn&apos;t changed. The suggestion is open again.</Text>
    </SectionMessage>
  );
}

function Suggestions() {
  const [state, setState] = useState<{ value?: ReturnType<typeof readList>; error?: string }>({});
  const [round, setRound] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [answers, setAnswers] = useState(0);
  const latest = useRef(0);
  useEffect(() => {
    const n = ++latest.current;
    invoke<unknown>('list')
      .then((response) => {
        if (n !== latest.current) return;
        const value = readList(response);
        setState({ value });
        setAnswers((a) => a + 1);
        // A refusal's reason is for a suggestion that left the list; while it stays, its card
        // shows the reason, and a later read without it must not bring the old reason back.
        setNotice((was) =>
          was?.kind === 'refused' &&
          value.suggestions.some((s) => s.id === was.suggestionId && s.status === 'open')
            ? null
            : was,
        );
      })
      .catch((error: unknown) => {
        if (n !== latest.current) return;
        setAnswers((a) => a + 1);
        // A lost connection keeps the list shown; a refusal (the page hidden) removes it.
        setState((was) =>
          error instanceof PublicResponseError || !was.value
            ? { error: failure(error) }
            : { value: was.value, error: failure(error) },
        );
      });
  }, [round]);
  const refresh = () => setRound((r) => r + 1);
  if (state.error && !state.value) {
    // A draft, blog post or live doc is an expected state, not a failure: no retry to offer.
    const expected = state.error === notPublished;
    return (
      <Stack space="space.200">
        {notice ? <NoticeMessage notice={notice} open={null} /> : null}
        <SectionMessage
          appearance={expected ? 'warning' : 'error'}
          title="Suggestions couldn't be loaded."
        >
          <Text>{state.error}</Text>
          {expected ? null : (
            <Button autoFocus onClick={refresh}>
              Try again
            </Button>
          )}
        </SectionMessage>
      </Stack>
    );
  }
  if (!state.value) return <Spinner label="Loading suggestions…" />;
  const { canUpdate, suggestions } = state.value;
  const open = suggestions.filter((s) => s.status === 'open');
  const decided = suggestions.filter((s) => s.status !== 'open');
  return (
    <Stack space="space.200">
      {notice ? <NoticeMessage notice={notice} open={open.map((s) => s.id)} /> : null}
      {state.error ? (
        <SectionMessage appearance="error">
          <Text>{state.error}</Text>
        </SectionMessage>
      ) : null}
      {canUpdate && !open.length ? (
        <Text>
          No open suggestions on this page. Anyone who can view it can select text and choose
          Suggest an edit.
        </Text>
      ) : null}
      {!canUpdate && !suggestions.length ? (
        <Text>You have no suggestions on this page. Select text and choose Suggest an edit.</Text>
      ) : null}
      {open.length ? (
        <Text weight="bold">
          {canUpdate ? `Open (${open.length})` : `Your open suggestions (${open.length})`}
        </Text>
      ) : null}
      {open.map((s) => (
        <Item
          key={s.id}
          s={s}
          canUpdate={canUpdate}
          answers={answers}
          refresh={refresh}
          notify={setNotice}
        />
      ))}
      {decided.length ? <Text weight="bold">Your decided suggestions</Text> : null}
      {decided.map((s) => (
        <Item
          key={s.id}
          s={s}
          canUpdate={canUpdate}
          answers={answers}
          refresh={refresh}
          notify={setNotice}
        />
      ))}
      <Inline>
        <Button appearance="subtle" onClick={refresh}>
          Refresh
        </Button>
      </Inline>
    </Stack>
  );
}

function App() {
  const context = useProductContext();
  useEffect(() => {
    if (context) setConfluenceDates(context.locale, context.timezone);
  }, [context]);
  if (!context) return <Spinner label="Loading suggestions…" />;
  return <Suggestions />;
}
ForgeReconciler.render(<App />);
