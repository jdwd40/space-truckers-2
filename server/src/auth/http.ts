// Login cookie and Origin checks for the HTTP and WebSocket layer (#34, #48).
// The __Host- prefix makes browsers insist on Secure, Path=/ and no Domain,
// so a sibling subdomain cannot set or overwrite it.

export const LOGIN_COOKIE = "__Host-st_login";

export function loginCookie(token: string, maxAgeSeconds: number): string {
  return `${LOGIN_COOKIE}=${token}; Path=/; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}; HttpOnly; Secure; SameSite=Strict`;
}

export function clearedLoginCookie(): string {
  return `${LOGIN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
}

/** The login token from a Cookie header, or null. */
export function readLoginCookie(cookieHeader: string | undefined | null): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === LOGIN_COOKIE) {
      const value = part.slice(eq + 1).trim();
      return /^[A-Za-z0-9_-]{16,128}$/.test(value) ? value : null;
    }
  }
  return null;
}

/**
 * Exact match against the configured origins. Browsers always send Origin on
 * a WebSocket handshake; a missing one is refused, which stops cross-site
 * WebSocket hijacking with the login cookie.
 */
export function originAllowed(origin: string | undefined | null, allowlist: readonly string[]): boolean {
  return typeof origin === "string" && origin !== "null" && allowlist.includes(origin);
}
