const $ = (id) => document.getElementById(id);
let user = null;
let currentSessionId = null;
let googleEnabled = false;
let turnstileSitekey = "";
let turnstileReady = null;
let turnstileWidgetId = null;
let signupOpen = true;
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
    if (data?.code === "INVALID_PASSWORD" || data?.code === "USER_NOT_FOUND" || data?.code === "INVALID_EMAIL_OR_PASSWORD") {
      message = "Неверная почта или пароль.";
    } else if (data?.code === "SESSION_EXPIRED") message = "Сессия устарела: войдите снова.";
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

async function acquireTurnstileToken(action) {
  if (!turnstileSitekey) return "";
  const ok = await loadTurnstileScript();
  if (!ok || !window.turnstile) return "";
  const host = $("turnstileHost");
  if (!host) return "";
  if (turnstileWidgetId !== null) {
    try {
      window.turnstile.remove(turnstileWidgetId);
    } catch {
      // Ignore cleanup errors.
    }
    turnstileWidgetId = null;
  }
  host.replaceChildren();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (tok) => {
      if (settled) return;
      settled = true;
      resolve(typeof tok === "string" ? tok : "");
    };
    const timer = setTimeout(() => finish(""), 10_000);
    turnstileWidgetId = window.turnstile.render(host, {
      sitekey: turnstileSitekey,
      action,
      theme: "light",
      execution: "execute",
      appearance: "interaction-only",
      callback: (tok) => {
        clearTimeout(timer);
        finish(tok);
      },
      "error-callback": () => {
        clearTimeout(timer);
        finish("");
      },
      "expired-callback": () => {
        clearTimeout(timer);
        finish("");
      },
    });
    try {
      window.turnstile.execute(turnstileWidgetId);
    } catch {
      clearTimeout(timer);
      finish("");
    }
  });
}

async function turnstileHeaders(action) {
  const tok = await acquireTurnstileToken(action);
  return tok ? { "x-turnstile-token": tok } : {};
}

function showAuthView(name) {
  $("viewLogin").classList.toggle("hidden", name !== "login");
  $("viewSignup").classList.toggle("hidden", name !== "signup");
  $("viewOtp").classList.toggle("hidden", name !== "otp");
  $("viewReset").classList.toggle("hidden", name !== "reset");
  notice("");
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
    signupOpen = config?.signupOpen !== false;
    $("googleSignIn").classList.toggle("hidden", !googleEnabled);
    $("googleDivider").classList.toggle("hidden", !googleEnabled);
    if (!signupOpen) {
      $("switchToSignup").disabled = true;
      $("switchToSignup").textContent = "Регистрация закрыта";
    }
    if (turnstileSitekey) {
      void loadTurnstileScript();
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
  document.body.classList.toggle("is-signed-in", Boolean(user));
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

function formatDeviceLabel(ua) {
  const s = String(ua || "");
  if (!s) return "Браузер (устройство не определено)";
  const os = /iPhone/.test(s)
    ? "iPhone"
    : /iPad/.test(s)
      ? "iPad"
      : /Android/.test(s)
        ? "Android"
        : /Macintosh|Mac OS X/.test(s)
          ? "macOS"
          : /Windows/.test(s)
            ? "Windows"
            : /Linux/.test(s)
              ? "Linux"
              : "Устройство";
  const browser = /Edg\//.test(s)
    ? "Edge"
    : /OPR\//.test(s)
      ? "Opera"
      : /Firefox\//.test(s)
        ? "Firefox"
        : /Chrome\//.test(s) && !/Chromium/.test(s)
          ? "Chrome"
          : /Safari\//.test(s)
            ? "Safari"
            : "Браузер";
  return `${browser} · ${os}`;
}

function maskIp(ip) {
  const s = String(ip || "").trim();
  if (!s) return "";
  if (s.includes(".")) {
    const parts = s.split(".");
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.•••.•••`;
  }
  if (s.includes(":")) {
    return `${s.split(":").slice(0, 2).join(":")}::•••`;
  }
  return "•••";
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
      const isCurrent = Boolean(currentSessionId && session.id === currentSessionId);
      const titleLine = el("span", formatDeviceLabel(session.userAgent));
      grow.append(titleLine);
      if (isCurrent) {
        grow.append(document.createTextNode(" "), el("span", "Текущее устройство", "badge"));
      }
      grow.append(document.createElement("br"));
      const ipMasked = maskIp(session.ipAddress);
      const meta = `Вход: ${dateText(session.createdAt)}${ipMasked ? ` · IP: ${ipMasked}` : ""}`;
      grow.append(el("span", meta, "value"));
      row.append(grow);
      if (!isCurrent && session.token) {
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

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!n) return "0 МБ";
  const mb = n / (1024 * 1024);
  return mb < 1024 ? `${mb.toFixed(1)} МБ` : `${(mb / 1024).toFixed(2)} ГБ`;
}

async function loadAdmin() {
  const card = $("adminCard");
  if (!card || user?.role !== "admin") {
    card?.classList.add("hidden");
    return;
  }
  card.classList.remove("hidden");
  const q = $("adminSearch")?.value?.trim() || "";
  try {
    const [overview, list] = await Promise.all([
      api("/api/admin/overview"),
      api(`/api/admin/users?limit=50${q ? `&q=${encodeURIComponent(q)}` : ""}`),
    ]);
    const c = overview?.counts || {};
    $("adminSummary").textContent =
      `Пользователей: ${c.users ?? 0} (админов: ${c.admins ?? 0}) · Активных сессий: ${c.activeSessions ?? 0} · Книг: ${c.books ?? 0} · R2: ${formatBytes(c.storageBytes)}`;
    const box = $("adminUsersList");
    box.replaceChildren();
    const users = list?.users || [];
    if (!users.length) {
      box.append(el("p", "Пользователи не найдены.", "hint"));
      return;
    }
    for (const u of users) {
      const row = el("div", null, "row");
      const grow = el("span", null, "grow");
      grow.append(el("span", `${u.name || "Без имени"} (${u.email}) `));
      grow.append(el("span", u.role === "admin" ? "admin" : "user", u.role === "admin" ? "badge" : "badge"));
      if (u.banned) {
        grow.append(document.createTextNode(" "), el("span", "заблокирован", "badge warn"));
      }
      grow.append(document.createElement("br"));
      grow.append(
        el("span", `Книг: ${u.bookCount ?? 0} · Занято: ${formatBytes(u.storageUsedBytes)} · Создан: ${dateText(u.createdAt)}`, "value"),
      );
      row.append(grow);
      if (u.id !== user.id) {
        const roleBtn = el("button", u.role === "admin" ? "Снять admin" : "Сделать admin", "quiet");
        roleBtn.type = "button";
        roleBtn.onclick = async () => {
          try {
            await api(`/api/admin/users/${encodeURIComponent(u.id)}/role`, {
              role: u.role === "admin" ? "user" : "admin",
            });
            notice("Роль обновлена.", true);
            await loadAdmin();
          } catch (err) {
            notice(err.message);
          }
        };
        const banBtn = el("button", u.banned ? "Разблокировать" : "Заблокировать", "quiet");
        banBtn.type = "button";
        banBtn.onclick = async () => {
          try {
            await api(`/api/admin/users/${encodeURIComponent(u.id)}/ban`, { banned: !u.banned });
            notice(u.banned ? "Пользователь разблокирован." : "Пользователь заблокирован.", true);
            await loadAdmin();
          } catch (err) {
            notice(err.message);
          }
        };
        row.append(roleBtn, banBtn);
      }
      box.append(row);
    }
  } catch (e) {
    $("adminUsersList").replaceChildren(el("p", e.message || "Ошибка загрузки админ-панели.", "hint"));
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
  currentSessionId = data?.session?.id || null;
  user = data?.user || null;
  if (user) {
    try {
      const me = await api("/api/me");
      if (me?.user) user = { ...user, ...me.user };
    } catch {
      // Keep session user fallback.
    }
  }
  render();
  if (user) {
    loadAccounts();
    loadSessions();
    loadTokens();
    loadAdmin();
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

$("switchToSignup").onclick = () => {
  if (!signupOpen) return;
  const email = $("loginEmail").value.trim();
  if (email && !$("signupEmail").value) $("signupEmail").value = email;
  showAuthView("signup");
};
$("switchToLogin").onclick = () => showAuthView("login");
$("otpQuickBtn").onclick = () => {
  const email = $("loginEmail").value.trim();
  if (email) $("otpEmail").value = email;
  showAuthView("otp");
  if (email) $("otpSend").click();
};
$("otpBackBtn").onclick = () => showAuthView("login");
$("forgotToggle").onclick = () => {
  const email = $("loginEmail").value.trim();
  if (email && !$("resetEmail").value) $("resetEmail").value = email;
  showAuthView("reset");
};
$("resetBackBtn").onclick = () => showAuthView("login");
$("googleSignIn").onclick = async () => {
  try {
    await googleRedirect("/api/auth/sign-in/social");
  } catch (e) {
    notice(e.message);
  }
};

bind("loginForm", async () => {
  const headers = await turnstileHeaders("login");
  await api(
    "/api/auth/sign-in/email",
    { email: $("loginEmail").value.trim(), password: $("loginPassword").value },
    "POST",
    headers,
  );
  notice("Вы вошли.", true);
  await loadSession();
});

bind("signupForm", async () => {
  const headers = await turnstileHeaders("signup");
  await api(
    "/api/auth/sign-up/email",
    {
      name: $("signupName").value.trim(),
      email: $("signupEmail").value.trim(),
      password: $("signupPassword").value,
    },
    "POST",
    headers,
  );
  notice(
    "Аккаунт создан. На почту отправлен код подтверждения — введите его в профиле ниже или войдите по коду из письма.",
    true,
  );
  await loadSession();
});

$("otpSend").onclick = async () => {
  const email = $("otpEmail").value.trim();
  if (!email) {
    notice("Укажите почту.");
    return;
  }
  const btn = $("otpSend");
  btn.disabled = true;
  try {
    const headers = await turnstileHeaders("otp");
    await api(
      "/api/auth/email-otp/send-verification-otp",
      { email, type: "sign-in" },
      "POST",
      headers,
    );
    $("otpCodeWrap").classList.remove("hidden");
    $("otpNameWrap").classList.remove("hidden");
    $("otpSubmit").classList.remove("hidden");
    $("otpCode").focus();
    notice(`Код отправлен на ${email}.`, true);
  } catch (e) {
    notice(e.message);
  } finally {
    btn.disabled = false;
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
  const btn = $("resetSend");
  btn.disabled = true;
  try {
    const headers = await turnstileHeaders("reset");
    await api(
      "/api/auth/email-otp/request-password-reset",
      { email },
      "POST",
      headers,
    );
    $("resetCodeWrap").classList.remove("hidden");
    $("resetPassWrap").classList.remove("hidden");
    $("resetSubmit").classList.remove("hidden");
    $("resetCode").focus();
    notice(`Если аккаунт ${email} зарегистрирован, код сброса отправлен.`, true);
  } catch (e) {
    notice(e.message);
  } finally {
    btn.disabled = false;
  }
};

bind("resetForm", async () => {
  await api("/api/auth/email-otp/reset-password", {
    email: $("resetEmail").value.trim(),
    otp: $("resetCode").value.trim(),
    password: $("resetPassword").value,
  });
  notice("Пароль обновлён. Войдите с новым паролем.", true);
  showAuthView("login");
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
  const prevUid = user?.id;
  try {
    await api("/api/auth/sign-out", {});
  } catch {
    // Ignore if already signed out.
  }
  try {
    localStorage.removeItem("bookbridge.lastMode");
    localStorage.removeItem("bookbridge.lastUser");
    localStorage.removeItem("bookbridge.appearanceCache");
    localStorage.removeItem("bookbridge.reader.preferences.v1");
    if (prevUid) {
      localStorage.removeItem(`bookbridge.booksCache:${prevUid}`);
      localStorage.removeItem(`bookbridge.shelvesCache:${prevUid}`);
    }
  } catch {
    // Ignore storage restrictions.
  }
  if (navigator.serviceWorker?.controller) {
    navigator.serviceWorker.controller.postMessage({ type: "clear-user-cache" });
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

if ($("adminRefresh")) $("adminRefresh").onclick = () => loadAdmin();
if ($("adminSearch")) $("adminSearch").oninput = () => loadAdmin();

async function init() {
  const params = new URLSearchParams(window.location.search);
  if (params.get("error")) {
    notice(`Не удалось завершить вход (${params.get("error")}). Попробуйте ещё раз.`);
  }
  if (params.get("token")) {
    $("tokenReset").classList.remove("hidden");
    $("signedOut").classList.add("hidden");
  } else if (window.location.hash === "#otp") {
    showAuthView("otp");
  } else if (window.location.hash === "#signup") {
    showAuthView("signup");
  }
  await Promise.all([loadConfig(), loadSession()]);
}

void init();
