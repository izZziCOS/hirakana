export type Random = () => number;

export const codePoints = (text: string): string[] => Array.from(text);

export const unique = <T>(list: T[]): T[] => [...new Set(list)];

// Keeps the last result for as long as what it was made from stays the same: the arguments, and whatever `version`
// stands for. Results are shared, so they must not be changed.
export function keepLast<Args extends unknown[], T>(
  make: (...args: Args) => T,
  version: () => unknown = () => undefined,
): (...args: Args) => T {
  let last: { args: Args; version: unknown; result: T } | undefined;
  return (...args) => {
    const current = version();
    if (last?.version !== current || !last?.args.every((arg, i) => Object.is(arg, args[i]))) {
      last = { args, version: current, result: make(...args) };
    }
    return last.result;
  };
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// JSON with object keys in order, so two values with the same content give the same text.
export const stableJson = (value: unknown): string =>
  JSON.stringify(value, (_, inner: unknown) =>
    isObject(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  );

export const nonNegative = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

export function shuffle<T>(list: T[], random: Random = Math.random): T[] {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const current = list[i] as T;
    list[i] = list[j] as T;
    list[j] = current;
  }
  return list;
}

export const randomFrom = <T>(list: T[], random: Random = Math.random): T | undefined =>
  list[Math.floor(random() * list.length)];

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export const escapeHtml = (text: string | number): string =>
  String(text).replace(/[&<>"']/g, c => HTML_ESCAPES[c] ?? c);
