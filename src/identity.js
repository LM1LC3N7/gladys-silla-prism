// -----------------------------------------------------------------------------
// Ids and marks.
//
// A wallbox is identified by its BASE TOPIC (the serial number only comes in
// the `hello` message, which the broker does not keep): its id is a digest of
// it, so the same base topic always gives the same device, even after /data
// was lost. FROZEN RULE: 12 hexadecimal digits of SHA-256, then `-2` for the
// second cable of a Prism DUO.
// -----------------------------------------------------------------------------

import { createHash, createHmac } from 'node:crypto';

export const wallboxId = (base) => createHash('sha256').update(base).digest('hex').slice(0, 12);

/** The platform id of the device of one cable. */
export const portId = (id, port) => (port === 1 ? id : `${id}-${port}`);

/** { id, port } of a platform id, or undefined. */
export function parsePortId(text) {
  const match = /^([0-9a-f]{12})(-2)?$/.exec(text ?? '');
  return match ? { id: match[1], port: match[2] ? 2 : 1 } : undefined;
}

const digest = (salt, label, text) =>
  createHmac('sha256', Buffer.from(salt, 'hex')).update(`${label}\n${text}`).digest();

/**
 * The mark of refused credentials: two bytes of independent digests. Too
 * short to find the password again (a dictionary leaves one word in 65536),
 * enough to recognize the same ones after a restart.
 */
export const refusedMark = (salt, credentials) => [
  digest(salt, 'refused-1', credentials)[0],
  digest(salt, 'refused-2', credentials)[0],
];

export const sameMark = (a, b) => Boolean(a && b) && a[0] === b[0] && a[1] === b[1];
