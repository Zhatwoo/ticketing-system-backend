import type { Env } from '../env';
import { sendEmail } from './send-email';

const email = { to: 'ana@example.com', subject: 'Hi', text: 'Hello' };
const binding = { send: async () => sent.push('binding') };
const sent: string[] = [];
const env = (key?: string) =>
  ({
    EMAIL: binding,
    EMAIL_FROM: 'no-reply@example.com',
    RESEND_API_KEY: key,
  }) as unknown as Env;

describe('sendEmail', () => {
  const real = globalThis.fetch;
  let requests: { url: string; init: RequestInit }[] = [];
  let answer = () => Response.json({ id: '1' });

  beforeEach(() => {
    sent.length = 0;
    requests = [];
    answer = () => Response.json({ id: '1' });
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return answer();
    }) as typeof fetch;
  });
  afterAll(() => {
    globalThis.fetch = real;
  });

  it('uses Resend when there is a key', async () => {
    await sendEmail(env('re_test'), {
      ...email,
      fromName: 'Acme, "Inc" <x@evil.test>',
      replyTo: 'reply+1@example.com',
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
    expect(sent).toEqual([]);
    expect(requests[0].url).toBe('https://api.resend.com/emails');
    expect(JSON.parse(requests[0].init.body as string)).toEqual({
      ...email,
      from: '"Acme, Inc x@evil.test" <no-reply@example.com>',
      reply_to: 'reply+1@example.com',
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
  });

  it('uses the binding when there is no key', async () => {
    await sendEmail(env(), email);
    expect(sent).toEqual(['binding']);
    expect(requests).toEqual([]);
  });

  it('uses Mailjet when only its keys are set', async () => {
    await sendEmail(
      { ...env(), MAILJET_API_KEY: 'key', MAILJET_SECRET_KEY: 'secret' },
      { ...email, fromName: 'Acme', replyTo: 'reply+1@example.com' },
    );
    expect(sent).toEqual([]);
    expect(requests[0].url).toBe('https://api.mailjet.com/v3.1/send');
    expect(requests[0].init.headers).toMatchObject({
      authorization: `Basic ${btoa('key:secret')}`,
    });
    expect(JSON.parse(requests[0].init.body as string)).toEqual({
      Messages: [
        {
          From: { Email: 'no-reply@example.com', Name: 'Acme' },
          To: [{ Email: email.to }],
          Subject: email.subject,
          TextPart: email.text,
          ReplyTo: { Email: 'reply+1@example.com' },
        },
      ],
    });
  });

  it('fails when Resend refuses the email', async () => {
    answer = () => new Response('not verified', { status: 403 });
    await expect(sendEmail(env('re_test'), email)).rejects.toThrow(
      'Resend answered 403: not verified',
    );
  });
});
