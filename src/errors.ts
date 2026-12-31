import { HttpException } from '@nestjs/common';

/** Every error leaves as { statusCode, code, message }, and the web app shows the message as it is. */
export function fail(statusCode: number, code: string, message: string): never {
  throw new HttpException({ statusCode, code, message }, statusCode);
}
export const notFound = (what: string) =>
  fail(404, 'not_found', `We could not find this ${what}.`);
export const forbidden = () =>
  fail(403, 'forbidden', 'Your role does not allow this.');
