import type { AppEnv } from "../env";
import { BOOKBRIDGE_CONFIG } from "../generated/config";

const THEME = BOOKBRIDGE_CONFIG.ui.theme;
const PRIMARY = THEME.colors.primary;

const CABINET_HTML = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Кабинет — ${BOOKBRIDGE_CONFIG.app.name}</title>
<link rel="icon" href="/icon.svg">
<link rel="stylesheet" href="/theme.css">
<link rel="stylesheet" href="/components.css">
<style>
:root { color-scheme: light; }
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;overflow-x:clip}
body{margin:0;background:var(--color-background);color:var(--color-ink);font-family:var(--font-family);font-size:var(--font-size-base);line-height:1.5;padding:0 16px calc(24px + env(safe-area-inset-bottom));overflow-x:clip}
:where(a,button,input,select,[tabindex]):focus-visible{outline:2px solid var(--color-primary);outline-offset:2px}
header{position:sticky;top:0;z-index:20;max-width:760px;margin:0 auto;padding:max(12px,env(safe-area-inset-top)) 0 10px;display:flex;align-items:center;gap:10px;backdrop-filter:saturate(180%) blur(18px);-webkit-backdrop-filter:saturate(180%) blur(18px);background:color-mix(in srgb,var(--color-background) 85%,transparent)}
.brand-link{display:flex;align-items:center;gap:10px;text-decoration:none;color:var(--color-ink);margin-inline-end:auto;min-height:44px}
.brand-link img{width:34px;height:34px}
.brand{font-weight:700;font-size:18px;letter-spacing:-.02em}
main{max-width:760px;margin:0 auto;padding:12px 0 36px}
.auth-stage{max-width:420px;margin:clamp(12px,4vh,42px) auto 0}
.account-stage{max-width:680px;margin:0 auto}
h1{font-size:26px;letter-spacing:-.03em;margin:0 0 6px;line-height:1.18}
h2{font-size:17px;letter-spacing:-.015em;margin:0 0 4px}
.sub{color:var(--color-muted);margin:0 0 18px;font-size:15px}
.card{background:var(--color-surface);border:1px solid var(--color-border);border-radius:var(--radius-lg);padding:24px;margin:0 0 16px;box-shadow:var(--shadow-paper)}
.auth-card{box-shadow:var(--shadow-sheet)}
.card .hint{margin:8px 0 0}
form{display:grid;gap:14px}
label{display:grid;gap:6px;font-size:14px;font-weight:600}
.label-row{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:14px;font-weight:600}
input{min-height:46px;border:1px solid var(--color-border);border-radius:var(--radius-md);background:var(--color-background);color:var(--color-ink);font:inherit;padding:0 13px;width:100%;transition:border-color .15s ease,background-color .15s ease}
input:focus{border-color:var(--color-primary);background:var(--color-surface)}
.otp-input{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:22px;letter-spacing:.32em;text-align:center}
button,.quiet,a.primary{min-height:44px}
.divider{display:flex;align-items:center;gap:12px;color:var(--color-muted);font-size:13px;margin:14px 0}
.divider::before,.divider::after{content:"";height:1px;background:var(--color-border);flex:1}
.google{width:100%;display:flex;align-items:center;justify-content:center;gap:10px}
.google svg{width:18px;height:18px;flex:none}
.link-inline,.link-back{border:0;background:none;padding:0;min-height:var(--control-height);display:inline-flex;align-items:center;font:inherit;font-size:14px;font-weight:600;color:var(--color-primary-text);cursor:pointer}
.label-row .link-inline{font-size:var(--font-size-small);font-weight:500}
.link-back{color:var(--color-muted);margin-bottom:8px;gap:6px}
.link-back:hover,.link-inline:hover{color:var(--color-ink)}
.auth-switch{text-align:center;color:var(--color-muted);font-size:14px;margin:4px 0 0}
.notice{max-width:420px;margin:0 auto 14px;border-radius:var(--radius-md);padding:12px 16px;font-size:14px}
body.is-signed-in .notice{max-width:680px}
.notice.error{background:var(--color-danger-soft);border:1px solid var(--color-danger-border);color:var(--color-danger)}
.notice.ok{background:var(--color-surface);border:1px solid var(--color-success);color:var(--color-success)}
.row{display:flex;align-items:center;gap:12px;padding:12px 0;border-top:1px solid var(--color-border)}
.row:first-of-type{border-top:0}
.row .grow{flex:1;min-width:0}
.row .value{color:var(--color-muted);font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.badge{display:inline-block;font-size:12px;font-weight:700;border-radius:999px;padding:2px 10px;border:1px solid var(--color-success);color:var(--color-success)}
.badge.warn{border-color:var(--color-danger);color:var(--color-danger)}
.avatar{width:52px;height:52px;border-radius:50%;object-fit:cover;background:var(--color-background);flex:none}
.initials{width:52px;height:52px;border-radius:50%;background:${PRIMARY};color:var(--color-on-primary);display:grid;place-items:center;font-weight:700;font-size:20px;flex:none}
.inline-form{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.inline-form input{flex:1 1 200px}
.token-box{padding:12px;border-radius:var(--radius-md);background:var(--color-background);border:1px solid var(--color-border);font-family:ui-monospace,monospace;font-size:13px;word-break:break-all}
.turnstile-invisible{position:fixed;width:0;height:0;overflow:hidden;opacity:0;pointer-events:none}
.hidden,[hidden]{display:none!important}
footer{max-width:760px;margin:0 auto;color:var(--color-muted);font-size:13px;padding-bottom:8px;text-align:center}
@media (max-width:520px){.card{padding:20px 16px}}
</style>
</head>
<body>
<header>
  <a class="brand-link" href="/">
    <img src="/icon.svg" alt="" width="34" height="34">
    <span class="brand">${BOOKBRIDGE_CONFIG.app.name}</span>
  </a>
  <a class="quiet" href="/">← Библиотека</a>
</header>
<main>
  <p id="notice" class="notice hidden" role="alert"></p>

  <div id="tokenReset" class="auth-stage card auth-card hidden">
    <h1>Новый пароль</h1>
    <p class="sub">Вы перешли по ссылке из письма. Придумайте новый пароль от 12 символов.</p>
    <form id="tokenResetForm">
      <label>Новый пароль<input type="password" id="tokenNewPassword" required minlength="12" autocomplete="new-password"></label>
      <button class="primary" type="submit">Сохранить пароль</button>
    </form>
  </div>

  <section id="signedOut" class="auth-stage">
    <div id="turnstileHost" class="turnstile-invisible" aria-hidden="true"></div>

    <div id="viewLogin">
      <div class="card auth-card">
        <h1>Вход в ${BOOKBRIDGE_CONFIG.app.name}</h1>
        <p class="sub">Книги, заметки и тренажёр на всех ваших устройствах</p>

        <button type="button" id="googleSignIn" class="secondary google hidden">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M23.5 12.3c0-.9-.1-1.5-.3-2.2H12v4.3h6.5c-.1 1.1-.8 2.7-2.4 3.8l3.7 2.9c2.3-2.1 3.7-5.1 3.7-8.8z"/><path fill="#34A853" d="M12 24c3.2 0 5.9-1.1 7.9-2.9l-3.7-2.9c-1 .7-2.4 1.2-4.2 1.2-3.2 0-5.9-2.1-6.8-5l-3.9 3C3.3 21.3 7.3 24 12 24z"/><path fill="#FBBC05" d="M5.2 14.4c-.2-.7-.4-1.5-.4-2.4s.1-1.7.4-2.4l-3.9-3C.5 8.2 0 10 0 12s.5 3.8 1.3 5.4z"/><path fill="#EA4335" d="M12 4.7c1.8 0 3 .8 3.7 1.4l3.3-3.2C17.9 1.1 15.2 0 12 0 7.3 0 3.3 2.7 1.3 6.6l3.9-3c.9-2.8 3.6-4.9 6.8-4.9z"/></svg>
          Продолжить с Google
        </button>
        <div class="divider hidden" id="googleDivider">или</div>

        <form id="loginForm">
          <label>Почта<input type="email" id="loginEmail" required autocomplete="email" placeholder="you@example.com"></label>
          <div>
            <div class="label-row">
              <label for="loginPassword" style="margin:0">Пароль</label>
              <button class="link-inline" type="button" id="forgotToggle">Забыли пароль?</button>
            </div>
            <input type="password" id="loginPassword" required autocomplete="current-password" style="margin-top:6px">
          </div>
          <button class="primary" type="submit">Продолжить</button>
          <button class="secondary" type="button" id="otpQuickBtn">Войти по коду из письма</button>
        </form>
      </div>
      <p class="auth-switch">Нет аккаунта? <button class="link-inline" type="button" id="switchToSignup">Создать аккаунт</button></p>
    </div>

    <div id="viewSignup" class="hidden">
      <div class="card auth-card">
        <h1>Создать аккаунт</h1>
        <p class="sub">Личное облако для книг, заметок и словарного тренажёра</p>
        <form id="signupForm">
          <label>Имя<input type="text" id="signupName" required autocomplete="name" placeholder="Как к вам обращаться"></label>
          <label>Почта<input type="email" id="signupEmail" required autocomplete="email" placeholder="you@example.com"></label>
          <label>Пароль<input type="password" id="signupPassword" required minlength="12" autocomplete="new-password" placeholder="Минимум 12 символов"></label>
          <button class="primary" type="submit">Создать аккаунт</button>
          <p class="hint">После создания аккаунта на почту придёт 6-значный код подтверждения.</p>
        </form>
      </div>
      <p class="auth-switch">Уже есть аккаунт? <button class="link-inline" type="button" id="switchToLogin">Войти</button></p>
    </div>

    <div id="viewOtp" class="hidden">
      <div class="card auth-card">
        <button class="link-back" type="button" id="otpBackBtn">← Назад ко входу</button>
        <h1>Вход по коду</h1>
        <p class="sub" id="otpHintEmail">Отправим 6-значный код на почту. Если аккаунта ещё нет — создадим его автоматически.</p>
        <form id="otpForm">
          <label>Почта<input type="email" id="otpEmail" required autocomplete="email" placeholder="you@example.com"></label>
          <button class="secondary" type="button" id="otpSend">Отправить код</button>
          <label id="otpCodeWrap" class="hidden">Код из письма<input id="otpCode" class="otp-input" inputmode="numeric" autocomplete="one-time-code" maxlength="12" placeholder="000000"></label>
          <label id="otpNameWrap" class="hidden">Имя (если аккаунт новый)<input type="text" id="otpName" autocomplete="name"></label>
          <button class="primary hidden" type="submit" id="otpSubmit">Подтвердить и войти</button>
        </form>
      </div>
    </div>

    <div id="viewReset" class="hidden">
      <div class="card auth-card">
        <button class="link-back" type="button" id="resetBackBtn">← Назад ко входу</button>
        <h1>Сброс пароля</h1>
        <p class="sub">Введите почту — мы отправим одноразовый код для смены пароля.</p>
        <form id="resetForm">
          <label>Почта<input type="email" id="resetEmail" required autocomplete="email" placeholder="you@example.com"></label>
          <button class="secondary" type="button" id="resetSend">Отправить код сброса</button>
          <label id="resetCodeWrap" class="hidden">Код из письма<input id="resetCode" class="otp-input" inputmode="numeric" autocomplete="one-time-code" maxlength="12" placeholder="000000"></label>
          <label id="resetPassWrap" class="hidden">Новый пароль (от 12 символов)<input type="password" id="resetPassword" minlength="12" autocomplete="new-password"></label>
          <button class="primary hidden" type="submit" id="resetSubmit">Сохранить новый пароль</button>
        </form>
      </div>
    </div>
  </section>

  <section id="signedIn" class="account-stage hidden">
    <h1>Кабинет</h1>
    <p class="sub" id="greeting"></p>

    <div class="card">
      <div class="inline-form">
        <a class="primary" href="/" style="text-decoration:none;padding:0 18px">Открыть библиотеку и читалку</a>
      </div>
    </div>

    <div class="card">
      <h2>Профиль</h2>
      <div class="row">
        <span id="avatarBox"></span>
        <span class="grow">
          <span id="profileName"></span><br>
          <span class="value" id="profileEmail"></span>
          <span class="badge hidden" id="verifiedBadge">Почта подтверждена</span>
          <span class="badge warn hidden" id="unverifiedBadge">Почта не подтверждена</span>
        </span>
      </div>
      <p class="hint" id="memberSince"></p>
      <form id="verifyForm" class="hidden" style="margin-top:12px">
        <p class="hint">Подтвердите почту кодом из письма — это защитит аккаунт и позволит сбрасывать пароль.</p>
        <div class="inline-form">
          <input id="verifyCode" inputmode="numeric" autocomplete="one-time-code" maxlength="12" required aria-label="Код подтверждения">
          <button class="secondary" type="submit">Подтвердить</button>
          <button class="quiet" type="button" id="verifyResend">Отправить код снова</button>
        </div>
      </form>
      <form id="nameForm" style="margin-top:16px">
        <label>Имя<input type="text" id="editName" autocomplete="name"></label>
        <button class="secondary" type="submit">Сохранить имя</button>
      </form>
    </div>

    <div class="card">
      <h2>Смена почты</h2>
      <p class="hint">Код придёт на новый адрес; почта сменится после его ввода.</p>
      <form id="changeEmailForm" style="margin-top:12px">
        <label>Новая почта<input type="email" id="newEmail" required autocomplete="email"></label>
        <button class="secondary" type="button" id="changeEmailSend">Отправить код на новую почту</button>
        <label id="changeEmailCodeWrap" class="hidden">Код из письма<input id="changeEmailCode" inputmode="numeric" autocomplete="one-time-code" maxlength="12"></label>
        <button class="primary hidden" type="submit" id="changeEmailSubmit">Сменить почту</button>
      </form>
    </div>

    <div class="card">
      <h2>Подключённые аккаунты</h2>
      <div id="accountsList"></div>
      <button class="secondary google hidden" type="button" id="linkGoogle" style="margin-top:12px">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M23.5 12.3c0-.9-.1-1.5-.3-2.2H12v4.3h6.5c-.1 1.1-.8 2.7-2.4 3.8l3.7 2.9c2.3-2.1 3.7-5.1 3.7-8.8z"/><path fill="#34A853" d="M12 24c3.2 0 5.9-1.1 7.9-2.9l-3.7-2.9c-1 .7-2.4 1.2-4.2 1.2-3.2 0-5.9-2.1-6.8-5l-3.9 3C3.3 21.3 7.3 24 12 24z"/><path fill="#FBBC05" d="M5.2 14.4c-.2-.7-.4-1.5-.4-2.4s.1-1.7.4-2.4l-3.9-3C.5 8.2 0 10 0 12s.5 3.8 1.3 5.4z"/><path fill="#EA4335" d="M12 4.7c1.8 0 3 .8 3.7 1.4l3.3-3.2C17.9 1.1 15.2 0 12 0 7.3 0 3.3 2.7 1.3 6.6l3.9-3c.9-2.8 3.6-4.9 6.8-4.9z"/></svg>
        Подключить Google
      </button>
      <p class="hint hidden" id="noPasswordHint">Пароль не задан: вы входите через Google или по коду из письма.</p>
    </div>

    <div class="card" id="passwordCard">
      <h2>Пароль</h2>
      <form id="passwordForm" style="margin-top:12px">
        <label>Текущий пароль<input type="password" id="currentPassword" autocomplete="current-password"></label>
        <label>Новый пароль (от 12 символов)<input type="password" id="newPassword" required minlength="12" autocomplete="new-password"></label>
        <label>Новый пароль ещё раз<input type="password" id="repeatPassword" required minlength="12" autocomplete="new-password"></label>
        <button class="primary" type="submit">Сменить пароль</button>
        <p class="hint">Другие сессии будут завершены.</p>
      </form>
    </div>

    <div class="card">
      <h2>Токены для синхронизации</h2>
      <p class="hint">Персональный токен позволяет синхронизировать настольный BookBridge или CLI с вашим облаком.</p>
      <form id="tokenForm" style="margin-top:12px">
        <div class="inline-form">
          <input id="tokenName" placeholder="Например: MacBook Pro" maxlength="80" required>
          <button class="secondary" type="submit">Создать токен</button>
        </div>
      </form>
      <div id="tokenCreatedBox" class="token-box hidden" style="margin-top:12px"></div>
      <div id="tokensList" style="margin-top:8px"><p class="hint">Загрузка…</p></div>
    </div>

    <div class="card">
      <h2>Сессии и устройства</h2>
      <div id="sessionsList"><p class="hint">Загрузка…</p></div>
      <button class="secondary" type="button" id="revokeOthers" style="margin-top:12px">Завершить все другие сессии</button>
    </div>

    <div class="card hidden" id="adminCard">
      <h2>Панель администратора</h2>
      <p class="hint" id="adminSummary"></p>
      <div class="inline-form" style="margin-top:12px">
        <input id="adminSearch" type="search" placeholder="Поиск пользователя по почте или имени…">
        <button class="secondary" type="button" id="adminRefresh">Обновить</button>
      </div>
      <div id="adminUsersList" style="margin-top:12px"><p class="hint">Загрузка…</p></div>
    </div>

    <div class="card">
      <h2>Выход и удаление</h2>
      <div class="inline-form" style="margin-top:12px">
        <button class="secondary" type="button" id="signOut">Выйти из аккаунта</button>
      </div>
      <form id="deleteForm" style="margin-top:16px">
        <p class="hint">Удаление необратимо: аккаунт, книги в облачном хранилище и данные синхронизации будут удалены. На почту придёт письмо подтверждения.</p>
        <label id="deletePassWrap">Пароль<input type="password" id="deletePassword" autocomplete="current-password"></label>
        <button class="danger secondary" type="submit">Запросить удаление аккаунта</button>
      </form>
    </div>
  </section>
</main>
<footer>BookBridge · защита Cloudflare Turnstile</footer>
<script type="module" src="/cloud/cabinet.mjs" defer></script>
</body>
</html>
`;

export const CABINET_CSP =
  "default-src 'self'; script-src 'self' https://challenges.cloudflare.com https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; frame-src https://challenges.cloudflare.com; connect-src 'self' https://cloudflareinsights.com; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

export function cabinetPage(signedIn = false): string {
  if (!signedIn) return CABINET_HTML;
  return CABINET_HTML
    .replace("<body>", '<body class="is-signed-in">')
    .replace('<section id="signedOut" class="auth-stage">', '<section id="signedOut" class="auth-stage hidden">')
    .replace('<section id="signedIn" class="account-stage hidden">', '<section id="signedIn" class="account-stage">');
}

export interface CabinetConfig {
  google: boolean;
  signupOpen: boolean;
  emailPassword: boolean;
  emailOtp: boolean;
  turnstileSitekey: string;
}

export function cabinetConfig(env: AppEnv): CabinetConfig {
  return {
    google: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    signupOpen: env.ALLOW_SIGNUP === "true",
    emailPassword: true,
    emailOtp: true,
    turnstileSitekey: env.TURNSTILE_SITEKEY?.trim() ?? "",
  };
}
