'use strict';

// Deliberately reject a whole line, before path shortening or length caps.
// A legacy "[.../callback?...]" no longer has a parseable URL or origin.
// Keep this list in sync across the independently packaged desktop and web.
const PRIVATE_DIAGNOSTIC = [
  /[?#]\S|%(?:25)*(?:3f|23|3d)|\\u00(?:3f|23|3d)|&(?:amp;)?[\w.-]+=/i,
  /\b(?:https?|wss?):(?:\/|\\)|\b(?:cachedUrl|liveHref|redirectUri|callbackUrl)\b/i,
  /(?:^|[^a-z0-9])(?:oauth2?|oidc|saml2?|samlresponse|samlrequest|relaystate|sso|authorize|callback|okta[-_]token[-_]storage)(?:$|[^a-z0-9])/i,
  /(?:^|[^a-z0-9])(?:authorization|bearer|cookie|password|secret|nonce|api[_ -]?key|client[_ -]?secret|(?:access|refresh|session|id|auth|oauth|security)[_ -]?token|(?:auth|authorization)[_ -]?code|code[_ -]?(?:verifier|challenge)|redirect[_ -]?uri|session[_ -]?state|token[_ -]?type|jwt)(?:$|[^a-z0-9])/i,
  /\b(?:token|assertion|signature|session[_-]?id|ticket|code|state)["'\\]*\s*[:=]\s*(?!(?:rows|empty|attached|detached|visible|hidden|dnc|eligible|no-compose|recently-messaged|holdOn|0|1|2|null)(?=\s|$))/i,
  /\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.|\bRUFLO-[a-z0-9]{4,}|supabase.*key/i,
];

// Only these literal selectors in known wait/selector syntax are CSS, not
// URL fragments. Keep checking the rest of the line for credential material.
function isPrivateDiagnostic(line) {
  const inspected = line.includes('#') ? line.replace(
    /(?:\bsel(?:ector)?=|\b(?:locator|waitForSelector)\(|\bwaiting for )\\?["']?(?:select#conversationSelectType|(?:textarea|input)?#message-input)(?=$|[\s,"'\\)])/g,
    '[selector]',
  ) : line;
  return PRIVATE_DIAGNOSTIC.some(pattern => pattern.test(inspected));
}

function redactDiagnosticLine(line) {
  if (!isPrivateDiagnostic(line)) return line;
  // Keep the machine event, never the URL, its path, or any parameters.
  const marker = line.match(/^(?:\[(?:INFO|WARN|ERROR)\] )?\[[A-Z][A-Z0-9_]{1,64}\](?=\s|$)/)?.[0];
  return marker ? marker + ' [REDACTED]' : '[REDACTED]';
}

function redactDiagnosticText(value) {
  return String(value ?? '').split('\n').map(redactDiagnosticLine).join('\n');
}

// JSON.stringify replacer for nested structured logger metadata and cached
// failure bundles. Scrub values under credential keys even if they are opaque.
function redactDiagnosticField(key, value) {
  if (key && isPrivateDiagnostic(key + '=')) return '[REDACTED]';
  return typeof value === 'string' ? redactDiagnosticText(value) : value;
}

module.exports = { isPrivateDiagnostic, redactDiagnosticLine, redactDiagnosticText, redactDiagnosticField };
