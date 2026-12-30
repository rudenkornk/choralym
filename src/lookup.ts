export function lookup<T>(entries: Record<string, T>, key: string): T {
  const entry = entries[key];
  if (entry === undefined || !Object.hasOwn(entries, key))
    throw Error(`Missing workflow entry: ${key}`);
  return entry;
}
export function defined<T>(value: T | undefined, description: string): T {
  if (value === undefined) throw Error(`Missing ${description}`);
  return value;
}
