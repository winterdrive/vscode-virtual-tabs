import { z } from 'zod';

/**
 * Shared parameter-normalisation helpers for MCP tool handlers.
 *
 * Some MCP clients (notably Kiro IDE) send every value as a string regardless
 * of the declared JSON Schema type. The helpers below ensure robust handling
 * of such type-coercion edge cases.
 */

/**
 * Normalise the `files` argument, which MCP clients may send as either a
 * JSON-encoded string or a proper string array.
 *
 * A JSON-decoded array may contain non-string entries (numbers, null, objects)
 * that would crash downstream path handling, so only string entries are kept.
 * A JSON-encoded single string (e.g. `"\"src/a.ts\""`) is unwrapped.
 *
 * @param value - Raw value from the tool argument payload
 * @returns A normalised string array (may be empty)
 */
export function normalizeFilesParam(value: string[] | string | undefined): string[] {
  if (value === undefined) return [];
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return parsed.filter((entry): entry is string => typeof entry === 'string');
      }
      return typeof parsed === 'string' ? [parsed] : [value];
    } catch {
      return [value];
    }
  }
  return value;
}

/**
 * Pre-process raw MCP tool arguments before Zod validation.
 *
 * Walks the Zod schema to discover which fields expect `number` or `array`,
 * then coerces string values accordingly. This prevents Zod validation errors
 * caused by MCP clients that serialise all arguments as strings.
 */
export function coerceArgs(args: Record<string, unknown>, schema: Record<string, unknown>): Record<string, unknown> {
  if (!args || typeof args !== 'object') return args;
  const result = { ...args };

  for (const [key, zodType] of Object.entries(schema)) {
    if (result[key] === undefined) continue;
    const type = unwrap(zodType);

    // Coerce string → number
    if (type instanceof z.ZodNumber && typeof result[key] === 'string' && result[key].trim() !== '') {
      const num = Number(result[key]);
      if (!Number.isNaN(num)) {
        result[key] = num;
      }
    }

    // Coerce string → array (JSON-encoded)
    if (type instanceof z.ZodArray && typeof result[key] === 'string') {
      try {
        const parsed = JSON.parse(result[key] as string);
        if (Array.isArray(parsed)) {
          result[key] = parsed;
        }
      } catch {
        // leave as-is; Zod will report the validation error
      }
    }
  }
  return result;
}

/** The type inside Optional and Default wrappers. */
function unwrap(type: unknown): unknown {
  return type instanceof z.ZodOptional || type instanceof z.ZodDefault ? unwrap(type.unwrap()) : type;
}
