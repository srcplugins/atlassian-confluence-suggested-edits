// The replacement corpus (spec, Proof of concept step 5): 30 pages shaped like knowledge base
// pages (policies, runbooks, how-tos, onboarding, release notes), six topics of each, with
// headings, nested lists, tables, panels, expands, the excerpt, code blocks, links, mentions,
// dates, status lozenges, emoji, inline comments and repeated phrases. Each page has three
// selections, each written down with its expected class before any run:
//   replace — one occurrence; the app replaces it
//   choice  — repeated; the proposer picks `occurrence`, the app replaces that one
//   manual  — the app refuses to apply it, for `reason`
// `block` names the block the change must land in (a substring only that block's text holds) and
// `nth` which occurrence inside that block; `marks` the marks the new text must carry. These are
// independent of the app's own counting, which runs across the whole page.

const text = (value, ...marks) => ({
  type: 'text',
  text: value,
  ...(marks.length ? { marks } : {}),
});
const strong = { type: 'strong' };
const em = { type: 'em' };
const link = (href) => ({ type: 'link', attrs: { href } });
const comment = (id) => ({ type: 'annotation', attrs: { id, annotationType: 'inlineComment' } });
const p = (...content) => ({ type: 'paragraph', content });
const h = (level, ...content) => ({ type: 'heading', attrs: { level }, content });
const li = (...content) => ({ type: 'listItem', content });
const ul = (...items) => ({ type: 'bulletList', content: items });
const ol = (...items) => ({ type: 'orderedList', attrs: { order: 1 }, content: items });
const cell = (...content) => ({ type: 'tableCell', attrs: {}, content });
const head = (...content) => ({ type: 'tableHeader', attrs: {}, content });
const row = (...cells) => ({ type: 'tableRow', content: cells });
const table = (...rows) => ({
  type: 'table',
  attrs: { isNumberColumnEnabled: false, layout: 'default' },
  content: rows,
});
const panel = (panelType, ...content) => ({ type: 'panel', attrs: { panelType }, content });
const expand = (title, ...content) => ({ type: 'expand', attrs: { title }, content });
const code = (value, language = 'bash') => ({
  type: 'codeBlock',
  attrs: { language },
  content: [text(value)],
});
const excerpt = (...content) => ({
  type: 'bodiedExtension',
  attrs: {
    extensionType: 'com.atlassian.confluence.macro.core',
    extensionKey: 'excerpt',
    parameters: { macroParams: {} },
  },
  content,
});
const toc = {
  type: 'extension',
  attrs: {
    extensionType: 'com.atlassian.confluence.macro.core',
    extensionKey: 'toc',
    parameters: { macroParams: {} },
  },
};
const mention = (name) => ({
  type: 'mention',
  attrs: { id: `acct-${name.toLowerCase().replace(/\W/g, '')}`, text: `@${name}` },
});
const date = (iso) => ({ type: 'date', attrs: { timestamp: String(Date.parse(iso)) } });
const status = (label, color = 'green') => ({
  type: 'status',
  attrs: { text: label, color, localId: `s-${label}` },
});
const emoji = (shortName, value) => ({ type: 'emoji', attrs: { shortName, text: value } });
const hardBreak = { type: 'hardBreak' };

const policy = (topic, n) => ({
  content: [
    toc,
    h(1, text(`${topic} policy`)),
    h(2, text('Purpose')),
    p(text(`This policy explains how ${topic} requests are approved. Approval needs a manager.`)),
    p(text('Every request '), text('must be logged', strong), text(' within two days.')),
    ul(
      li(
        p(text(`Contact the ${topic} desk first.`)),
        ul(li(p(text(`Then the ${topic} desk escalates.`)))),
      ),
      li(p(text('Keep the request number.'))),
    ),
    table(
      row(head(p(text('Role'))), head(p(text('Who')))),
      row(cell(p(text('Owner'))), cell(p(text(`The ${topic} desk lead`)))),
    ),
    panel(
      'info',
      p(
        text(`Questions go to the ${topic} desk `),
        emoji(':smile:', '🙂'),
        text(` by policy ${n}.`),
      ),
    ),
  ],
  selections: [
    {
      kind: 'replace',
      selected: `how ${topic} requests are approved`,
      replacement: `how ${topic} requests get approved`,
      block: 'This policy explains',
      nth: 0,
    },
    {
      kind: 'choice',
      selected: `the ${topic} desk`,
      occurrence: 1,
      replacement: `the ${topic} help desk`,
      block: 'Then the',
      nth: 0,
    },
    {
      kind: 'manual',
      selected: 'must be logged within',
      replacement: 'is logged within',
      reason: /mixed formatting/,
    },
  ],
});

const runbook = (topic, n) => ({
  content: [
    h(2, text(`Restart ${topic}`)),
    ol(
      li(p(text(`Stop the ${topic} service.`))),
      li(p(text(`Wait ten seconds for runbook ${n}.`))),
      li(p(text(`Start the ${topic} service.`))),
    ),
    code(`systemctl restart ${topic.toLowerCase()}`),
    p(text('Escalate to '), mention('Alex Doe'), text(' when it fails twice.')),
    p(text('Current state: '), status('ON TRACK')),
    expand('Rollback', p(text(`Rollback takes five minutes for ${topic}.`))),
  ],
  selections: [
    {
      kind: 'replace',
      selected: `Wait ten seconds for runbook ${n}.`,
      replacement: `Wait thirty seconds for runbook ${n}.`,
      block: 'Wait ten seconds',
      nth: 0,
    },
    {
      kind: 'manual',
      selected: `systemctl restart ${topic.toLowerCase()}`,
      replacement: 'systemctl reload',
      reason: /code, a macro/,
    },
    {
      kind: 'replace',
      selected: 'Rollback takes five minutes',
      replacement: 'Rollback takes ten minutes',
      block: 'Rollback takes',
      nth: 0,
    },
  ],
});

const howto = (topic, n) => ({
  content: [
    h(2, text(`Request ${topic} access`)),
    p(
      text(`To request ${topic} access, open `),
      text('the portal', link('https://example.com/portal')),
      text(' and choose New request.'),
    ),
    p(text('Then '), text('choose New request', comment(`c-${n}-1`)), text(' in the form.')),
    table(
      row(head(p(text('Step'))), head(p(text('Action')))),
      row(cell(p(text('1'))), cell(p(text(`Fill in the ${topic} form for case ${n}`)))),
      row(cell(p(text('2'))), cell(p(text('Wait for approval')))),
    ),
    p(text('Reviewed on '), date('2026-10-01'), text('.')),
    p(text('An older note', comment(`c-${n}-2`)), text(' stays commented.')),
  ],
  selections: [
    {
      kind: 'choice',
      selected: 'choose New request',
      occurrence: 1,
      replacement: 'select New request',
      block: 'in the form',
      nth: 0,
      marks: ['annotation'],
    },
    {
      kind: 'manual',
      selected: 'open the portal',
      replacement: 'visit the portal',
      reason: /mixed formatting or links/,
    },
    {
      kind: 'replace',
      selected: `Fill in the ${topic} form for case ${n}`,
      replacement: `Complete the ${topic} form for case ${n}`,
      block: 'Fill in the',
      nth: 0,
    },
  ],
});

const onboarding = (topic, n) => ({
  content: [
    h(1, text(`Welcome to ${topic}`)),
    p(
      text('Your buddy is '),
      mention('Sam Lee'),
      text(' and you start on '),
      date('2026-12-01'),
      text('.'),
    ),
    ul(
      li(
        p(text('Laptop setup')),
        ul(li(p(text(`Install the ${topic} client ${n}`))), li(p(text('Sign in once')))),
      ),
      li(p(text('Read the handbook'))),
    ),
    panel(
      'note',
      p(
        text(`Ask questions in the ${topic} channel.`),
        hardBreak,
        text('Someone answers within a day.'),
      ),
    ),
    excerpt(p(text(`Short summary of ${topic} onboarding.`))),
  ],
  selections: [
    {
      kind: 'replace',
      selected: `Install the ${topic} client ${n}`,
      replacement: `Install the ${topic} desktop client ${n}`,
      block: 'Install the',
      nth: 0,
    },
    {
      kind: 'manual',
      selected: `Short summary of ${topic} onboarding`,
      replacement: 'Summary',
      reason: /code, a macro/,
    },
    {
      kind: 'manual',
      selected: 'Your buddy is Sam Lee and',
      replacement: 'Your buddy is Kim and',
      reason: /mention, date, status, emoji or line break/,
    },
  ],
});

const releaseNotes = (topic, n) => ({
  content: [
    h(2, text(`Release ${n}.0`)),
    p(text(`This release fixes the ${topic} sync bug.`)),
    p(text('Status: '), status('DONE', 'blue')),
    ul(li(p(text(`Faster ${topic} search`))), li(p(text('Fixed login loop')))),
    p(text('Known issue: none.', em)),
    p(text('Thanks to everyone who reported the sync bug.')),
  ],
  selections: [
    {
      kind: 'replace',
      selected: 'Known issue: none.',
      replacement: 'Known issue: slow export.',
      block: 'Known issue',
      nth: 0,
      marks: ['em'],
    },
    {
      kind: 'manual',
      selected: `Faster ${topic} searchFixed login loop`,
      replacement: 'Faster everything',
      reason: /more than one paragraph/,
    },
    {
      kind: 'replace',
      selected: `the ${topic} sync bug`,
      replacement: `the ${topic} sync failure`,
      block: 'This release fixes',
      nth: 0,
    },
  ],
});

const topics = ['VPN', 'Backup', 'Payroll', 'Laptop', 'Wiki', 'Badge'];
const templates = [policy, runbook, howto, onboarding, releaseNotes];

/** The 30 pages, each with its ADF document and three selections. */
export const corpus = templates.flatMap((template, ti) =>
  topics.map((topic, i) => {
    const n = ti * topics.length + i + 1;
    const page = template(topic, n);
    return {
      id: String(5000 + n),
      name: `${template.name} ${topic}`,
      body: JSON.stringify({ type: 'doc', version: 1, content: page.content }),
      selections: page.selections,
    };
  }),
);

// What a reader sees of a block, for the independent check: text plus the inline nodes rendered.
const inline = (node) =>
  node.type === 'text'
    ? node.text
    : node.type === 'mention'
      ? node.attrs.text.replace(/^@/, '')
      : node.type === 'status'
        ? node.attrs.text.toUpperCase()
        : node.type === 'emoji'
          ? node.attrs.text
          : node.type === 'hardBreak'
            ? ' '
            : '';
/** Every block holding inline content, with its path and text, in document order. */
export function blocks(doc) {
  const out = [];
  const walk = (node, path) => {
    const kids = node.content ?? [];
    if (kids.some((k) => k.type === 'text')) {
      out.push({ path: path.join('.'), node, text: kids.map(inline).join('') });
      return;
    }
    kids.forEach((k, i) => walk(k, [...path, i]));
  };
  walk(doc, []);
  return out;
}
