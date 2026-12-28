export function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export function httpUrl(env: NodeJS.ProcessEnv, name: string): string {
  const text = required(env, name);
  if (!URL.canParse(text) || !/^https?:$/u.test(new URL(text).protocol)) throw new Error(`${name} is not an HTTP URL: ${text}`);
  return text;
}

export function positiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const text = env[name];
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!/^[1-9]\d*$/u.test(text) || value > max) throw new Error(`${name} is not an integer from 1 to ${max}: ${text}`);
  return value;
}
