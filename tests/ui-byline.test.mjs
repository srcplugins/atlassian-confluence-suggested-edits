// The real src/byline.tsx through the real
// @forge/react reconciler: every state of the Suggestions popup, the editor-only actions, what
// each button sends, that no write button sends twice, and that a late answer never replaces a
// newer one. Expected texts and actions are from the spec's States, Features and Writes sections.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mount, ok, refused, deferred, tick } from './support/ui-render.mjs';
import { hostField } from './support/host-field.mjs';

const id = (n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const item = (n, more = {}) => ({
  id: id(n),
  status: 'open',
  state: 'ready',
  why: '',
  mine: false,
  proposer: 'proposer-1',
  createdAt: '2026-11-20T10:00:00.000Z',
  selected: `old ${n}`,
  before: 'The ',
  after: ' text',
  replacement: `new ${n}`,
  reason: '',
  note: '',
  decidedBy: null,
  decidedAt: null,
  appliedVersion: null,
  ...more,
});
const list = (canUpdate, ...suggestions) => ok({ canUpdate, suggestions });
const preview = { previewId: id(9), changed: false, unpublished: false };
/** Answers `list` from `lists` in turn (the last repeats) and other calls from `others`. */
const script = (lists, others = {}) => {
  let n = 0;
  return (name, payload) => {
    if (name === 'list') {
      const next = lists[Math.min(n++, lists.length - 1)];
      return typeof next === 'function' ? next() : next;
    }
    const answer = others[name];
    return typeof answer === 'function' ? answer(payload) : answer;
  };
};
const actions = (ui) => ui.labels().filter((l) => l !== 'Refresh');
/** The labels of the buttons that take focus when they appear. */
const focused = (ui) =>
  ui
    .buttons()
    .filter((b) => b.node.props.autoFocus)
    .map((b) => b.label);
/** Only `label` shows as loading, and it keeps focus: it is not disabled; every other is. */
const pressed = (ui, label) =>
  assert.deepEqual(
    ui
      .buttons()
      .filter((b) => b.label !== 'Refresh')
      .map((b) => [b.label, b.loading, b.disabled]),
    ui
      .buttons()
      .filter((b) => b.label !== 'Refresh')
      .map((b) => [b.label, b.label === label, b.label !== label]),
    label,
  );

test('loading shows a spinner; a failed first load shows the failure with Try again, never an empty list', async () => {
  const first = deferred();
  const ui = await mount('byline.tsx', {
    answer: script([first.promise, list(true)]),
  });
  assert.equal(ui.spinner(), 'Loading suggestions…');
  first.resolve(refused("You can't view this page."));
  await tick();
  assert.deepEqual(ui.messages(), [
    {
      appearance: 'error',
      title: "Suggestions couldn't be loaded.",
      text: "You can't view this page.Try again",
    },
  ]);
  assert.deepEqual(ui.labels(), ['Try again']);
  await ui.press('Try again');
  assert.equal(ui.count('list'), 2);
  assert.equal(ui.messages().length, 0);
});

test('on a page that is not published, the popup shows a warning with no retry, not an error', async () => {
  const ui = await mount('byline.tsx', {
    answer: script([refused('Suggestions work on published pages only.')]),
  });
  assert.deepEqual(ui.messages(), [
    {
      appearance: 'warning',
      title: "Suggestions couldn't be loaded.",
      text: 'Suggestions work on published pages only.',
    },
  ]);
  assert.deepEqual(ui.labels(), []);
});

test('every open state for an editor: its text and exactly its actions', async () => {
  const cases = [
    ['ready', '', ['Accept', 'Decline'], null],
    ['changed', '', ['Accept', 'Decline'], /The page changed since this suggestion/],
    [
      'manual',
      'The text has mixed formatting or links.',
      ['Applied by hand', 'Decline'],
      /The text has mixed formatting or links\. Apply it in the editor, then mark it applied by hand\./,
    ],
    [
      'outdated',
      'This text changed since the suggestion.',
      ['Applied by hand', 'Decline'],
      /This text changed since the suggestion\. Apply it in the editor/,
    ],
    ['accepting', '', ['Check again'], /Someone is accepting this suggestion\./],
    [
      'unconfirmed',
      '',
      ['Check again'],
      /Confluence didn't confirm whether the accept updated the page/,
    ],
    [
      'stuck',
      '',
      ['Applied by hand', 'Check again', 'Decline'],
      /A day later, Confluence's page history still doesn't say whether the accept updated the page\./,
    ],
  ];
  for (const [state, why, expected, text] of cases) {
    const ui = await mount('byline.tsx', { answer: script([list(true, item(1, { state, why }))]) });
    assert.deepEqual(actions(ui), expected, state);
    assert.match(ui.text(), /Open \(1\)/, state);
    assert.match(ui.text(), /…The “old 1” text…Replace with “new 1”/, state);
    if (text) assert.match(ui.text(), text, state);
    // Each state shows its own text and none of the others'.
    for (const [other, , , otherText] of cases)
      if (otherText && other !== state && !(state === 'outdated' && other === 'manual'))
        assert.doesNotMatch(ui.text(), otherText, `${state} shows ${other}'s text`);
    assert.doesNotMatch(ui.text(), /No open suggestions|You have no suggestions/, state);
    if (!['manual', 'outdated'].includes(state))
      assert.doesNotMatch(ui.text(), /applied by hand\./, `${state} asks for a hand edit`);
    assert.deepEqual(
      ui.all('Lozenge').map((l) => [ui.textOf(l), l.props.appearance]),
      [['Open', 'inprogress']],
      state,
    );
    assert.deepEqual(
      ui.all('User').map((u) => u.props.accountId),
      ['proposer-1'],
      state,
    );
  }
});

test('a non-editor sees no editor action in any state: only Withdraw on their own settled-open ones', async () => {
  for (const state of ['ready', 'changed', 'manual', 'outdated', 'accepting', 'unconfirmed']) {
    const ui = await mount('byline.tsx', {
      answer: script([list(false, item(1, { state, mine: true, why: 'Why.' }))]),
    });
    const expected = state === 'accepting' || state === 'unconfirmed' ? [] : ['Withdraw'];
    assert.deepEqual(actions(ui), expected, state);
    assert.match(ui.text(), /Your open suggestions \(1\)/, state);
    if (state === 'manual' || state === 'outdated')
      assert.match(ui.text(), /Why\. An editor will apply it by hand\./, state);
  }
  // Not theirs and not an editor (the service never sends this; the UI still offers nothing).
  const ui = await mount('byline.tsx', { answer: script([list(false, item(1))]) });
  assert.deepEqual(actions(ui), []);
});

test('an editor who is also the proposer gets both sets; a deletion reads as one', async () => {
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1, { mine: true, replacement: '', reason: 'Typo' }))]),
  });
  assert.deepEqual(actions(ui), ['Accept', 'Decline', 'Withdraw']);
  assert.match(ui.text(), /Delete this text/);
  assert.match(ui.text(), /Reason: Typo/);
});

test('decided suggestions: status, who decided, the version, the note, and no actions', async () => {
  const decided = (n, status, more = {}) =>
    item(n, {
      status,
      state: null,
      mine: true,
      decidedBy: 'editor-1',
      decidedAt: '2026-11-21T09:30:00.000Z',
      ...more,
    });
  const ui = await mount('byline.tsx', {
    answer: script([
      list(
        false,
        decided(1, 'accepted', { appliedVersion: 5 }),
        decided(2, 'declined', { note: 'Not now' }),
        decided(3, 'applied'),
        decided(4, 'withdrawn', { decidedBy: null }),
        decided(5, 'accepted', { proposer: null }),
      ),
    ]),
  });
  assert.deepEqual(actions(ui), []);
  assert.deepEqual(
    ui.all('Lozenge').map((l) => [ui.textOf(l), l.props.appearance]),
    [
      ['Accepted', 'success'],
      ['Declined', 'removed'],
      ['Applied by hand', 'success'],
      ['Withdrawn', 'default'],
      ['Accepted', 'success'],
    ],
  );
  const text = ui.text();
  assert.match(text, /Your decided suggestions/);
  assert.match(text, /Accepted by21 Nov 2026, 09:30\(version 5\)/);
  assert.match(text, /Note: Not now/);
  assert.match(text, /Withdrawn 21 Nov 2026, 09:30/);
  // A decision with its decider reads once, never also as the bare status and date.
  assert.doesNotMatch(text, /(Accepted|Declined|Applied by hand) 21 Nov 2026/);
  assert.match(text, /Former user/, 'an erased proposer');
  assert.doesNotMatch(text, /Open \(|Your open suggestions/);
});

test('Accept reads the page once; the confirmation is its two buttons, Cancel first and focused; it sends once and shows Page updated', async () => {
  const previewing = deferred();
  const accepting = deferred();
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1)), list(true)], {
      preview: () => previewing.promise,
      accept: () => accepting.promise,
    }),
  });
  await ui.pressTwice('Accept');
  assert.equal(ui.count('preview'), 1);
  assert.deepEqual(ui.invokes.at(-1), { name: 'preview', payload: { suggestionId: id(1) } });
  pressed(ui, 'Accept');
  previewing.resolve(ok(preview));
  await tick();
  // Cancel takes the place Accept had, and the focus: an impatient second click or Enter cancels.
  assert.deepEqual(actions(ui), ['Cancel', 'Accept and update page']);
  assert.deepEqual(focused(ui), ['Cancel']);
  // The change stays listed above; no version or message text repeats it.
  assert.deepEqual(ui.messages(), []);
  assert.doesNotMatch(ui.text(), /version 5|Suggested edit by|Accept and update the page\?/);
  assert.match(ui.text(), /…The “old 1” text…Replace with “new 1”/);
  assert.equal(ui.count('accept'), 0, 'nothing is written before the confirmation');
  await ui.pressTwice('Accept and update page');
  assert.equal(ui.count('accept'), 1, 'a second click sends nothing');
  assert.deepEqual(ui.invokes.at(-1), { name: 'accept', payload: { previewId: id(9) } });
  pressed(ui, 'Accept and update page');
  await ui.press('Cancel');
  assert.equal(ui.count('accept'), 1);
  accepting.resolve(ok({ outcome: 'accepted', version: 5 }));
  await tick();
  // The pressed button is gone: focus moves to Reload page.
  assert.deepEqual(focused(ui), ['Reload page']);
  assert.deepEqual(ui.messages(), [
    {
      appearance: 'success',
      title: 'Page updated',
      text: 'The suggestion is in version 5 of the page. Reload the page to see it.Reload page',
    },
  ]);
  assert.equal(ui.count('list'), 2, 'the list is read again');
  await ui.press('Reload page');
  assert.deepEqual(ui.host, ['reload']);
});

test('Cancel on the confirmation writes nothing; a page changed since the suggestion says so there', async () => {
  const line = 'The page changed since this was suggested.';
  const listed = /The page changed since this suggestion\./;
  // The list was read before someone published elsewhere on the page: only Accept's fresh read
  // knows the page changed (owner, 2026-12-02).
  for (const [state, changed] of [
    ['ready', true],
    ['changed', true],
    ['ready', false],
  ]) {
    const label = `${state}, preview changed ${changed}`;
    const ui = await mount('byline.tsx', {
      answer: script([list(true, item(1, { state }))], { preview: ok({ ...preview, changed }) }),
    });
    await ui.press('Accept');
    assert.deepEqual(ui.messages(), [], label);
    assert.deepEqual(actions(ui), ['Cancel', 'Accept and update page'], label);
    assert.equal(ui.text().split(line).length - 1, changed ? 1 : 0, label);
    // One line says it: the list's own note gives way to the confirmation's.
    assert.doesNotMatch(ui.text(), listed, label);
    await ui.press('Cancel');
    assert.equal(ui.count('accept'), 0, label);
    assert.deepEqual(actions(ui), ['Accept', 'Decline'], label);
    assert.equal(ui.text().includes(line), false, label);
    assert.equal(listed.test(ui.text()), state === 'changed', label);
  }
});

test('a preview over unpublished edits warns before the accept; without them it says nothing', async () => {
  const warning = 'Someone has unpublished edits on this page. Accepting can overwrite them.';
  for (const unpublished of [true, false]) {
    const ui = await mount('byline.tsx', {
      answer: script([list(true, item(1))], { preview: ok({ ...preview, unpublished }) }),
    });
    await ui.press('Accept');
    assert.deepEqual(
      ui.messages(),
      unpublished ? [{ appearance: 'warning', title: null, text: warning }] : [],
      String(unpublished),
    );
    assert.deepEqual(actions(ui), ['Cancel', 'Accept and update page']);
    assert.deepEqual(focused(ui), ['Cancel']);
  }
});

test('an unconfirmed accept shows Update not confirmed; Check again sends once and shows each outcome', async () => {
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1)), list(true, item(1, { state: 'unconfirmed' }))], {
      preview: ok(preview),
      accept: ok({ outcome: 'unconfirmed', version: 5 }),
    }),
  });
  await ui.press('Accept');
  await ui.press('Accept and update page');
  assert.equal(ui.messages()[0].title, 'Update not confirmed');
  assert.deepEqual(actions(ui), ['Check again']);
  for (const [outcome, title] of [
    [{ outcome: 'accepted', version: 5 }, 'Page updated'],
    [{ outcome: 'not-applied' }, 'Not applied'],
    [{ outcome: 'unconfirmed' }, 'Update not confirmed'],
  ]) {
    const checking = deferred();
    const again = await mount('byline.tsx', {
      answer: script([list(true, item(1, { state: 'unconfirmed' }))], {
        check: () => checking.promise,
      }),
    });
    await again.pressTwice('Check again');
    assert.equal(again.count('check'), 1);
    assert.deepEqual(again.invokes.at(-1).payload, { suggestionId: id(1) });
    checking.resolve(ok(outcome));
    await tick();
    assert.equal(again.messages()[0].title, title);
    assert.equal(again.count('list'), 2);
  }
});

test('Decline sends the note once; Withdraw and Applied by hand send once; each rereads the list', async () => {
  const pending = deferred();
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1))], { decline: () => pending.promise }),
  });
  await ui.press('Decline');
  assert.equal(ui.count('decline'), 0, 'the first press only opens the note');
  // Cancel closes the note; Decline opens it again.
  await ui.press('Cancel');
  assert.deepEqual(actions(ui), ['Accept', 'Decline']);
  await ui.press('Decline');
  assert.equal(ui.all('TextArea')[0].props.maxLength, 500);
  assert.equal(ui.all('TextArea')[0].props.autoFocus, true, 'the note takes the focus');
  await ui.type(`note-${id(1)}`, 'Not now');
  await ui.pressTwice('Decline suggestion');
  assert.equal(ui.count('decline'), 1);
  assert.deepEqual(ui.invokes.at(-1).payload, { suggestionId: id(1), note: 'Not now' });
  pending.resolve(ok({ status: 'declined' }));
  await tick();
  assert.equal(ui.count('list'), 2);

  for (const [label, name, state, mine] of [
    ['Withdraw', 'withdraw', 'ready', true],
    ['Applied by hand', 'applied', 'manual', false],
  ]) {
    const wait = deferred();
    const other = await mount('byline.tsx', {
      answer: script([list(true, item(1, { state, mine, why: 'Why.' }))], {
        [name]: () => wait.promise,
      }),
    });
    await other.pressTwice(label);
    assert.equal(other.count(name), 1, label);
    assert.deepEqual(other.invokes.at(-1).payload, { suggestionId: id(1) }, label);
    // While one action is out, no other action on the same suggestion sends.
    pressed(other, label);
    wait.resolve(ok({ status: name === 'withdraw' ? 'withdrawn' : 'applied' }));
    await tick();
    assert.equal(other.count('list'), 2, label);
  }
});

test('a refused accept shows its reason, closes the confirmation and shows the list as it is now', async () => {
  const changed = 'The page changed since you chose Accept. Choose Accept again.';
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1)), list(true, item(1, { state: 'changed' }))], {
      preview: ok(preview),
      accept: refused(changed),
    }),
  });
  await ui.press('Accept');
  await ui.press('Accept and update page');
  assert.equal(ui.count('list'), 2, 'the list is read again');
  assert.deepEqual(ui.messages(), [{ appearance: 'error', title: null, text: changed }]);
  assert.match(ui.text(), /The page changed since this suggestion\./, "the new list's state");
  // Nothing refused the write itself: Accept again, not Applied by hand.
  assert.deepEqual(actions(ui), ['Accept', 'Decline']);
});

test("a refusal's reason stays shown when the list read after it no longer holds the suggestion", async () => {
  for (const [name, error] of [
    ['preview', 'This suggestion is already in version 7 of the page.'],
    ['accept', 'This suggestion is no longer open.'],
  ]) {
    const ui = await mount('byline.tsx', {
      answer: script([list(true, item(1)), list(true)], {
        preview: ok(preview),
        [name]: refused(error),
      }),
    });
    await ui.press('Accept');
    if (name === 'accept') await ui.press('Accept and update page');
    assert.equal(ui.count('list'), 2, name);
    assert.deepEqual(ui.messages(), [{ appearance: 'error', title: null, text: error }], name);
    assert.match(ui.text(), /No open suggestions on this page\./, name);
  }
  // Once the list read after the refusal still holds it, the card shows the reason; a later
  // Refresh that no longer holds it doesn't bring the old reason back above the list.
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1)), list(true, item(1)), list(true)], {
      preview: refused('This suggestion is already in version 7 of the page.'),
    }),
  });
  await ui.press('Accept');
  assert.equal(ui.count('list'), 2);
  await ui.press('Refresh');
  assert.equal(ui.count('list'), 3);
  assert.deepEqual(ui.messages(), []);
});

test('when the confirmation or the note closes without a result, the focus goes to the card', async () => {
  // Cancel, a refusal, or a lost answer with the suggestion still open: the card's first action.
  for (const [label, others, lists, expected] of [
    ['Cancel', { preview: ok(preview) }, [list(true, item(1))], ['Accept']],
    [
      'refused',
      { preview: ok(preview), accept: refused('This confirmation expired. Choose Accept again.') },
      [list(true, item(1))],
      ['Accept'],
    ],
    [
      'refused, now outdated',
      {
        preview: ok(preview),
        accept: refused(
          'The page changed since you chose Accept, and this text with it. Apply it by hand or decline it.',
        ),
      },
      [list(true, item(1)), list(true, item(1, { state: 'outdated', why: 'Why.' }))],
      ['Applied by hand'],
    ],
    [
      'lost',
      { preview: ok(preview), accept: () => Promise.reject(Error('lost')) },
      [list(true, item(1))],
      ['Accept'],
    ],
  ]) {
    const ui = await mount('byline.tsx', { answer: script(lists, others) });
    assert.deepEqual(focused(ui), [], `${label}: nothing takes the focus on opening`);
    await ui.press('Accept');
    await ui.press(label === 'Cancel' ? 'Cancel' : 'Accept and update page');
    assert.deepEqual(focused(ui), expected, label);
  }
  const ui = await mount('byline.tsx', { answer: script([list(true, item(1))]) });
  await ui.press('Decline');
  await ui.press('Cancel');
  assert.deepEqual(focused(ui), ['Accept'], 'the note cancelled');
  // The focus is given once, for the action's own reread: a later Refresh that changes the card
  // takes nothing.
  for (const [label, others, lists] of [
    [
      'Cancel',
      { preview: ok(preview) },
      [list(true, item(1)), list(true, item(1, { state: 'outdated', why: 'Why.' }))],
    ],
    [
      'refused',
      { preview: ok(preview), accept: refused('This confirmation expired. Choose Accept again.') },
      [
        list(true, item(1)),
        list(true, item(1)),
        list(true, item(1, { state: 'outdated', why: 'Why.' })),
      ],
    ],
  ]) {
    const later = await mount('byline.tsx', { answer: script(lists, others) });
    await later.press('Accept');
    await later.press(label === 'Cancel' ? 'Cancel' : 'Accept and update page');
    await later.press('Refresh');
    assert.deepEqual(actions(later)[0], 'Applied by hand', label);
    assert.deepEqual(focused(later), [], label);
  }
});

test('only Confluence refusing the write offers Applied by hand; an expiry or a lost race does not', async () => {
  for (const [error, byHand] of [
    ['Confluence refused the update (409). Nothing was changed.', true],
    ['This confirmation expired. Choose Accept again.', false],
    ['Someone else is accepting this suggestion.', false],
    ['Someone has started editing this page since you chose Accept. Choose Accept again.', false],
  ]) {
    const ui = await mount('byline.tsx', {
      answer: script([list(true, item(1))], { preview: ok(preview), accept: refused(error) }),
    });
    await ui.press('Accept');
    await ui.press('Accept and update page');
    assert.equal(ui.messages()[0].text, error);
    assert.deepEqual(
      actions(ui),
      byHand ? ['Accept', 'Applied by hand', 'Decline'] : ['Accept', 'Decline'],
      error,
    );
  }
});

test('a refused decline offers no Applied by hand: only a refused accept does', async () => {
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1))], {
      decline: refused('This suggestion is no longer open.'),
    }),
  });
  await ui.press('Decline');
  await ui.press('Decline suggestion');
  assert.equal(ui.messages()[0].text, 'This suggestion is no longer open.');
  assert.deepEqual(actions(ui), ['Decline suggestion', 'Cancel'], 'the note stays open');
  await ui.press('Cancel');
  assert.deepEqual(actions(ui), ['Accept', 'Decline']);
});

test('only the button whose request is out shows as loading', async () => {
  for (const [label, name, state, mine] of [
    ['Accept', 'preview', 'ready', false],
    ['Applied by hand', 'applied', 'manual', false],
    ['Check again', 'check', 'unconfirmed', false],
    ['Withdraw', 'withdraw', 'ready', true],
  ]) {
    const wait = deferred();
    const ui = await mount('byline.tsx', {
      answer: script([list(true, item(1, { state, mine, why: 'Why.' }))], {
        [name]: () => wait.promise,
      }),
    });
    assert.deepEqual(
      ui.buttons().filter((b) => b.loading),
      [],
      `${label} before`,
    );
    await ui.press(label);
    assert.deepEqual(
      ui
        .buttons()
        .filter((b) => b.loading)
        .map((b) => b.label),
      [label],
      label,
    );
  }
  // The confirmation's and the note's own buttons too.
  for (const [open, label, name] of [
    ['Accept', 'Accept and update page', 'accept'],
    ['Decline', 'Decline suggestion', 'decline'],
  ]) {
    const wait = deferred();
    const ui = await mount('byline.tsx', {
      answer: script([list(true, item(1))], { preview: ok(preview), [name]: () => wait.promise }),
    });
    await ui.press(open);
    assert.deepEqual(
      ui.buttons().filter((b) => b.loading),
      [],
      `${label} before`,
    );
    await ui.press(label);
    assert.deepEqual(
      ui
        .buttons()
        .filter((b) => b.loading)
        .map((b) => b.label),
      [label],
      label,
    );
  }
});

test('an accept whose answer names no version still reads as applied', async () => {
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1)), list(true)], {
      preview: ok(preview),
      accept: ok({ outcome: 'accepted' }),
    }),
  });
  await ui.press('Accept');
  await ui.press('Accept and update page');
  assert.equal(
    ui.messages()[0].text,
    'The suggestion is applied. Reload the page to see it.Reload page',
  );
});

test('after an accept, a failed list reload keeps Page updated above the failure', async () => {
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1)), () => Promise.reject(Error('lost'))], {
      preview: ok(preview),
      accept: ok({ outcome: 'accepted', version: 5 }),
    }),
  });
  await ui.press('Accept');
  await ui.press('Accept and update page');
  const shown = ui.messages();
  assert.equal(shown[0].title, 'Page updated');
  assert.ok(shown.some((m) => m.text.includes('Connection failed. Try again.')));
});

test('an outcome notice is cleared when the next action starts', async () => {
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1), item(2)), list(true, item(2))], {
      preview: ok(preview),
      accept: ok({ outcome: 'unconfirmed', version: 5 }),
      decline: () => new Promise(() => undefined),
    }),
  });
  await ui.press('Accept');
  await ui.press('Accept and update page');
  assert.equal(ui.messages()[0].title, 'Update not confirmed');
  await ui.press('Decline');
  await ui.press('Decline suggestion');
  assert.ok(!ui.messages().some((m) => m.title === 'Update not confirmed'));
});

test('an editor whose list holds only decided suggestions still reads that none are open', async () => {
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1, { status: 'declined', state: null, mine: true }))]),
  });
  assert.match(ui.text(), /^No open suggestions on this page\./);
});

test('a lost accept answer closes the confirmation, reads the list again and never claims success', async () => {
  // The write may have landed: the list read after it says where the suggestion stands.
  for (const [after, gone] of [
    [list(true), true],
    [list(true, item(1, { state: 'accepting' })), false],
    [list(true, item(1)), false],
  ]) {
    const ui = await mount('byline.tsx', {
      answer: script([list(true, item(1)), after], {
        preview: ok(preview),
        accept: () => Promise.reject(Error('private')),
      }),
    });
    await ui.press('Accept');
    await ui.press('Accept and update page');
    assert.equal(ui.count('list'), 2, 'the list is read again');
    assert.ok(!ui.labels().includes('Accept and update page'), 'no retry of a used confirmation');
    const [notice, ...rest] = ui.messages();
    assert.deepEqual(rest, []);
    assert.equal(notice.title, 'No answer from the app', String(gone));
    assert.ok(!/Try again|Page updated/.test(notice.text), notice.text);
    // Said before the list's answer too, so it promises no result of that read.
    assert.doesNotMatch(notice.text, /was read again/);
    if (gone) {
      assert.match(notice.text, /The suggestion is no longer open\. Reload the page to see it\./);
      assert.deepEqual(focused(ui), ['Reload page']);
    } else assert.doesNotMatch(notice.text, /no longer open/);
  }
});

test('after an accept, the card offers no action while the list is read again', async () => {
  const listing = deferred();
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1)), () => listing.promise], {
      preview: ok(preview),
      accept: ok({ outcome: 'accepted', version: 5 }),
    }),
  });
  await ui.press('Accept');
  await ui.press('Accept and update page');
  assert.equal(ui.messages()[0].title, 'Page updated');
  assert.deepEqual(actions(ui), ['Reload page']);
  listing.resolve(list(true));
  await tick();
  assert.match(ui.text(), /No open suggestions on this page\./);
});

test('a late answer to an older list read never replaces a newer one', async () => {
  const first = deferred();
  const second = deferred();
  const third = deferred();
  const ui = await mount('byline.tsx', {
    answer: script([first.promise, second.promise, third.promise]),
  });
  first.resolve(list(true, item(1)));
  await tick();
  await ui.press('Refresh');
  await ui.press('Refresh');
  third.resolve(list(true, item(3)));
  await tick();
  second.resolve(list(true, item(2)));
  await tick();
  assert.match(ui.text(), /old 3/);
  assert.doesNotMatch(ui.text(), /old 2/);
});

test('the empty list names what to do, for an editor and for anyone else', async () => {
  const editor = await mount('byline.tsx', { answer: script([list(true)]) });
  assert.match(editor.text(), /^No open suggestions on this page\./);
  assert.doesNotMatch(editor.text(), /You have no suggestions/);
  assert.deepEqual(editor.labels(), ['Refresh']);
  const viewer = await mount('byline.tsx', { answer: script([list(false)]) });
  assert.match(viewer.text(), /^You have no suggestions on this page\./);
});

test('dates follow the Confluence locale and time zone', async () => {
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1))]),
    productContext: { locale: 'en_US', timezone: 'America/New_York' },
  });
  assert.match(ui.text(), /Nov 20, 2026, 5:00\sAM/);
});

test('a refresh refused after the page was hidden removes everything shown before', async () => {
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1)), refused("You can't view this page.")]),
  });
  assert.match(ui.text(), /old 1/);
  await ui.press('Refresh');
  assert.doesNotMatch(
    ui.text(),
    /old 1|new 1|Open \(/,
    'stored text stays on screen after the refusal',
  );
  assert.match(ui.text(), /You can't view this page\./);
  assert.deepEqual(ui.all('User'), []);
});

const notes = (ui) => ui.invokes.filter((i) => i.name === 'decline').map((i) => i.payload);

test('a decline note typed faster than the popup renders is shown and sent whole', async () => {
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1))], { decline: ok({ status: 'declined' }) }),
  });
  await ui.press('Decline');
  const note = hostField(ui, `note-${id(1)}`);
  await note.type('Not needed now');
  note.settle();
  assert.equal(note.shown(), 'Not needed now');
  await ui.press('Decline suggestion');
  assert.deepEqual(notes(ui), [{ suggestionId: id(1), note: 'Not needed now' }]);
});

test('Decline suggestion pressed before the last key is rendered sends the note the field shows', async () => {
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1))], { decline: ok({ status: 'declined' }) }),
  });
  await ui.press('Decline');
  const note = hostField(ui, `note-${id(1)}`);
  await note.type('Not no');
  // The page's button still holds this render's handler.
  const { onClick } = ui.button('Decline suggestion').node.props;
  note.press('w');
  onClick();
  await tick();
  assert.deepEqual(notes(ui), [{ suggestionId: id(1), note: 'Not now' }]);
});

test('a note stays through a refused decline, Refresh, and Cancel then Decline', async () => {
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1))], {
      decline: refused('This suggestion is no longer open.'),
    }),
  });
  await ui.press('Decline');
  const note = hostField(ui, `note-${id(1)}`);
  await note.type('Not');
  await ui.press('Decline suggestion');
  await ui.press('Refresh');
  note.settle();
  assert.equal(note.shown(), 'Not');
  await note.type(' now');
  await ui.press('Cancel');
  note.settle();
  assert.equal(note.shown(), null, 'the note is closed');
  await ui.press('Decline');
  note.settle();
  assert.equal(note.shown(), 'Not now');
  await note.type(', later');
  await ui.press('Decline suggestion');
  assert.deepEqual(
    notes(ui).map((n) => n.note),
    ['Not', 'Not now, later'],
  );
});

test('each suggestion has its own note, also when another one leaves the list', async () => {
  const ui = await mount('byline.tsx', {
    answer: script([list(true, item(1), item(2)), list(true, item(2))], {
      decline: ok({ status: 'declined' }),
    }),
  });
  await ui.press('Decline');
  await ui.press('Decline');
  const first = hostField(ui, `note-${id(1)}`);
  const second = hostField(ui, `note-${id(2)}`);
  await first.type('Wrong date');
  assert.equal(second.shown(), '');
  await second.type('Wrong team');
  await ui.press('Decline suggestion');
  first.settle();
  second.settle();
  assert.equal(first.shown(), null, 'the declined suggestion is gone');
  assert.equal(second.shown(), 'Wrong team');
  await ui.press('Decline suggestion');
  assert.deepEqual(notes(ui), [
    { suggestionId: id(1), note: 'Wrong date' },
    { suggestionId: id(2), note: 'Wrong team' },
  ]);
});
