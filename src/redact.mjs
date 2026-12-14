const SECRET_KEY = /(?:password|passwd|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|authorization|cookie)$/i;

const redactValue = (value, key) => {
  if (typeof value === 'string') return SECRET_KEY.test(key ?? '') ? '[redacted]' : redact(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redactValue(item, name)]));
  return value;
};

// Command lines log one JSON event per line, with quotes inside strings escaped, so each string is cleaned on its own.
export function redactLog(text) {
  const lines = String(text ?? '').split('\n');
  const parsed = lines.map((line) => {
    try {
      const value = JSON.parse(line);
      return value && typeof value === 'object' ? JSON.stringify(redactValue(value)) : null;
    } catch {
      return null;
    }
  });
  if (parsed.every((line) => line === null)) return redact(text);
  return lines.map((line, index) => parsed[index] ?? redact(line)).join('\n');
}

export function redact(text, secrets = []) {
  let clean = String(text ?? '');
  for (const secret of secrets.filter(Boolean)) clean = clean.replaceAll(secret, '[redacted]');
  return clean
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/\b(?:Bearer|Basic)\s+[\w+\/.=-]+/gi, '[redacted authorization]')
    .replace(/((?:[\w-]*(?:password|passwd|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key)|(?:authorization|cookie|key))["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s,}\]]+)/gi, '$1[redacted]')
    .replace(/-----BEGIN (?:[^\r\n]* )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[^\r\n]* )?PRIVATE KEY-----|$)/g, '[redacted private key]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w_]{12,}|AIza[\w-]{25,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)\b/g, '[redacted token]')
    .replace(/\b[\w.!#$%&'*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+\b/g, '[redacted email]');
}
