// A stored credential belongs to the endpoint that the user supplied it for.
export function translatorKeyError(
  provider: string, baseUrl: string, oldUrl: string | undefined, hasOldKey: boolean, newKey: string | undefined,
): string | undefined {
  const endpoint = (url: string) => url.trim().replace(/\/+$/, "");
  if (newKey === undefined && hasOldKey && endpoint(oldUrl || "") !== endpoint(baseUrl)) {
    return "Для нового адреса переводчика введите новый API-ключ.";
  }
  if (provider === "openai_compatible" && (!baseUrl || !(newKey === undefined ? hasOldKey : newKey.trim()))) {
    return "Укажите адрес переводчика и API-ключ.";
  }
}
