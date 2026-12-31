import { StandardSchemaValidationPipe } from '@nestjs/common';
import { z } from 'zod';
import { fail } from './errors';

const pathOf = (path: z.core.$ZodIssue['path'] | undefined) =>
  (path ?? []).map(String).join('.');

/** Checks every `@Body({ schema })` and `@Query({ schema })`, and drops fields the schema does not name. */
export const validationPipe = () =>
  new StandardSchemaValidationPipe({
    transform: true,
    exceptionFactory: ([issue]) => {
      const at = pathOf(
        issue.path?.map((p) => (typeof p === 'object' ? p.key : p)),
      );
      return fail(
        400,
        'invalid_input',
        at ? `${at}: ${issue.message}` : issue.message,
      );
    },
  });

/** One line: it can end up in an email subject. */
export const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .transform((s) => s.replace(/\s+/g, ' '));
export const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
export const id = z.string().min(1).max(64);
export const cursorQuery = z.object({ cursor: z.string().max(100).optional() });
export type CursorQuery = z.infer<typeof cursorQuery>;
