import { AnthropicMessagesProvider } from "@future-agi/omega-core";

const KEY_NAME = "NA_ANTHROPIC_KEY";

// Fail fast at boot when the key is missing or empty.
export function assertAnthropicKey(): void {
  if (!process.env[KEY_NAME]) throw new Error(`${KEY_NAME} is not set; add it to .env (see .env.example)`);
}

// The token resolver reads the env at call time, never at construction.
const token = (): string => process.env[KEY_NAME] ?? "";

export function rawProviders(): { haiku: AnthropicMessagesProvider; opus: AnthropicMessagesProvider } {
  assertAnthropicKey();
  const haiku = new AnthropicMessagesProvider({
    id: "na-haiku",
    model: "claude-haiku-5-5",
    authMode: "apiKey",
    token,
    maxTokens: 8_000,
    thinkingEffort: "low",
  });
  const opus = new AnthropicMessagesProvider({
    id: "na-opus",
    model: "claude-opus-5-5",
    authMode: "apiKey",
    token,
    maxTokens: 16_000,
    thinkingEffort: "medium",
  });
  return { haiku, opus };
}
