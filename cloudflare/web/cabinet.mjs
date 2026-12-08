const $ = (id) => document.getElementById(id);
let user = null;
let googleEnabled = false;
let turnstileSitekey = "";
let turnstileReady = null;
const turnstileWidgets = new Map();
let accountsCache = [];

function notice(message, ok = false) {
  const box = $("notice");
  box.textContent = message || "";
  box.className = message ? `notice ${ok ? "ok" : "error"}` : "notice hidden";
}

function busy(form, state) {
  for (const b of form.querySelectorAll("button")) b.disabled = state;
}

async function api(path, body, method, extraHeaders = {}) {
  const options = {
    method: method || (body ? "POST" : "GET"),
    credentials: "same-origin",
    headers: { ...extraHeaders },
  };
  if (body !== undefined) {
    options.headers["content-type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    let message = (data && (data.message || data.error)) || "";
    if (data?.code === "INVALID_PASSWORD") message = "Неверный пароль.";
    else if (data?.code === "SESSION_EXPIRED") message = "Сессия устарела: войдите снова.";
    else if (data?.code === "TOO_MANY_ATTEMPTS") message = "Слишком много попыток. Запросите новый код.";
    else if (data?.code === "OTP_EXPIRED") message = "Код истёк. Запросите новый.";
    else if (data?.code === "INVALID_OTP") message = "Неверный код.";
    else if (data?.code === "FAILED_TO_UNLINK_LAST_ACCOUNT") message = "Нельзя отключить единственный способ входа.";
    else if (data?.code === "PASSWORD_TOO_SHORT") message = "Пароль должен быть не короче 12 символов.";
    else if (!message) message = `Не удалось выполнить запрос (${response.status}).`;
    const err = new Error(message);
    err.code = data?.code;
    throw err;
  }
  return data;
}

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function dateText(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" });
}

function loadTurnstileScript() {
  if (!turnstileSitekey) return Promise.resolve(false);
  if (window.turnstile) return Promise.resolve(true);
  if (turnstileReady) return turnstileReady;
  turnstileReady = new Promise((resolve) => {
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true;
    s.defer = true;
    s.onload = () => resolve(Boolean(window.turnstile));
    s.onerror = () => resolve(false);
    document.head.append(s);
  });
  return turnstileReady;
}

function clearOtherTurnstiles(activeContainerId) {
  for (const [cid, wid] of [...turnstileWidgets.entries()]) {
    if (cid === activeContainerId) continue;
    try {
      window.turnstile?.remove(wid);
    } catch {
      // Ignore cleanup errors.
    }
    turnstileWidgets.delete(cid);
    const node = $(cid);
    if (node) node.replaceChildren();
  }
}

async function ensureTurnstileWidget(containerId, action) {
  if (!turnstileSitekey) return;
  clearOtherTurnstiles(containerId);
  const host = $(containerId);
  if (!host || turnstileWidgets.has(containerId)) return;
  const ok = await loadTurnstileScript();
  if (!ok || !window.turnstile) return;
  if (host.closest(".hidden")) return;
  const wid = window.turnstile.render(host, {
    sitekey: turnstileSitekey,
    action,
    theme: "light",
  });
  turnstileWidgets.set(containerId, wid);
}

function turnstileTokenFor(containerId) {
  if (!turnstileSitekey || !window.turnstile) return "";
  const wid = turnstileWidgets.get(containerId);
  return wid !== undefined ? window.turnstile.getResponse(wid) || "" : "";
}

function resetTurnstile(containerId) {
  if (!window.turnstile) return;
  const wid = turnstileWidgets.get(containerId);
  if (wid !== undefined) {
    try {
      window.turnstile.reset(wid);
    } catch {
      // Ignore reset errors.
    }
  }
}

function turnstileHeaders(containerId) {
  const tok = turnstileTokenFor(containerId);
  return tok ? { "x-turnstile-token": tok } : {};
}

function showTab(name) {
  $("tabLogin").setAttribute("aria-selected", name === "login" ? "true" : "false");
  $("tabSignup").setAttribute("aria-selected", name === "signup" ? "true" : "false");
  $("tabOtp").setAttribute("aria-selected", name === "otp" ? "true" : "false");
  $("loginForm").classList.toggle("hidden", name !== "login");
  $("signupForm").classList.toggle("hidden", name !== "signup");
  $("otpForm").classList.toggle("hidden", name !== "otp");
  notice("");
  if (name === "login") void ensureTurnstileWidget("turnstileLogin", "login");
  if (name === "signup") void ensureTurnstileWidget("turnstileSignup", "signup");
  if (name === "otp") void ensureTurnstileWidget("turnstileOtp", "otp");
}

async function googleRedirect(path) {
  const data = await api(path, { provider: "google", callbackURL: "/cabinet" });
  if (data?.url) {
    window.location.href = data.url;
    return;
  }
  throw new Error("Не удалось перейти к Google.");
}

async function loadConfig() {
  try {
    const config = await api("/api/cabinet/config");
    googleEnabled = Boolean(config?.google);
    turnstileSitekey = config?.turnstileSitekey || "";
    $("googleSignIn").classList.toggle("hidden", !googleEnabled);
    $("googleDivider").classList.toggle("hidden", !googleEnabled);
    if (config && config.signupOpen === false) {
      $("tabSignup").disabled = true;
      $("tabSignup").textContent = "Регистрация закрыта";
    }
    if (turnstileSitekey) {
      void ensureTurnstileWidget("turnstileLogin", "login");
    }
  } catch {
    // Advisory config.
  }
}

function initials() {
  const source = (user && (user.name || user.email)) || "?";
  const node = el("span", source.trim().charAt(0).toUpperCase(), "initials");
  node.setAttribute("aria-hidden", "true");
  return node;
}

function safeAvatarUrl(raw) {
  if (typeof raw !== "string") return "";
  try {
    const u = new URL(raw);
    return u.protocol === "https:" ? u.toString() : "";
  } catch {
    return "";
  }
}

function render() {
  $("signedOut").classList.toggle("hidden", Boolean(user));
  $("signedIn").classList.toggle("hidden", !user);
  if (!user) return;
  $("greeting").textContent = `Вы вошли как ${user.name || user.email}.`;
  $("profileName").textContent = user.name || "";
  $("profileEmail").textContent = user.email || "";
  $("verifiedBadge").classList.toggle("hidden", !user.emailVerified);
  $("unverifiedBadge").classList.toggle("hidden", Boolean(user.emailVerified));
  $("verifyForm").classList.toggle("hidden", Boolean(user.emailVerified));
  $("editName").value = user.name || "";
  $("memberSince").textContent = user.createdAt ? `Аккаунт создан: ${dateText(user.createdAt)}` : "";
  const box = $("avatarBox");
  box.replaceChildren();
  const safeImg = safeAvatarUrl(user.image);
  if (safeImg) {
    const img = document.createElement("img");
    img.className = "avatar";
    img.alt = "";
    img.src = safeImg;
    img.onerror = () => box.replaceChildren(initials());
    box.append(img);
  } else {
    box.append(initials());
  }
}

async function loadAccounts() {
  try {
    accountsCache = (await api("/api/auth/list-accounts")) || [];
  } catch {
    accountsCache = [];
  }
  const list = $("accountsList");
  list.replaceChildren();
  let hasCredential = false;
  let hasGoogle = false;
  for (const account of accountsCache) {
    if (account.providerId === "credential") hasCredential = true;
    if (account.providerId === "google") hasGoogle = true;
    const row = el("div", null, "row");
    const grow = el("span", null, "grow");
    const title =
      account.providerId === "credential"
        ? "Почта и пароль"
        : account.providerId === "google"
          ? "Google"
          : account.providerId;
    grow.append(el("span", title), document.createElement("br"));
    grow.append(el("span", `Подключён ${dateText(account.createdAt)}`, "value"));
    row.append(grow);
    if (account.providerId !== "credential") {
      const unlink = el("button", "Отключить", "quiet");
      unlink.type = "button";
      unlink.onclick = async () => {
        if (!window.confirm("Отключить этот способ входа?")) return;
        try {
          await api("/api/auth/unlink-account", { accountId: account.id });
          notice("Аккаунт отключён.", true);
          loadAccounts();
          loadSession();
        } catch (e) {
          notice(e.message);
        }
      };
      row.append(unlink);
    }
    list.append(row);
  }
  if (!accountsCache.length) list.append(el("p", "Нет подключённых аккаунтов.", "hint"));
  $("linkGoogle").classList.toggle("hidden", !googleEnabled || hasGoogle);
  $("passwordCard").classList.toggle("hidden", !hasCredential);
  $("deletePassWrap").classList.toggle("hidden", !hasCredential);
  $("noPasswordHint").classList.toggle("hidden", hasCredential);
}

async function loadSessions() {
  const list = $("sessionsList");
  try {
    const sessions = (await api("/api/auth/list-sessions")) || [];
    list.replaceChildren();
    if (!sessions.length) {
      list.append(el("p", "Нет активных сессий.", "hint"));
      return;
    }
    for (const session of sessions) {
      const row = el("div", null, "row");
      const grow = el("span", null, "grow");
      const agent = session.userAgent || "Неизвестное устройство";
      grow.append(el("span", agent), document.createElement("br"));
      const meta = `Начало: ${dateText(session.createdAt)}${session.ipAddress ? ` · IP: ${session.ipAddress}` : ""}`;
      grow.append(el("span", meta, "value"));
      row.append(grow);
      if (session.token) {
        const revoke = el("button", "Завершить", "quiet");
        revoke.type = "button";
        revoke.onclick = async () => {
          try {
            await api("/api/auth/revoke-session", { token: session.token });
            notice("Сессия завершена.", true);
            loadSessions();
          } catch (e) {
            notice(e.message);
          }
        };
        row.append(revoke);
      }
      list.append(row);
    }
  } catch (e) {
    list.replaceChildren(el("p", e.message || "Не удалось загрузить сессии.", "hint"));
  }
}

async function loadTokens() {
  const list = $("tokensList");
  try {
    const data = await api("/api/tokens");
    const tokens = data?.tokens || [];
    list.replaceChildren();
    if (!tokens.length) {
      list.append(el("p", "Активных токенов нет.", "hint"));
      return;
    }
    for (const tok of tokens) {
      const row = el("div", null, "row");
      const grow = el("span", null, "grow");
      grow.append(el("span", tok.name), document.createElement("br"));
      const used = tok.lastUsedAt ? ` · использовался ${dateText(tok.lastUsedAt)}` : "";
      grow.append(el("span", `${tok.prefix}… · создан ${dateText(tok.createdAt)}${used}`, "value"));
      row.append(grow);
      const rev = el("button", "Отозвать", "quiet");
      rev.type = "button";
      rev.onclick = async () => {
        if (!window.confirm(`Отозвать токен «${tok.name}»?`)) return;
        try {
          await api(`/api/tokens/${encodeURIComponent(tok.id)}`, undefined, "DELETE");
          notice("Токен отозван.", true);
          loadTokens();
        } catch (e) {
          notice(e.message);
        }
      };
      row.append(rev);
      list.append(row);
    }
  } catch (e) {
    list.replaceChildren(el("p", e.message || "Не удалось загрузить токены.", "hint"));
  }
}

async function loadSession() {
  let data = null;
  try {
    data = await api("/api/auth/get-session");
  } catch {
    data = null;
  }
  user = data?.user || null;
  render();
  if (user) {
    loadAccounts();
    loadSessions();
    loadTokens();
  }
}

function bind(id, handler) {
  $(id).addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.target;
    busy(form, true);
    try {
      await handler(form);
    } catch (e) {
      notice(e.message || "Что-то пошло не так.");
    } finally {
      busy(form, false);
    }
  });
}

$("tabLogin").onclick = () => showTab("login");
$("tabSignup").onclick = () => showTab("signup");
$("tabOtp").onclick = () => showTab("otp");
$("forgotToggle").onclick = () => {
  $("resetForm").classList.toggle("hidden");
  if (!$("resetForm").classList.contains("hidden")) {
    void ensureTurnstileWidget("turnstileReset", "reset");
  }
};
$("googleSignIn").onclick = async () => {
  try {
    await googleRedirect("/api/auth/sign-in/social");
  } catch (e) {
    notice(e.message);
  }
};

bind("loginForm", async () => {
  try {
    await api(
      "/api/auth/sign-in/email",
      { email: $("loginEmail").value.trim(), password: $("loginPassword").value },
      "POST",
      turnstileHeaders("turnstileLogin"),
    );
    notice("Вы вошли.", true);
    await loadSession();
  } finally {
    resetTurnstile("turnstileLogin");
  }
});

bind("signupForm", async () => {
  try {
    await api(
      "/api/auth/sign-up/email",
      {
        name: $("signupName").value.trim(),
        email: $("signupEmail").value.trim(),
        password: $("signupPassword").value,
      },
      "POST",
      turnstileHeaders("turnstileSignup"),
    );
    notice(
      "Аккаунт создан. На почту отправлен код подтверждения — введите его в профиле ниже или войдите по коду из письма.",
      true,
    );
    await loadSession();
  } finally {
    resetTurnstile("turnstileSignup");
  }
});

$("otpSend").onclick = async () => {
  const email = $("otpEmail").value.trim();
  if (!email) {
    notice("Укажите почту.");
    return;
  }
  try {
    await api(
      "/api/auth/email-otp/send-verification-otp",
      { email, type: "sign-in" },
      "POST",
      turnstileHeaders("turnstileOtp"),
    );
    $("otpCodeWrap").classList.remove("hidden");
    $("otpNameWrap").classList.remove("hidden");
    $("otpSubmit").classList.remove("hidden");
    $("otpCode").focus();
    notice(`Код отправлен на ${email}.`, true);
  } catch (e) {
    notice(e.message);
  } finally {
    resetTurnstile("turnstileOtp");
  }
};

bind("otpForm", async () => {
  const body = { email: $("otpEmail").value.trim(), otp: $("otpCode").value.trim() };
  const name = $("otpName").value.trim();
  if (name) body.name = name;
  await api("/api/auth/sign-in/email-otp", body);
  notice("Вы вошли по коду.", true);
  await loadSession();
});

$("resetSend").onclick = async () => {
  const email = $("resetEmail").value.trim();
  if (!email) {
    notice("Укажите почту.");
    return;
  }
  try {
    await api(
      "/api/auth/email-otp/request-password-reset",
      { email },
      "POST",
      turnstileHeaders("turnstileReset"),
    );
    $("resetCodeWrap").classList.remove("hidden");
    $("resetPassWrap").classList.remove("hidden");
    $("resetSubmit").classList.remove("hidden");
    $("resetCode").focus();
    notice(`Код сброса отправлен на ${email}.`, true);
  } catch (e) {
    notice(e.message);
  } finally {
    resetTurnstile("turnstileReset");
  }
};

bind("resetForm", async () => {
  await api("/api/auth/email-otp/reset-password", {
    email: $("resetEmail").value.trim(),
    otp: $("resetCode").value.trim(),
    password: $("resetPassword").value,
  });
  $("resetForm").classList.add("hidden");
  notice("Пароль обновлён. Войдите с новым паролем.", true);
  showTab("login");
  $("loginEmail").value = $("resetEmail").value;
});

bind("tokenResetForm", async () => {
  const params = new URLSearchParams(window.location.search);
  await api("/api/auth/reset-password", {
    token: params.get("token"),
    newPassword: $("tokenNewPassword").value,
  });
  window.history.replaceState({}, "", "/cabinet");
  $("tokenReset").classList.add("hidden");
  notice("Пароль изменён. Войдите с новым паролем.", true);
});

$("verifyResend").onclick = async () => {
  if (!user) return;
  try {
    await api("/api/auth/email-otp/send-verification-otp", {
      email: user.email,
      type: "email-verification",
    });
    notice(`Код подтверждения отправлен на ${user.email}.`, true);
  } catch (e) {
    notice(e.message);
  }
};

bind("verifyForm", async () => {
  await api("/api/auth/email-otp/verify-email", {
    email: user.email,
    otp: $("verifyCode").value.trim(),
  });
  notice("Почта подтверждена.", true);
  await loadSession();
});

bind("nameForm", async () => {
  await api("/api/auth/update-user", { name: $("editName").value.trim() });
  notice("Имя сохранено.", true);
  await loadSession();
});

$("changeEmailSend").onclick = async () => {
  const email = $("newEmail").value.trim();
  if (!email) {
    notice("Укажите новую почту.");
    return;
  }
  try {
    await api("/api/auth/email-otp/request-email-change", { newEmail: email });
    $("changeEmailCodeWrap").classList.remove("hidden");
    $("changeEmailSubmit").classList.remove("hidden");
    notice(`Код отправлен на ${email}.`, true);
  } catch (e) {
    notice(e.message);
  }
};

bind("changeEmailForm", async () => {
  await api("/api/auth/email-otp/change-email", {
    newEmail: $("newEmail").value.trim(),
    otp: $("changeEmailCode").value.trim(),
  });
  notice("Почта изменена.", true);
  await loadSession();
});

$("linkGoogle").onclick = async () => {
  try {
    await googleRedirect("/api/auth/link-social");
  } catch (e) {
    notice(e.message);
  }
};

bind("passwordForm", async () => {
  if ($("newPassword").value !== $("repeatPassword").value) {
    throw new Error("Новые пароли не совпадают.");
  }
  const body = { newPassword: $("newPassword").value, revokeOtherSessions: true };
  const current = $("currentPassword").value;
  if (accountsCache.some((a) => a.providerId === "credential")) {
    body.currentPassword = current;
  }
  await api("/api/auth/change-password", body);
  notice("Пароль изменён, другие сессии завершены.", true);
  $("passwordForm").reset();
  loadSessions();
});

bind("tokenForm", async () => {
  const name = $("tokenName").value.trim();
  const res = await api("/api/tokens", { name });
  const box = $("tokenCreatedBox");
  box.textContent = `Скопируйте токен сейчас (он больше не будет показан): ${res.token}`;
  box.classList.remove("hidden");
  $("tokenForm").reset();
  loadTokens();
});

$("revokeOthers").onclick = async () => {
  try {
    await api("/api/auth/revoke-other-sessions", {});
    notice("Другие сессии завершены.", true);
    loadSessions();
  } catch (e) {
    notice(e.message);
  }
};

$("signOut").onclick = async () => {
  try {
    await api("/api/auth/sign-out", {});
  } catch {
    // Ignore if already signed out.
  }
  user = null;
  render();
  notice("Вы вышли из аккаунта.", true);
};

bind("deleteForm", async () => {
  if (!window.confirm("Запросить удаление аккаунта? На почту придёт письмо подтверждения.")) return;
  const body = { callbackURL: "/cabinet" };
  if (!$("deletePassWrap").classList.contains("hidden")) {
    body.password = $("deletePassword").value;
  }
  const data = await api("/api/auth/delete-user", body);
  notice(
    data?.message === "User deleted"
      ? "Аккаунт удалён."
      : "Письмо подтверждения отправлено. Удаление завершится после перехода по ссылке из письма.",
    true,
  );
  if (data?.message === "User deleted") {
    user = null;
    render();
  }
});

async function init() {
  const params = new URLSearchParams(window.location.search);
  if (params.get("error")) {
    notice(`Не удалось завершить вход (${params.get("error")}). Попробуйте ещё раз.`);
  }
  if (params.get("token")) {
    $("tokenReset").classList.remove("hidden");
    $("signedOut").classList.add("hidden");
  }
  await loadConfig();
  await loadSession();
}

void init();
