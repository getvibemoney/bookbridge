// Platform-agnostic MailAdapter port & Cloudflare Email Service implementation.
// On a VPS, swap with Nodemailer/SMTP or Resend HTTP transport.

import type { AppEnv } from "../env";
import { isLocalUrl } from "../core/http";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface MailAdapter {
  send(mail: MailMessage): Promise<boolean>;
}

const APP_NAME = "BookBridge";

export function createCloudflareMailAdapter(env: AppEnv): MailAdapter {
  return {
    async send(mail: MailMessage): Promise<boolean> {
      const from = env.EMAIL_FROM?.trim();
      if (env.EMAIL && from && !from.endsWith("@example.com")) {
        await env.EMAIL.send({
          from: { email: from, name: APP_NAME },
          to: mail.to,
          subject: mail.subject,
          text: mail.text,
          html: mail.html,
        });
        return true;
      }
      if (isLocalUrl(env.BETTER_AUTH_URL)) {
        console.info(`[auth-email] to=${mail.to} subject=${mail.subject}\n${mail.text}`);
        return false;
      }
      throw new Error("Transactional email service is not configured.");
    },
  };
}
