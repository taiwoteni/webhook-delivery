import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * One operator token. API clients send it as `Authorization: Bearer <token>`. The dashboard uses Basic auth
 * with the token as the password (any user name), because a browser sends Basic credentials with every request
 * to the origin, including the EventSource stream, which can't set headers.
 */
export function isAuthorized(header: string | undefined, token: string): boolean {
  if (header === undefined) return false;
  const space = header.indexOf(' ');
  if (space === -1) return false;
  const scheme = header.slice(0, space).toLowerCase();
  const value = header.slice(space + 1).trim();

  let given: string;
  if (scheme === 'bearer') {
    given = value;
  } else if (scheme === 'basic') {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon === -1) return false;
    given = decoded.slice(colon + 1);
  } else {
    return false;
  }
  // Compare digests, so the comparison takes the same time whatever the lengths.
  const digest = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(given), digest(token));
}
