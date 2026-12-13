// The replacement corpus through the real handlers (spec, Proof of concept step 5): every
// selection is suggested as a view-only user and reviewed by an editor. Pass: no write changes
// anything but the intended text, every ordinary selection is replaced, and every other one is
// manual with no write.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from './support/app.mjs';
import { blocks, corpus } from './support/corpus.mjs';

const viewer = 'viewer-1';
const editor = 'editor-1';

/** The k-th occurrence of `needle` in `haystack` replaced, counting without overlap. */
function replaceNth(haystack, needle, k, replacement) {
  let at = -1;
  for (let i = 0; i <= k; i++) {
    at = haystack.indexOf(needle, at < 0 ? 0 : at + needle.length);
    if (at < 0) return undefined;
  }
  return haystack.slice(0, at) + replacement + haystack.slice(at + needle.length);
}

test('30 pages, 90 selections: only the intended text ever changes', async () => {
  let ordinary = 0;
  let replaced = 0;
  let manual = 0;
  for (const page of corpus) {
    for (const [i, s] of page.selections.entries()) {
      const label = `${page.name} #${i + 1} (${s.kind})`;
      const { site, ok, call } = app();
      site.page(page.id, page.body, { viewers: [viewer], editors: [editor] });
      site.name(viewer, 'Vera Viewer');
      const where = await ok(viewer, 'locate', { pageId: page.id, selected: s.selected });
      if (s.kind === 'choice') assert.ok(where.count > 1 && !where.manual, label);
      if (s.kind === 'replace') assert.equal(where.count, 1, label);
      const submitted = await ok(viewer, 'submit', {
        pageId: page.id,
        selected: s.selected,
        payload: {
          count: where.count,
          occurrence: s.occurrence ?? 0,
          replacement: s.replacement,
          reason: '',
        },
      });
      const before = JSON.parse(site.body(page.id));
      if (s.kind === 'manual') {
        manual++;
        assert.match(submitted.manual, s.reason, label);
        const list = await ok(editor, 'list', { pageId: page.id });
        assert.equal(list.suggestions[0].state, 'manual', label);
        const preview = await call(editor, 'preview', {
          pageId: page.id,
          payload: { suggestionId: submitted.id },
        });
        assert.equal(preview.ok, false, label);
        assert.equal(site.versions(page.id).length, 1, `${label}: manual wrote`);
        assert.equal(
          site.calls.filter((c) => c.method === 'PUT').length,
          0,
          `${label}: manual wrote`,
        );
        continue;
      }
      ordinary++;
      assert.equal(submitted.manual, '', label);
      const preview = await ok(editor, 'preview', {
        pageId: page.id,
        payload: { suggestionId: submitted.id },
      });
      const outcome = await ok(editor, 'accept', {
        pageId: page.id,
        payload: { previewId: preview.previewId },
      });
      assert.deepEqual(outcome, { outcome: 'accepted', version: 2 }, label);
      replaced++;
      const versions = site.versions(page.id);
      assert.equal(versions.length, 2, label);
      assert.equal(versions[1].authorId, editor, label);
      assert.match(
        versions[1].message,
        /^Suggested edit by Vera Viewer \(ref [0-9a-f]{8}\)$/,
        label,
      );

      // Independent check: every block but the named one is byte-for-byte the same, the named one
      // reads as its old text with the nth occurrence inside it replaced, and the document's
      // structure (block paths) is unchanged.
      const after = JSON.parse(versions[1].body);
      const old = blocks(before);
      const now = blocks(after);
      assert.deepEqual(
        now.map((b) => b.path),
        old.map((b) => b.path),
        `${label}: structure changed`,
      );
      const targets = old.filter((b) => b.text.includes(s.block));
      assert.equal(targets.length, 1, `${label}: the corpus names one block`);
      const [target] = targets;
      for (const [j, b] of old.entries()) {
        if (b.path === target.path) {
          assert.equal(
            now[j].text,
            replaceNth(b.text, s.selected, s.nth, s.replacement),
            `${label}: wrong text in the target block`,
          );
          const node = now[j].node.content.find((k) => k.text?.includes(s.replacement));
          assert.deepEqual(
            (node?.marks ?? []).map((m) => m.type).sort(),
            (s.marks ?? []).sort(),
            `${label}: marks`,
          );
        } else assert.deepEqual(now[j].node, b.node, `${label}: collateral change at ${b.path}`);
      }
      // Outside the blocks, the document is the same too (attributes, macros, code).
      const strip = (doc) => {
        const copy = structuredClone(doc);
        const at = (d, path) => path.split('.').reduce((n, k) => n.content[Number(k)], d);
        for (const b of blocks(copy)) at(copy, b.path).content = [];
        return copy;
      };
      assert.deepEqual(strip(after), strip(before), `${label}: change outside the blocks`);
      // Inline comments elsewhere keep their marks.
      const comments = (d) =>
        JSON.stringify(d)
          .match(/"id":"c-\d+-\d"/g)
          ?.sort() ?? [];
      assert.deepEqual(comments(after), comments(before), `${label}: inline comments`);
    }
  }
  assert.equal(ordinary + manual, 90);
  // Every ordinary selection replaced (the POC's bar is 80%).
  assert.equal(replaced, ordinary);
  assert.ok(replaced / ordinary >= 0.8);
});
