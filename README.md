# Suggested Edits for Confluence

[![Check](https://github.com/srcplugins/atlassian-confluence-suggested-edits/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/srcplugins/atlassian-confluence-suggested-edits/actions/workflows/check.yml?query=branch%3Amain)

**Suggest, review and accept changes to Confluence pages.**

Readers can propose replacement wording on a published Confluence page. An editor reviews the change in context and can publish it as a new page version without retyping it.

[Watch the demo](https://youtu.be/7b46DjC3Dy8) · [Atlassian Marketplace](https://marketplace.atlassian.com/apps/3627148502/suggested-edits-for-confluence) · [Website](https://srcplugins.com/plugins/atlassian/suggested-edits-for-confluence/)

## Features

- **Suggest replacement text.** Select up to 500 characters, open **··· → Suggest an edit** in the selection toolbar and enter a single-line replacement of up to 2,000 characters. Leave it empty to suggest a deletion. You can add a reason of up to 500 characters. If the selected text appears more than once on the page, choose which one you mean, or select a few more words.
- **Review open suggestions.** Open **Suggestions** under the page title. Editors see every open suggestion on that page, oldest first. Readers see their own suggestions and can withdraw an open one. Editors receive no notification.
- **Accept a suggestion.** Select **Accept**, then **Accept and update page** to publish the change as you, in one new page version. If the page changed since the suggestion was made, the confirmation says so. If someone has unpublished edits on the page, a warning says so, because accepting can overwrite them. Let that person publish first, then accept again.
- **Handle text that needs a manual edit.** For selections the app cannot safely replace, edit and publish the page yourself, then select **Applied by hand**. Editors can also decline a suggestion with an optional note. The reader can see the outcome under **Suggestions**.

Supported on published pages in global Confluence Cloud spaces. You can also suggest an edit to a space's home page from the space's overview. Each page can have up to 100 open suggestions, including up to 20 from one person. No configuration is required.

## Changes to Confluence

Installation adds **Suggest an edit** to the selection toolbar and **Suggestions** under page titles. Submitting, declining, withdrawing and marking a suggestion **Applied by hand** update the suggestion record only.

Accepting a suggestion changes the selected wording in the published page. The version message includes a reference and, when available, the reader's name. You can restore an earlier version through Confluence page history. Accepted changes and their version messages remain after uninstall.

## Permissions

You need view access to suggest an edit or see your own suggestions. Page edit permission is required to review other readers' open suggestions, accept or decline changes, mark them as applied by hand or check an unconfirmed update. Only the author can withdraw their suggestion. Confluence access is checked on every action.

| Scope | Purpose |
| --- | --- |
| `read:confluence-user` | Show the name of the person who suggested an edit in the version message, as you. |
| `read:page:confluence` | Read the page, its unpublished draft, its versions and whether you may edit it, as you. |
| `report:personal-data` | Report the stored account IDs to Atlassian each week, as its user privacy rules require, and learn which accounts were closed. |
| `storage:app` | Store suggestions, accept confirmations and the account IDs they name. |
| `write:page:confluence` | Write the accepted change to the page, as you. |

## Data

Atlassian Forge stores the selected text with up to 40 characters on each side, the replacement, the reason and any decision note. Records also include the page ID, position, versions, status, dates and account IDs involved. The confirmation an editor opens with **Accept** stores the reviewer's ID, page version, a fingerprint of the proposed page and whether a draft warning appeared. It can't be used after 10 minutes, and Forge deletes it within 48 hours. The app stores excerpts rather than full page bodies and logs no content or identifiers.

Daily cleanup removes open suggestions after 180 days and decided suggestions 30 days after the decision. The same schedule applies if a page is restricted, trashed or deleted. Each week the app reports stored account IDs to Atlassian and removes closed accounts' IDs from suggestions. The app records when each ID was last stored and clears unused IDs during weekly reporting. The suggestion text remains until cleanup. A name already recorded in Confluence page history remains visible to people who can read that history.

The app declares no external network access. Forge retains app data for 28 days after uninstall. Reinstalling does not automatically restore it.

## Support

For questions, bug reports, or feature requests, email **support@srcplugins.com** or open an issue on [**GitHub**](https://github.com/srcplugins/atlassian-confluence-suggested-edits/issues).

## License

[Apache License 2.0](LICENSE.md). Third-party production dependencies are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
