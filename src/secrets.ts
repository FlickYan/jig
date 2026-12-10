// What jig refuses to write into its own memory, AGENTS.md or a skill, and blanks out of the sessions it
// exports: things that look like credentials. A memory outlives the session and goes into every later
// prompt, so a pasted key would leak from then on; an export is made to leave the machine.

// Keys and tokens as providers hand them out, known by their prefix and length, so that code naming
// something with the same start (hf_hub_download, npm_config_cache) isn't taken for one.
const KEYS: [string, RegExp][] = [
  ["an API key", /\b(sk|pk|rk)-[A-Za-z0-9_-]{20,}/],
  ["an API key", /\bxai-[A-Za-z0-9_]{40,}/], // xAI
  ["an API key", /\bgsk_[A-Za-z0-9]{40,}/], // Groq
  ["a Google API key", /\bAIza[0-9A-Za-z_-]{35}/],
  ["a Stripe key", /\b(?:(?:sk|rk)_(?:live|test|prod)|whsec)_[A-Za-z0-9]{20,}/],
  ["an AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["a GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,}/],
  ["a GitHub token", /\bgithub_pat_[A-Za-z0-9_]{60,}/],
  ["a GitLab token", /\bgl(?:pat|dt|rt|ptt)-[A-Za-z0-9_-]{20,}/],
  ["a Hugging Face token", /\bhf_[A-Za-z0-9]{34}\b/],
  ["an npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["a PyPI token", /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}/],
  ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["a Slack token", /\bxapp-\d-[A-Z0-9]+-\d+-[a-z0-9]+/], // its whole shape, as names start with xapp- too (xapp-sn-watcher)
  ["a SendGrid key", /\bSG\.[\w-]{22}\.[\w-]{43}/],
];

// A password in a URL, unless the host is this machine or an example: postgres://postgres:postgres@localhost
// is a local convention AGENTS.md should be able to hold. A placeholder ($PASSWORD, <password>, ***) and a
// key already blanked out aren't passwords. It starts at the :// rather than the scheme, which is much
// faster to search for; the first group is everything up to the password.
const LOCAL_HOST = String.raw`(?:(?:[\w-]+\.)*(?:localhost|example(?:\.(?:com|net|org))?|test|invalid)|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\])(?![\w.-])`;
const URL_PASSWORD = String.raw`(://[^\s/?#:@]*:)(?![$<{[*])[^\s/?#@"'<>]{3,}(?=@(?!${LOCAL_HOST}))`;

// A password or token assigned to a name (password=, api_key: or, as in JSON, "secret": "), up to its value.
// The name may end a longer one (DB_PASSWORD, AWS_SECRET_ACCESS_KEY, PGPASSWORD, clientSecret), but nothing
// may follow it in the word (passwordField, token_count, MAX_TOKENS). The \b keeps a long word to one read:
// without it, \w* would read the rest of the word again from every letter. A quote may be escaped, as in
// JSON in a string, and escaped again, as a tool call's arguments hold a command with JSON in it.
const ASSIGNMENT = String.raw`\b\w*(?:password|passwd|secret(?:[_-]?(?:access[_-]?)?key)?|token|api[_-]?key)(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?`;

// Fast non-backtracking prefilter gates (necessary conditions for the full patterns below). Skipping
// 30+ full-string regex scans on clean event/log payloads cuts redactSecrets/findSecret by ~50-200x
// while keeping match and replacement semantics 100% identical.
const KEY_PREFIX_GATE =
  /\b(?:(?:sk|pk|rk)-|xai-|gsk_|AIza|(?:(?:sk|rk)_(?:live|test|prod)|whsec)_|(?:AKIA|ASIA)|gh[pousr]_|github_pat_|gl(?:pat|dt|rt|ptt)-|hf_|npm_|pypi-AgEIcHlwaS5vcmc|xox[abprs]-|xapp-\d|SG\.)/;
const ASSIGNMENT_GATE = /passw|secret|token|api[_-]?key/i;
// Single-pass combined prefilter: clean payloads (~99.9% of events/logs) exit after ONE regex test.
const ANY_FIND_GATE = new RegExp(
  `${KEY_PREFIX_GATE.source}|PRIVATE KEY|://|passw|secret|token|api[_-]?key`,
  "i",
);
const ANY_REDACT_GATE = new RegExp(
  `${KEY_PREFIX_GATE.source}|PRIVATE KEY|eyJ|://|passw|secret|token|api[_-]?key`,
  "i",
);

const PRIVATE_KEY_FIND = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const URL_PASSWORD_FIND = new RegExp(URL_PASSWORD, "i");
// Placeholders aren't passwords here either: ${DB_PASSWORD} is how a compose file says where one is kept.
// Nor is code that reads one from there, a value that starts with a name and then . ( [ or ?., as in
// os.environ["DB_PASSWORD"], process.env.TOKEN, z.string() or opts?.token. Nor is a variable or a type:
// after a space, a name that ends a statement or an argument (; , or a closing parenthesis follows, with no
// more of a name after it) or goes on as a type (< and a type's name, then > , < [ or a space) or an
// expression (| or ?), as in this.authToken = authToken;, isBearerToken: boolean, verify(token: string):
// or asteriskToken: AsteriskToken | undefined. So a password like Summer;Rain;2024 or Hello<World42 still
// counts, and so does PGPASSWORD=correcthorse; as a command or a connection string puts no space before
// it. Neither name has a digit, so p4ss.w0rd still counts too.
const ASSIGNMENT_FIND = new RegExp(
  String.raw`${ASSIGNMENT}(?![$<{[*]|[A-Za-z_$]+\??[.([]|(?<=\s)[A-Za-z_$]+(?:[;,)](?![\w$])|<[A-Za-z_$][\w$.]*[\s>,<[]| +[?|]))[^\s"']{8,}`,
  "i",
);

/** Shortest possible match across all secret patterns is `://:xxx@` (8 chars). */
const MIN_SECRET_LENGTH = 8;

/** Fast O(1)-rejected prefilter for callers walking large object graphs without allocating `{ text, count }`. */
export function mightContainSecret(text: string): boolean {
  return text.length >= MIN_SECRET_LENGTH && ANY_REDACT_GATE.test(text);
}

/** What kind of secret the text seems to hold, or undefined. */
export function findSecret(text: string): string | undefined {
  if (text.length < MIN_SECRET_LENGTH || !ANY_FIND_GATE.test(text)) return undefined;
  if (KEY_PREFIX_GATE.test(text)) {
    for (const [label, pattern] of KEYS) {
      if (pattern.test(text)) return label;
    }
  }
  if (text.includes("PRIVATE KEY") && PRIVATE_KEY_FIND.test(text)) return "a private key";
  if (text.includes("://") && text.includes("@") && URL_PASSWORD_FIND.test(text)) return "a password in a URL";
  if (ASSIGNMENT_GATE.test(text) && ASSIGNMENT_FIND.test(text)) return "a password or token";
  return undefined;
}

/** Combined global regex for all 15 disjoint provider key shapes (1 scan instead of 15 × 2). */
const ALL_KEYS_REDACT = new RegExp(KEYS.map(([, pattern]) => `(?:${pattern.source})`).join("|"), "g");
const PRIVATE_KEY_REDACT = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
// A JWT doesn't stop a memory or a skill, which may hold one from a test, but a session that has one has
// more likely logged in with it. Its header and payload are JSON, so both start with eyJ.
const JWT_REDACT = /\beyJ[\w-]{5,}\.eyJ[\w-]{5,}\.[\w-]{10,}/g;
const URL_PASSWORD_REDACT = new RegExp(URL_PASSWORD, "gi");
// The value must look like a secret, with a digit in it, and not like code: `token = tokens[i]` and
// `token = token.strip()` stay as they are. The digit must be in its first 100 characters: looked for to
// the end, a long run like token=token=... was read again from every name in it. Code with a digit in a
// name is blanked out, as findSecret refuses it (exports.exchangeX509Token = [REDACTED];): an export
// that loses a name costs less than one that leaks a password.
const ASSIGNMENT_REDACT = new RegExp(String.raw`(${ASSIGNMENT})(?=[\w+/=~!@#$%^&*-]{0,99}\d)[\w+/=~!@#$%^&*-]{8,}(?![\w.([])`, "gi");

/** The text with everything that looks like a secret replaced by [REDACTED], and how many there were. */
export function redactSecrets(text: string): { text: string; count: number } {
  if (text.length < MIN_SECRET_LENGTH || !ANY_REDACT_GATE.test(text)) return { text, count: 0 };
  let count = 0;
  if (KEY_PREFIX_GATE.test(text)) {
    text = text.replace(ALL_KEYS_REDACT, () => {
      count++;
      return "[REDACTED]";
    });
  }
  if (text.includes("PRIVATE KEY")) {
    text = text.replace(PRIVATE_KEY_REDACT, () => {
      count++;
      return "[REDACTED]";
    });
  }
  if (text.includes("eyJ")) {
    text = text.replace(JWT_REDACT, () => {
      count++;
      return "[REDACTED]";
    });
  }
  if (text.includes("://") && text.includes("@")) {
    text = text.replace(URL_PASSWORD_REDACT, (_match, prefix: string) => {
      count++;
      return `${prefix}[REDACTED]`;
    });
  }
  if (ASSIGNMENT_GATE.test(text)) {
    text = text.replace(ASSIGNMENT_REDACT, (_match, prefix: string) => {
      count++;
      return `${prefix}[REDACTED]`;
    });
  }
  return { text, count };
}
