export function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export function positiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const text = env[name];
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!/^[1-9]\d*$/u.test(text) || value > max) throw new Error(`${name} is not an integer from 1 to ${max}: ${text}`);
  return value;
}

export function httpUrl(env: NodeJS.ProcessEnv, name: string): string {
  const text = required(env, name);
  if (!URL.canParse(text) || !/^https?:$/u.test(new URL(text).protocol)) throw new Error(`${name} is not an HTTP URL: ${text}`);
  return text;
}

/** `host:port`, where an IPv6 host is in brackets. */
export function parseAddress(env: NodeJS.ProcessEnv, name: string, fallback: string): { readonly hostname: string; readonly port: number } {
  const text = env[name] ?? fallback;
  const { host, ip, digits } = /^(?:\[(?<ip>[^\]]+)\]|(?<host>[^:]+)):(?<digits>\d{1,5})$/u.exec(text)?.groups ?? {};
  const hostname = ip ?? host;
  const port = Number(digits);
  if (hostname === undefined || !(port <= 65_535)) throw new Error(`${name} is not host:port: ${text}`);
  return { hostname, port };
}
