import { allProviders, splitModel, type ProviderConfig } from "./providers.js";

/** USD per million tokens. Cache writes use the 5-minute rate (1.25x input). */
interface Price {
  input: number;
  output: number;
  cacheRead: number;
}

export const PRICING: Record<string, Price> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 1.0 },
  "claude-fable-5": { input: 10, output: 50, cacheRead: 1.0 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
};

export const MODELS = Object.keys(PRICING);

export interface UsageLike {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** Cost in USD for one response, or null when the model is not in the table. */
export function costOf(model: string, u: UsageLike, providers?: Record<string, Partial<ProviderConfig>>): number | null {
  let p: Price | undefined = PRICING[model];
  if (!p) {
    let hit: ReturnType<typeof splitModel> = null;
    try {
      hit = splitModel(model, allProviders(providers));
    } catch {
      // unknown provider: cost unknown
    }
    const pp = hit?.provider.price;
    if (pp) p = { input: pp.input, output: pp.output, cacheRead: pp.cache_read ?? pp.input };
  }
  if (!p) return null;
  const read = u.cache_read_input_tokens ?? 0;
  const write = u.cache_creation_input_tokens ?? 0;
  return (
    (u.input_tokens * p.input +
      write * p.input * 1.25 +
      read * p.cacheRead +
      u.output_tokens * p.output) /
    1_000_000
  );
}
