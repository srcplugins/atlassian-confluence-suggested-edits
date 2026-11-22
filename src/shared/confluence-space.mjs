// Shared srcplugins file, synchronized across repositories.
// @ts-check
// A space page's trusted context: the space comes from Forge's extension context, never from the
// payload, and the space Confluence returns must be the one asked for.
import { UserError } from './confluence.mjs';

const isRecord = /** @returns {value is Record<string, unknown>} */ (
  /** @type {unknown} */ value,
) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** @param {unknown} context */
export function spaceContext(context) {
  const space = isRecord(context) && isRecord(context.extension) && context.extension.space;
  if (
    !isRecord(context) ||
    typeof context.accountId !== 'string' ||
    !context.accountId.trim() ||
    !isRecord(space) ||
    typeof space.id !== 'string' ||
    !/^[1-9]\d*$/.test(space.id)
  )
    throw new UserError('Open this app in a Confluence space.');
  return { accountId: context.accountId, spaceId: space.id };
}

/** @param {unknown} [payload] */
export function requireEmptyPayload(payload = {}) {
  if (!isRecord(payload) || Object.keys(payload).length)
    throw new UserError('This operation does not accept custom inputs.');
}

/** @param {unknown} value @param {string} id */
export function requireSpace(value, id) {
  if (
    !isRecord(value) ||
    value.id !== id ||
    typeof value.key !== 'string' ||
    !value.key ||
    typeof value.name !== 'string' ||
    !value.name
  )
    throw new UserError('Confluence returned an invalid space.');
  return { id, key: value.key, name: value.name };
}
