import { createHmac, timingSafeEqual } from 'node:crypto';

export const methods = ['card', 'maya', 'gcash'] as const;
export type Method = (typeof methods)[number];

/** PayMongo still uses Maya's old name. */
const typeOf: Record<Method, string> = {
  card: 'card',
  maya: 'paymaya',
  gcash: 'gcash',
};
const methodOf: Record<string, Method> = {
  card: 'card',
  paymaya: 'maya',
  gcash: 'gcash',
};

/** Returns the address of PayMongo's own payment page. */
export async function createCheckout(
  secretKey: string,
  input: {
    name: string;
    amount: number;
    method: Method;
    returnTo: string;
    metadata: Record<string, string>;
  },
) {
  const response = await fetch(
    'https://api.paymongo.com/v1/checkout_sessions',
    {
      method: 'POST',
      headers: {
        authorization: `Basic ${btoa(`${secretKey}:`)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        data: {
          attributes: {
            line_items: [
              {
                name: input.name,
                amount: input.amount,
                currency: 'PHP',
                quantity: 1,
              },
            ],
            payment_method_types: [typeOf[input.method]],
            description: input.name,
            success_url: input.returnTo,
            cancel_url: input.returnTo,
            metadata: input.metadata,
          },
        },
      }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (!response.ok)
    throw new Error(
      `PayMongo answered ${response.status}: ${await response.text()}`,
    );
  const { data } = (await response.json()) as {
    data: { attributes: { checkout_url: string } };
  };
  return data.attributes.checkout_url;
}

/** The header is `t=<time>,te=<test signature>,li=<live signature>`, and only one signature is filled in. */
export function isFromPayMongo(
  header: string | undefined,
  rawBody: Buffer,
  secret: string,
) {
  const parts = Object.fromEntries(
    (header ?? '').split(',').map((part) => {
      const [key, value = ''] = part.trim().split('=');
      return [key, value];
    }),
  );
  if (!parts.t) return false;
  const expected = createHmac('sha256', secret)
    .update(`${parts.t}.`)
    .update(rawBody)
    .digest();
  return [parts.li, parts.te].some((signature) => {
    const given = Buffer.from(signature ?? '', 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

export type PayMongoEvent = {
  data: {
    id: string;
    attributes: {
      type: string;
      data: {
        attributes: {
          metadata?: Record<string, string> | null;
          payments?: {
            id: string;
            attributes: {
              amount: number;
              status: string;
              source?: { type?: string; brand?: string; last4?: string };
            };
          }[];
        };
      };
    };
  };
};

export function describeMethod(source: {
  type?: string;
  brand?: string;
  last4?: string;
}) {
  const method = methodOf[source.type ?? ''] ?? 'card';
  const brand = source.brand
    ? source.brand[0].toUpperCase() + source.brand.slice(1)
    : 'Card';
  return {
    method,
    label:
      method === 'gcash'
        ? 'GCash'
        : method === 'maya'
          ? 'Maya'
          : source.last4
            ? `${brand} ending in ${source.last4}`
            : brand,
  };
}
