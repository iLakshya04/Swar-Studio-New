import { GoogleGenAI } from '@google/genai';

const PLACEHOLDER_KEYS = new Set([
  'MY_GEMINI_API_KEY',
  'YOUR_GEMINI_API_KEY',
  'GEMINI_API_KEY',
  'CHANGE_ME',
  'REPLACE_ME',
]);

const clientCache = new Map<string, GoogleGenAI>();
let roundRobinCursor = 0;

function isValidKeyCandidate(raw: string | undefined): raw is string {
  if (!raw) return false;
  const trimmed = raw.trim().replace(/^["']|["']$/g, '').trim();
  if (!trimmed || trimmed.length < 8) return false;
  if (PLACEHOLDER_KEYS.has(trimmed.toUpperCase())) return false;
  return true;
}

/**
 * Collects all configured Gemini API keys from:
 * - GEMINI_API_KEY
 * - GEMINI_API_KEYS (comma, semicolon, or newline/whitespace separated)
 * - GEMINI_API_KEY_1 ... GEMINI_API_KEY_20
 * - API_KEY (optional fallback if distinct)
 */
export function parseGeminiApiKeys(
  env: Record<string, string | undefined> = process.env
): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();

  const pushKey = (candidate: string | undefined) => {
    if (!isValidKeyCandidate(candidate)) return;
    const clean = candidate.trim().replace(/^["']|["']$/g, '').trim();
    if (!seen.has(clean)) {
      seen.add(clean);
      keys.push(clean);
    }
  };

  pushKey(env.GEMINI_API_KEY);

  if (env.GEMINI_API_KEYS) {
    for (const part of env.GEMINI_API_KEYS.split(/[,;\s]+/)) {
      pushKey(part);
    }
  }

  for (let i = 1; i <= 20; i += 1) {
    pushKey(env[`GEMINI_API_KEY_${i}`]);
  }

  pushKey(env.API_KEY);

  return keys;
}

export function getGeminiApiKeys(): string[] {
  return parseGeminiApiKeys(process.env);
}

export function getGeminiClientForKey(apiKey: string): GoogleGenAI {
  const existing = clientCache.get(apiKey);
  if (existing) return existing;

  const client = new GoogleGenAI({
    apiKey,
    httpOptions: {
      apiVersion: 'v1beta',
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  clientCache.set(apiKey, client);
  return client;
}

export interface GeminiPoolEntry {
  keyIndex: number;
  client: GoogleGenAI;
  cooldownPrefix: string;
}

/**
 * Returns all configured Gemini clients rotated by a round-robin cursor
 * so burst calls distribute RPM load across all keys before hitting rate limits.
 */
export function getOrderedGeminiPool(advanceCursor = true): GeminiPoolEntry[] {
  const keys = getGeminiApiKeys();
  if (keys.length === 0) return [];

  const startOffset = roundRobinCursor % keys.length;
  if (advanceCursor && keys.length > 1) {
    roundRobinCursor = (roundRobinCursor + 1) % keys.length;
  }

  const ordered: GeminiPoolEntry[] = [];
  for (let offset = 0; offset < keys.length; offset += 1) {
    const keyIndex = (startOffset + offset) % keys.length;
    ordered.push({
      keyIndex,
      client: getGeminiClientForKey(keys[keyIndex]),
      cooldownPrefix: `key#${keyIndex}`,
    });
  }
  return ordered;
}

export function isInvalidApiKeyError(err: unknown): boolean {
  const obj = err as { status?: number; code?: number; message?: string };
  const msg = String(obj?.message || '').toUpperCase();
  const status = obj?.status ?? obj?.code;
  return (
    status === 403 ||
    msg.includes('API_KEY_INVALID') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('API KEY NOT VALID')
  );
}
