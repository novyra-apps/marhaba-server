'use strict';
/**
 * Pilot allowlist. Server-enforced, independent of Google OAuth "Testing"
 * mode. In production mode (token verification on) a verified Google account is
 * accepted ONLY if its email is listed in ALLOWED_EMAILS (comma separated) and
 * Google reports the email as verified. If ALLOWED_EMAILS is empty the server
 * rejects everyone, unless OPEN_REGISTRATION=1 is set explicitly.
 */
function parseList(s) {
  return new Set(
    String(s || '')
      .split(',')
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean)
  );
}

function makeAllowlist(env) {
  const emails = parseList(env.ALLOWED_EMAILS);
  const open = env.OPEN_REGISTRATION === '1';
  return {
    emails,
    open,
    /** @param {{email?:string, emailVerified?:boolean}} v verified Google identity */
    allows(v) {
      if (!v) return false;
      if (open) return true;
      if (!v.email || v.emailVerified !== true) return false;
      return emails.has(String(v.email).trim().toLowerCase());
    },
  };
}

module.exports = { makeAllowlist, parseList };
