// The real src/menu.tsx through the real
// @forge/react reconciler: each state of the Suggest an edit dialog, what it sends, and that a
// second click sends nothing.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mount, ok, refused, deferred, tick } from './support/ui-render.mjs';
import { hostField } from './support/host-field.mjs';

const one = {
  selected: 'due on Friday',
  count: 1,
  manual: '',
  choices: [{ before: 'is ', after: '.', manual: '' }],
};
const two = {
  selected: 'report',
  count: 2,
  manual: '',
  choices: [
    { before: 'The ', after: ' is due', manual: '' },
    {
      before: 'Send the ',
      after: '',
      manual: 'The text is inside code, a macro or a synced block.',
    },
  ],
};
const id = '11111111-1111-4111-8111-111111111111';

test('loading, then the selected text and the form; one click sends one submit and shows Sent', async () => {
  const first = deferred();
  const sent = deferred();
  const ui = await mount('menu.tsx', {
    answer: (name) => (name === 'locate' ? first.promise : sent.promise),
  });
  assert.equal(ui.spinner(), 'Finding the selected text…');
  assert.deepEqual(ui.invokes, [{ name: 'locate', payload: undefined }]);
  first.resolve(ok(one));
  await tick();
  assert.equal(ui.spinner(), null);
  // One place: shown with its surroundings.
  assert.match(ui.text(), /Selected text…is “due on Friday”\.…/);
  assert.equal(ui.all('RadioGroup').length, 0, 'no choice for a single occurrence');
  assert.deepEqual(ui.labels(), ['Suggest edit', 'Cancel']);
  assert.deepEqual(
    ui.all('TextArea').map((a) => [a.props.id.replace(/^forge-app-[^-]+-/, ''), a.props.maxLength]),
    [
      ['replacement', 2000],
      ['reason', 500],
    ],
  );
  await ui.type('replacement', 'due on Thursday');
  await ui.type('reason', 'Moved');
  await ui.pressTwice('Suggest edit');
  assert.equal(ui.count('submit'), 1, 'a second click sends nothing');
  assert.deepEqual(ui.invokes[1].payload, {
    key: ui.invokes[1].payload.key,
    count: 1,
    occurrence: 0,
    replacement: 'due on Thursday',
    reason: 'Moved',
  });
  // The pressed button stays enabled while it loads; `send` ignores further presses.
  assert.deepEqual(
    [ui.button('Suggest edit').loading, ui.button('Suggest edit').disabled],
    [true, false],
  );
  sent.resolve(ok({ id, manual: '' }));
  await tick();
  assert.deepEqual(ui.messages(), [
    {
      appearance: 'success',
      title: 'Suggestion sent',
      text: 'Editors of this page will see it under Suggestions.Close',
    },
  ]);
  await ui.press('Close');
  assert.deepEqual(ui.host, ['close']);
});

test('a repeated selection: nothing is sent until an occurrence is chosen; the chosen one is sent', async () => {
  const ui = await mount('menu.tsx', {
    answer: (name) =>
      name === 'locate'
        ? ok(two)
        : ok({ id, manual: 'The text is inside code, a macro or a synced block.' }),
  });
  const [group] = ui.all('RadioGroup');
  const scroller = ui.all('Box').find((b) => b.children?.includes(group));
  assert.deepEqual(
    scroller?.props.xcss,
    { maxHeight: '160px', overflowY: 'auto' },
    'a long list scrolls inside the dialog instead of pushing the buttons out',
  );
  assert.match(
    ui.text(),
    /This text appears 2 times\. Which one do you mean\?Tip: select a few more words to pick the exact spot\./,
  );
  assert.deepEqual(
    group.props.options.map((o) => o.label),
    ['…The “report” is due…', '…Send the “report”'],
  );
  await ui.type('replacement', 'summary');
  assert.equal(ui.button('Suggest edit').disabled, true);
  await ui.press('Suggest edit');
  assert.equal(ui.count('submit'), 0);
  assert.equal(group.props.value, null, 'nothing is chosen at first');
  group.props.onChange({ target: { value: '1' } });
  await tick();
  assert.equal(ui.all('RadioGroup')[0].props.value, '1', 'the choice shows as chosen');
  assert.deepEqual(ui.messages(), [
    {
      appearance: 'information',
      title: null,
      text: 'The text is inside code, a macro or a synced block. An editor will apply this suggestion by hand.',
    },
  ]);
  await ui.press('Suggest edit');
  const { key, ...sent } = ui.invokes.at(-1).payload;
  assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(
    { name: ui.invokes.at(-1).name, payload: sent },
    { name: 'submit', payload: { count: 2, occurrence: 1, replacement: 'summary', reason: '' } },
  );
  assert.match(
    ui.messages()[0].text,
    /^Editors of this page will see it under Suggestions and apply it by hand\./,
  );
});

test('an unchanged replacement is not sent; an empty one (a deletion) is', async () => {
  const ui = await mount('menu.tsx', {
    answer: (name) => (name === 'locate' ? ok(one) : ok({ id, manual: '' })),
  });
  await ui.type('replacement', 'due on Friday');
  assert.equal(ui.button('Suggest edit').disabled, true);
  await ui.press('Suggest edit');
  assert.equal(ui.count('submit'), 0);
  // Typed on, past the selected text, it can be sent again.
  await ui.type('replacement', 'due on Friday morning');
  assert.equal(ui.button('Suggest edit').disabled, false);
  await ui.type('replacement', '');
  assert.equal(ui.button('Suggest edit').disabled, false);
  await ui.press('Suggest edit');
  assert.equal(ui.invokes.at(-1).payload.replacement, '');
});

test('a refused locate shows the reason with Try again and Close; a refused submit keeps the form', async () => {
  let locates = 0;
  const ui = await mount('menu.tsx', {
    answer: (name) => {
      if (name === 'locate')
        return ++locates === 1 ? refused("You can't view this page.") : ok(one);
      return refused('This page has too many open suggestions.');
    },
  });
  assert.deepEqual(ui.messages(), [
    {
      appearance: 'error',
      title: 'Suggest an edit',
      text: "You can't view this page.Try againClose",
    },
  ]);
  await ui.press('Try again');
  assert.equal(ui.count('locate'), 2);
  await ui.type('replacement', 'x');
  await ui.press('Suggest edit');
  assert.deepEqual(ui.messages(), [
    { appearance: 'error', title: null, text: 'This page has too many open suggestions.' },
  ]);
  assert.equal(ui.button('Suggest edit').disabled, false, 'the form can be sent again');
  await ui.press('Suggest edit');
  assert.equal(ui.count('submit'), 2);
  // A retry names the same suggestion, so a lost first answer never stores two.
  const keys = ui.invokes.filter((i) => i.name === 'submit').map((i) => i.payload.key);
  assert.equal(new Set(keys).size, 1);
  assert.match(keys[0], /^[0-9a-f]{8}-/);
});

test('on a page that is not published, the dialog shows a warning with Close only, not an error', async () => {
  const ui = await mount('menu.tsx', {
    answer: () => refused('Suggestions work on published pages only.'),
  });
  assert.deepEqual(ui.messages(), [
    {
      appearance: 'warning',
      title: 'Suggest an edit',
      text: 'Suggestions work on published pages only.Close',
    },
  ]);
  assert.deepEqual(ui.labels(), ['Close']);
});

test('a lost connection and an answer of the wrong shape show the connection message, never raw text', async () => {
  for (const bad of [
    () => Promise.reject(Error('private socket detail')),
    () => ({ private: 1 }),
    () => ok({ count: -1 }),
  ]) {
    const ui = await mount('menu.tsx', { answer: bad });
    assert.deepEqual(
      ui.messages().map((m) => m.text),
      ['Connection failed. Try again.Try againClose'],
    );
  }
});

const submits = (ui) =>
  ui.invokes
    .filter((i) => i.name === 'submit')
    .map(({ payload }) => [payload.replacement, payload.reason]);

test('a replacement and a reason typed faster than the dialog renders are shown and sent whole', async () => {
  const ui = await mount('menu.tsx', {
    answer: (name) => (name === 'locate' ? ok(one) : ok({ id, manual: '' })),
  });
  const replacement = hostField(ui, 'replacement');
  const reason = hostField(ui, 'reason');
  assert.deepEqual([replacement.shown(), reason.shown()], ['', ''], 'both fields start empty');
  await replacement.type('due on Thursday');
  await reason.type('The deadline moved.');
  replacement.settle();
  reason.settle();
  assert.equal(replacement.shown(), 'due on Thursday');
  assert.equal(reason.shown(), 'The deadline moved.');
  await ui.press('Suggest edit');
  assert.deepEqual(submits(ui), [['due on Thursday', 'The deadline moved.']]);
});

test('Suggest edit pressed before the last keys are rendered sends what the fields show', async () => {
  const ui = await mount('menu.tsx', {
    answer: (name) => (name === 'locate' ? ok(one) : ok({ id, manual: '' })),
  });
  const replacement = hostField(ui, 'replacement');
  const reason = hostField(ui, 'reason');
  await replacement.type('due on Frida');
  await reason.type('Move');
  // The page's button still holds this render's handler.
  const { onClick } = ui.button('Suggest edit').node.props;
  // Now the selected text itself: nothing to suggest.
  replacement.press('y');
  onClick();
  await tick();
  assert.deepEqual(submits(ui), []);
  replacement.press('!');
  reason.press('d');
  onClick();
  await tick();
  assert.deepEqual(submits(ui), [['due on Friday!', 'Moved']]);
});

test('both fields keep their text when a submit is refused or its answer is lost; the next one sends all of it', async () => {
  for (const fail of [
    () => refused('This page has too many open suggestions.'),
    () => Promise.reject(Error('lost')),
  ]) {
    const ui = await mount('menu.tsx', {
      answer: (name) => (name === 'locate' ? ok(one) : fail()),
    });
    const replacement = hostField(ui, 'replacement');
    const reason = hostField(ui, 'reason');
    await replacement.type('due on Monday');
    await reason.type('Moved');
    await ui.press('Suggest edit');
    replacement.settle();
    reason.settle();
    assert.deepEqual([replacement.shown(), reason.shown()], ['due on Monday', 'Moved']);
    await replacement.type(' morning');
    await reason.type(' again');
    await ui.press('Suggest edit');
    assert.deepEqual(submits(ui), [
      ['due on Monday', 'Moved'],
      ['due on Monday morning', 'Moved again'],
    ]);
  }
});

test('a place chosen just before Suggest edit is the one sent', async () => {
  let fail = true;
  const ui = await mount('menu.tsx', {
    answer: (name) => {
      if (name === 'locate') return ok(two);
      return fail ? Promise.reject(Error('lost')) : ok({ id, manual: '' });
    },
  });
  await ui.type('replacement', 'summary');
  // The first choice of all, its render not on the page yet: that place, not a refusal to send.
  const choose = (value) => ui.all('RadioGroup')[0].props.onChange({ target: { value } });
  let { onClick } = ui.button('Suggest edit').node.props;
  choose('0');
  onClick();
  await tick();
  ({ onClick } = ui.button('Suggest edit').node.props);
  fail = false;
  choose('1');
  onClick();
  await tick();
  assert.deepEqual(
    ui.invokes.filter((i) => i.name === 'submit').map((i) => i.payload.occurrence),
    [0, 1],
  );
});

test('a second press before the first is rendered sends nothing more', async () => {
  const ui = await mount('menu.tsx', {
    answer: (name) => (name === 'locate' ? ok(one) : ok({ id, manual: '' })),
  });
  const replacement = hostField(ui, 'replacement');
  await replacement.type('due on Monday');
  const { onClick } = ui.button('Suggest edit').node.props;
  onClick();
  replacement.press('!');
  onClick();
  await tick();
  assert.deepEqual(submits(ui), [['due on Monday', '']]);
});
