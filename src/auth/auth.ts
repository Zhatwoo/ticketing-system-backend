import { betterAuth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { captcha, magicLink, twoFactor } from 'better-auth/plugins';
import type { Env } from '../env';
import { sendEmail } from '../notifications/send-email';

export const AUTH = Symbol('AUTH');
export type Auth = ReturnType<typeof createAuth>;

export function createAuth(
  env: Env,
  waitUntil: (promise: Promise<unknown>) => void,
) {
  const send = (to: string, subject: string, text: string) =>
    sendEmail(env, { to, subject, text });

  return betterAuth({
    appName: 'SISTEAM',
    // The site's address, not this Worker's: emailed links and cookies belong to the page the person uses.
    baseURL: env.WEB_ORIGIN,
    secret: env.BETTER_AUTH_SECRET,
    database: env.DB,
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: ({ user, url }) =>
        send(
          user.email,
          'Reset your password',
          `Open this link to choose a new password:\n\n${url}\n\nIf you did not ask for this, ignore this email.`,
        ),
    },
    user: {
      deleteUser: {
        enabled: true,
        beforeDelete: async ({ id }) => {
          const owned = await env.DB.prepare(
            `select o.name from memberships m join organizations o on o.id = m.organization_id
            where m.user_id = ? and m.role = 'owner'`,
          )
            .bind(id)
            .first<{ name: string }>();
          // Nobody else could manage it any more.
          if (owned)
            throw new APIError('CONFLICT', {
              code: 'OWNS_COMPANY',
              message: `You own ${owned.name}. Give it to someone else or delete it first.`,
            });
        },
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: true,
      sendVerificationEmail: ({ user, url }) =>
        send(
          user.email,
          'Confirm your email',
          `Open this link to confirm your email:\n\n${url}`,
        ),
    },
    plugins: [
      magicLink({
        disableSignUp: true,
        storeToken: 'hashed',
        sendMagicLink: async ({ email, url }, ctx) => {
          const found =
            await ctx?.context.internalAdapter.findUserByEmail(email);
          if (!found) return;
          // Better Auth asks for the second factor only after a password, so a link would skip it.
          if ((found.user as { twoFactorEnabled?: boolean }).twoFactorEnabled)
            return send(
              email,
              'Log in with your password',
              `Your account uses two-factor authentication, so it has no login links. Log in with your password and code:\n\n${env.WEB_ORIGIN}/login`,
            );
          return send(
            email,
            'Your login link',
            `Open this link to log in:\n\n${url}\n\nIt works once, for 5 minutes. If you did not ask for this, ignore this email.`,
          );
        },
      }),
      twoFactor(),
      ...(env.TURNSTILE_SECRET_KEY
        ? [
            captcha({
              provider: 'cloudflare-turnstile',
              secretKey: env.TURNSTILE_SECRET_KEY,
              // Everything a visitor can use to try passwords or to make us send an email.
              endpoints: [
                '/sign-up/email',
                '/sign-in/email',
                '/sign-in/magic-link',
                '/request-password-reset',
                '/send-verification-email',
              ],
            }),
          ]
        : []),
    ],
    verification: { storeIdentifier: 'hashed' },
    // In D1, because each Worker instance has its own memory.
    rateLimit: { enabled: true, storage: 'database' },
    advanced: {
      ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] },
      // Emails go out after the response, so its timing does not show whether an account exists.
      backgroundTasks: { handler: waitUntil },
    },
  });
}
