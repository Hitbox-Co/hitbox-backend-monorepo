import { z } from 'zod';

/**
 * A boolean read from a query string.
 *
 * Use this, never `z.coerce.boolean()`, for query parameters.
 * `z.coerce.boolean()` is `Boolean(value)`, and every non-empty string is
 * truthy, so `?internalOnly=false` parses as `true` and the flag means the
 * opposite of what the caller sent.
 *
 * Accepts `true`, `false`, `1` and `0`, case-insensitively and trimmed. Anything
 * else (`banana`, an empty value, the parameter repeated) is a validation error
 * (400 through the shared error handler). With `defaultValue`, an omitted
 * parameter takes that value; without it, an omitted parameter is `undefined`.
 *
 * Request bodies carry real JSON booleans: use `z.boolean()` there.
 */
const literal = z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.enum(['true', 'false', '1', '0'], {
        errorMap: () => ({ message: 'Expected true or false' }),
    }))
    .transform((value) => value === 'true' || value === '1');

export function queryBoolean(): z.ZodOptional<typeof literal>;
export function queryBoolean(defaultValue: boolean): z.ZodEffects<z.ZodOptional<typeof literal>, boolean, string | undefined>;
export function queryBoolean(defaultValue?: boolean) {
    if (defaultValue === undefined) return literal.optional();
    return literal.optional().transform((value) => value ?? defaultValue);
}
