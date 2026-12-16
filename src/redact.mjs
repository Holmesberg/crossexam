const SECRET_KEY = /(?:password|passwd|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|authorization|cookie)$/i;

const redactValue = (value, key, depth = 0) => {
  if (/^(?:reasoning|thinking|redacted_thinking)$/.test(key)) return '[omitted]';
  if (/^(?:reasoning|thinking|redacted_thinking)(?:_|$)/.test(value?.type)) return { type: value.type, omitted: true };
  if (typeof value === 'string') {
    if (SECRET_KEY.test(key ?? '')) return '[redacted]';
    // A string can hold JSON again, such as a tool's output inside an event.
    if (depth < 8 && /^\s*[[{]/.test(value)) {
      try {
        return JSON.stringify(redactValue(JSON.parse(value), undefined, depth + 1));
      } catch {}
    }
    return redact(value);
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, key, depth));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redactValue(item, name, depth)]));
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

// Every repetition is bounded or starts at a literal, so the time stays proportional to the text. Agents print megabytes.
export function redact(text, secrets = []) {
  let clean = String(text ?? '');
  for (const secret of secrets.filter(Boolean)) clean = clean.replaceAll(secret, '[redacted]');
  return clean
    .replace(/(:\/\/[^\s/@:]{1,256}:)[^\s/@]{1,1024}@/g, '$1[redacted]@')
    .replace(/\b(?:Bearer|Basic)\s+[\w+\/.=-]+/gi, '[redacted authorization]')
    .replace(/((?:password|passwd|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|authorization|cookie|key)(?:\\{0,8}["'])?\s{0,64}[:=]\s{0,64})(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s,}\]]+)/gi, '$1[redacted]')
    .replace(/-----BEGIN (?:[^\r\n]* )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[^\r\n]* )?PRIVATE KEY-----|$)/g, '[redacted private key]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w_]{12,}|AIza[\w-]{25,}|AKIA[A-Z0-9]{16}|eyJ[\w-]{1,2000}\.eyJ[\w-]{1,20000}\.[\w-]{1,2000})\b/g, '[redacted token]')
    .replace(/[\w.!#$%&'*+/=?^`{|}~-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}\b/g, '[redacted email]');
}
