import type { AppEnv } from "../env";
import { isLocalUrl } from "../core/http";

const APP_NAME = "BookBridge";

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export async function sendMail(env: AppEnv, mail: Mail): Promise<boolean> {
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

  // Only allow log fallback on localhost / 127.0.0.1 development servers; fail closed in production.
  if (isLocalUrl(env.BETTER_AUTH_URL)) {
    console.info(`[auth-email] to=${mail.to} subject=${mail.subject}\n${mail.text}`);
    return false;
  }
  throw new Error("Transactional email service is not configured.");
}

function linkMail(to: string, subject: string, lead: string, url: string, tail: string): Mail {
  return {
    to,
    subject,
    text: `${lead}\n\n${url}\n\n${tail}`,
    html:
      `<p>${escapeHtml(lead)}</p>` +
      `<p><a href="${escapeHtml(url)}">${escapeHtml(subject)}</a></p>` +
      `<p>${escapeHtml(tail)}</p>`,
  };
}

export function sendResetPasswordMail(env: AppEnv, data: { to: string; url: string }) {
  return sendMail(
    env,
    linkMail(
      data.to,
      "Сбросить пароль",
      "Вы запросили сброс пароля BookBridge:",
      data.url,
      "Если вы не запрашивали сброс, проигнорируйте это письмо — пароль не изменится.",
    ),
  );
}

export function sendDeleteAccountMail(env: AppEnv, data: { to: string; url: string }) {
  return sendMail(
    env,
    linkMail(
      data.to,
      "Подтвердить удаление аккаунта",
      "Подтвердите удаление аккаунта BookBridge:",
      data.url,
      "После подтверждения аккаунт и все его данные будут удалены безвозвратно. Если вы не запрашивали удаление, проигнорируйте это письмо.",
    ),
  );
}

const OTP_SUBJECTS: Record<string, string> = {
  "sign-in": "Код для входа в BookBridge",
  "email-verification": "Подтвердите почту BookBridge",
  "forget-password": "Код для сброса пароля BookBridge",
  "change-email": "Код для смены почты BookBridge",
};

export function sendOtpMail(env: AppEnv, data: { email: string; otp: string; type: string }) {
  const subject = OTP_SUBJECTS[data.type] ?? "Код BookBridge";
  return sendMail(env, {
    to: data.email,
    subject,
    text: `${subject}: ${data.otp}\n\nКод действует 10 минут. Если вы не запрашивали код, проигнорируйте это письмо.`,
    html:
      `<p>${escapeHtml(subject)}:</p>` +
      `<p style="font-size:24px;font-weight:700;letter-spacing:4px">${escapeHtml(data.otp)}</p>` +
      `<p>Код действует 10 минут. Если вы не запрашивали код, проигнорируйте это письмо.</p>`,
  });
}
