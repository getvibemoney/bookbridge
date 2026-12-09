import type { AppEnv } from "../env";
import { createCloudflareMailAdapter, type MailMessage } from "../adapters/mail";

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export async function sendMail(env: AppEnv, mail: MailMessage): Promise<boolean> {
  return createCloudflareMailAdapter(env).send(mail);
}

function linkMail(to: string, subject: string, lead: string, url: string, tail: string): MailMessage {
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
