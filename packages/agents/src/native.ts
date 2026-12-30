import { safeEnv } from "@nirvana/workspace";

export { nativeFiles } from "./transcript.ts";

const SDK_COMMON_ENV = [
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "TEMP",
  "TMP",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
];

const CLAUDE_ENV = [
  ...SDK_COMMON_ENV,
  "CLAUDE_CONFIG_DIR",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
];

export const SDK_ENV = {
  claude: [...CLAUDE_ENV, "CLAUDE_CODE_OAUTH_TOKEN"],
  pi: [...SDK_COMMON_ENV, "PI_CODING_AGENT_DIR"],
};

/** The SDK replaces the CLI's environment when its options provide one. */
export function claudeEnvironment(extra: Record<string, string> = {}): Record<string, string> {
  const env = safeEnv();
  for (const name of CLAUDE_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return Object.assign(env, extra);
}
