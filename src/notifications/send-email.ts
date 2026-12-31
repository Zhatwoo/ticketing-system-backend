import type { Env } from '../env';

export type Email = {
  /** Shown as the sender instead of the bare address. */
  fromName?: string;
  to: string;
  subject: string;
  text: string;
  replyTo?: string;
  headers?: Record<string, string>;
};

const post = async (
  name: string,
  url: string,
  headers: Record<string, string>,
  body: object,
) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok)
    throw new Error(
      `${name} answered ${response.status}: ${await response.text()}`,
    );
};

/** Resend, else Mailjet, else the Worker's own binding (a file in dev). */
export async function sendEmail(
  env: Env,
  { fromName, replyTo, headers, ...email }: Email,
) {
  if (env.RESEND_API_KEY)
    return post(
      'Resend',
      'https://api.resend.com/emails',
      {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        // Resend refuses requests without one, and Workers do not add it.
        'user-agent': 'ticketing-system/1.0',
      },
      {
        ...email,
        // Company names are typed by people: these characters would end the quoted name early.
        from: fromName
          ? `"${fromName.replace(/["\\<>\r\n]/g, '')}" <${env.EMAIL_FROM}>`
          : env.EMAIL_FROM,
        reply_to: replyTo,
        headers,
      },
    );
  if (env.MAILJET_API_KEY)
    return post(
      'Mailjet',
      'https://api.mailjet.com/v3.1/send',
      {
        authorization: `Basic ${btoa(`${env.MAILJET_API_KEY}:${env.MAILJET_SECRET_KEY}`)}`,
      },
      {
        Messages: [
          {
            From: { Email: env.EMAIL_FROM, Name: fromName },
            To: [{ Email: email.to }],
            Subject: email.subject,
            TextPart: email.text,
            ReplyTo: replyTo ? { Email: replyTo } : undefined,
            Headers: headers,
          },
        ],
      },
    );
  await env.EMAIL.send({
    ...email,
    from: fromName ? { email: env.EMAIL_FROM, name: fromName } : env.EMAIL_FROM,
    ...(replyTo && { replyTo }),
    ...(headers && { headers }),
  });
}
