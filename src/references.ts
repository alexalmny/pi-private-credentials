const PREFIX = '{{credential:';
export const CREDENTIAL_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REFERENCE = /^\{\{credential:(temporary:)?([a-z0-9][a-z0-9._-]{0,63})\}\}$/;

export function referenceFor(name: string, temporary: boolean) {
  if (!CREDENTIAL_NAME.test(name) || /\s/.test(name)) throw new Error('Invalid credential name.');
  return `${PREFIX}${temporary ? 'temporary:' : ''}${name}}}`;
}

export function scanReferences(input: Record<string, unknown>) {
  const slots: { container: Record<string, unknown>; key: string; token: string }[] = [];
  const requests = new Map<string, { name: string; temporary: boolean }>();
  const walk = (container: object) => {
    for (const [key, value] of Object.entries(container)) {
      if (key.includes(PREFIX)) throw new Error('Credential references cannot be used as argument keys.');
      if (typeof value === 'string' && value.includes(PREFIX)) {
        const match = REFERENCE.exec(value);
        if (!match || match[0] !== value) throw new Error('Use a valid credential reference as the entire string argument, not inside a command or other text.');
        requests.set(value, { name: match[2], temporary: Boolean(match[1]) });
        slots.push({ container: container as Record<string, unknown>, key, token: value });
      } else if (value && typeof value === 'object') walk(value);
    }
  };
  walk(input);
  if (requests.size > 12) throw new Error('Use at most 12 distinct credential references per tool call.');
  return { requests, apply(values: Map<string, string>) {
    if (slots.some(({ container, key, token }) => container[key] !== token || !values.get(token)))
      throw new Error('Credential inputs changed before release.');
    // Deliberately do not recurse into substituted values, even if a value looks like a reference.
    for (const { container, key, token } of slots) container[key] = values.get(token)!;
  } };
}

