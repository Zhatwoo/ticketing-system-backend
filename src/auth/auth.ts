import { betterAuth } from 'better-auth';
import { magicLink, twoFactor } from 'better-auth/plugins';
import type { Env } from '../env';

export const AUTH = Symbol('AUTH');
export type Auth = ReturnType<typeof createAuth>;

export function createAuth(
  env: Env,
  waitUntil: (promise: Promise<unknown>) => void,
) {
  const send = async (to: string, subject: string, text: string) => {
    await env.EMAIL.send({ from: env.EMAIL_FROM, to, subject, text });
  };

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
