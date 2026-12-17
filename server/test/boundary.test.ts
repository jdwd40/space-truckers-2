// Offline solo data and analytics stay on the player's device: the server
// never reads them, imports browser code or stores a solo save.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { clearedLoginCookie, LOGIN_COOKIE, loginCookie, originAllowed, readLoginCookie } from "../src/auth/http.ts";
import { openTest, testConfig } from "./helpers.ts";

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  );
}

describe("separation from offline solo data", () => {
  const files = sources(join(import.meta.dirname, "../src"));

  it("server code imports nothing from the browser game and uses no browser storage", () => {
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      expect(text, f).not.toMatch(/from\s+["'](\.\.\/)+(\.\.\/)?src\//);
      expect(text, f).not.toMatch(/from\s+["'](phaser|three)["'/]/);
      expect(text, f).not.toMatch(/\blocalStorage\b|\bsessionStorage\b|\bwindow\.|\bdocument\./);
      expect(text, f).not.toContain("spacetrucker-v1");
    }
  });

  it("the database has no solo save or analytics tables", async () => {
    const p = await openTest(testConfig());
    const tables = p.store.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name);
    expect(tables.filter((t) => /solo|save|analytics|telemetry/i.test(t))).toEqual([]);
  });
});

describe("login cookie and origin checks", () => {
  it("sets a host-only, HttpOnly, Secure, SameSite=Strict cookie", () => {
    const c = loginCookie("abcDEF0123456789_-xyz", 3600);
    expect(c.startsWith(`${LOGIN_COOKIE}=abcDEF0123456789_-xyz;`)).toBe(true);
    for (const attr of ["Path=/", "Max-Age=3600", "HttpOnly", "Secure", "SameSite=Strict"]) expect(c).toContain(attr);
    expect(c).not.toContain("Domain");
    expect(clearedLoginCookie()).toContain("Max-Age=0");
  });

  it("reads only a well-formed login cookie", () => {
    const token = "abcDEF0123456789_-xyz";
    expect(readLoginCookie(`theme=dark; ${LOGIN_COOKIE}=${token}; other=1`)).toBe(token);
    expect(readLoginCookie(`st_login=${token}`)).toBeNull();
    expect(readLoginCookie(`${LOGIN_COOKIE}=short`)).toBeNull();
    expect(readLoginCookie(`${LOGIN_COOKIE}=bad%20value%20with%20escapes`)).toBeNull();
    expect(readLoginCookie(undefined)).toBeNull();
  });

  it("allows only exact configured origins", () => {
    const allow = ["https://trucks.example", "http://localhost:5173"];
    expect(originAllowed("https://trucks.example", allow)).toBe(true);
    expect(originAllowed("https://trucks.example.evil", allow)).toBe(false);
    expect(originAllowed("http://trucks.example", allow)).toBe(false);
    expect(originAllowed("null", [...allow, "null"])).toBe(false);
    expect(originAllowed(undefined, allow)).toBe(false);
  });
});
