import { createHash } from "node:crypto";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { platform } from "../platform";
import { t } from "../i18n";
import { clampPercent, safeHome, type ProviderQuota, type QuotaWindow } from "./types";

export const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
/** English key; run through t() when shown. */
export const TOKEN_EXPIRED = "Claude Code sign-in expired, open Claude Code once to refresh it";

/**
 * The macOS Keychain service that holds a config folder's sign-in: Claude Code uses "Claude Code-credentials" for its own folder
 * and adds "-" + the first 8 hex digits of sha256(folder) when CLAUDE_CONFIG_DIR points elsewhere.
 */
export function claudeKeychainService(dir: string, isDefault: boolean): string {
  return isDefault ? "Claude Code-credentials" : `Claude Code-credentials-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}`;
}
/** English key: no sign-in, or one that was blanked (signed out). */
export const SIGNED_OUT = "Claude Code is not signed in on this computer. Run `claude` and use /login.";
/** English key: the credentials file names a sign-in (claudeAiOauth) but holds no access token (Claude Code keeps it in the OS credential store). */
export const TOKEN_NOT_IN_FILE = "Claude Code keeps its access token outside its credentials file and Nookdeck could not read it. Open Claude Code once.";
/** English key: OAuth token works for inference (e.g. setup-token) but lacks the user:profile scope required by /api/oauth/usage. */
export const TOKEN_NO_USAGE_SCOPE = "Claude Code OAuth token lacks quota permission. Run `claude` and use /login to show usage.";
/** English key: Claude Code is configured with an API key, auth token, or apiKeyHelper instead of /login OAuth. */
export const TOKEN_AUTH_UNSUPPORTED = "Claude Code uses an API key or auth token; quota is only available with /login.";
export const RATE_LIMITED = "Claude is rate limiting, will retry later";
/** After a 401/403 the same token is not tried again for this long (Claude Code refreshes it itself). */
export const UNAUTHORIZED_BACKOFF_MS = 30 * 60_000;

/** 16-char sha256 fingerprint of a token: the only thing kept about it (never the token). */
export const tokenFingerprint = (token: string): string => createHash("sha256").update(token).digest("hex").slice(0, 16);

export interface ClaudeBackoff {
  until: number;
  scopeOnly?: boolean;
}

/** fingerprint -> backoff entry until which that token is not tried. */
const blockedTokens = new Map<string, ClaudeBackoff>();
export const resetClaudeBackoff = () => blockedTokens.clear();

/** Claude Code config dir. Overridable for tests: NOOKDECK_CLAUDE_DIR, then CLAUDE_CONFIG_DIR. */
export function claudeDir(): string {
  return process.env.NOOKDECK_CLAUDE_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(safeHome(), ".claude");
}

export interface ClaudeCreds {
  accessToken: string;
  plan?: string;
  expiresAt?: number;
}

/** Parses the credentials JSON (file or Keychain) and returns the OAuth access token only. */
export function parseCredentials(text: string): ClaudeCreds | null {
  try {
    const o = JSON.parse(text)?.claudeAiOauth;
    if (!o || typeof o.accessToken !== "string" || !o.accessToken) return null;
    const plan = typeof o.subscriptionType === "string" && o.subscriptionType ? o.subscriptionType[0].toUpperCase() + o.subscriptionType.slice(1) : undefined;
    return { accessToken: o.accessToken, plan, expiresAt: typeof o.expiresAt === "number" ? o.expiresAt : undefined };
  } catch {
    return null;
  }
}

export interface ClaudeDeps {
  readFile?: (path: string) => Promise<string>;
  readKeychain?: () => Promise<string>;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  dir?: string;
  now?: () => number;
  platform?: NodeJS.Platform;
  /** Environment variables (tests); defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Backoff store (tests); defaults to a module-level map. */
  blocked?: Map<string, ClaudeBackoff>;
  /** macOS Keychain service of this folder's sign-in (claudeKeychainService); default: Claude Code's own. */
  keychainService?: string;
}

const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

const isExpired = (c: ClaudeCreds, now: number): boolean => c.expiresAt !== undefined && c.expiresAt <= now;

async function readSettingsAuth(read: (p: string) => Promise<string>, dir: string): Promise<{ oauthToken?: string; hasUnsupportedAuth: boolean }> {
  let oauthToken: string | undefined;
  let hasUnsupportedAuth = false;
  for (const name of ["settings.local.json", "settings.json"]) {
    try {
      const parsed = JSON.parse(await read(join(dir, name)));
      if (!parsed || typeof parsed !== "object") continue;
      const env = parsed.env && typeof parsed.env === "object" ? parsed.env : undefined;
      oauthToken ??= nonEmpty(env?.CLAUDE_CODE_OAUTH_TOKEN);
      if (nonEmpty(env?.ANTHROPIC_AUTH_TOKEN) || nonEmpty(env?.ANTHROPIC_API_KEY) || nonEmpty(parsed.apiKeyHelper)) {
        hasUnsupportedAuth = true;
      }
    } catch {
      continue;
    }
  }
  return { oauthToken, hasUnsupportedAuth };
}

async function readKeychainCreds(deps: ClaudeDeps): Promise<ClaudeCreds | null> {
  if (deps.readKeychain || deps.platform) {
    if ((deps.platform ?? "darwin") !== "darwin") return null;
    try { return parseCredentials((await deps.readKeychain!()).trim()); } catch { return null; }
  }
  try {
    const raw = await platform.claudeCredentials(deps.keychainService);
    return raw ? parseCredentials(raw) : null;
  } catch {
    return null;
  }
}

/** Env OAuth token, credentials file, (macOS) Keychain entry, then settings.local.json / settings.json. Never writes anything. */
export async function readClaudeToken(deps: ClaudeDeps = {}): Promise<ClaudeCreds | null> {
  const envToken = nonEmpty((deps.env ?? process.env).CLAUDE_CODE_OAUTH_TOKEN);
  if (envToken) return { accessToken: envToken };
  const now = (deps.now ?? Date.now)();
  const read = deps.readFile ?? ((p: string) => readFile(p, "utf8"));
  const dir = deps.dir ?? claudeDir();
  let expired: ClaudeCreds | undefined;
  try {
    const c = parseCredentials(await read(join(dir, ".credentials.json")));
    if (c) {
      if (!isExpired(c, now)) return c;
      expired = c;
    }
  } catch {
    expired = undefined;
  }
  const kc = await readKeychainCreds(deps);
  if (kc) {
    if (!isExpired(kc, now)) return kc;
    expired ??= kc;
  }
  const { oauthToken } = await readSettingsAuth(read, dir);
  if (oauthToken) return { accessToken: oauthToken };
  return expired ?? null;
}

/** Describes why no usable OAuth access token was found. Reads only the shape, never a secret value. */
export async function fileSignInState(deps: ClaudeDeps = {}): Promise<"none" | "signed-out" | "no-token" | "unsupported"> {
  const read = deps.readFile ?? ((p: string) => readFile(p, "utf8"));
  const dir = deps.dir ?? claudeDir();
  const env = deps.env ?? process.env;
  const envUnsupported = Boolean(nonEmpty(env?.ANTHROPIC_AUTH_TOKEN) || nonEmpty(env?.ANTHROPIC_API_KEY));
  let credState: "none" | "signed-out" | "no-token" = "none";
  try {
    const text = await read(join(dir, ".credentials.json"));
    const o = JSON.parse(text)?.claudeAiOauth;
    if (o && typeof o === "object" && !(typeof o.accessToken === "string" && o.accessToken)) {
      // blanked tokens (what /logout leaves behind): no refresh token, or an expiry of 0
      const noRefresh = !(typeof o.refreshToken === "string" && o.refreshToken);
      credState = noRefresh || o.expiresAt === 0 ? "signed-out" : "no-token";
    }
  } catch {
    credState = "none";
  }
  if (envUnsupported) return "unsupported";
  const { hasUnsupportedAuth } = await readSettingsAuth(read, dir);
  if (hasUnsupportedAuth) return "unsupported";
  return credState;
}

const WINDOW_DEFS: Array<{ key: string; label: string; minutes: number }> = [
  { key: "five_hour", label: "5 hours", minutes: 300 },
  { key: "seven_day", label: "7 days", minutes: 10080 },
  { key: "seven_day_opus", label: "7 days · Opus", minutes: 10080 },
  { key: "seven_day_sonnet", label: "7 days · Sonnet", minutes: 10080 },
];

/** Maps the /api/oauth/usage response to windows. Entries that are null or not numeric are skipped. */
export function parseUsage(body: any): QuotaWindow[] {
  const out: QuotaWindow[] = [];
  if (!body || typeof body !== "object") return out;
  const seen = new Set<string>();
  const add = (key: string, label: string, minutes: number, w = body[key]) => {
    const used = w?.utilization ?? w?.used_percent;
    if (!w || typeof used !== "number" || !Number.isFinite(used)) return;
    seen.add(key);
    const reset = typeof w.resets_at === "string" ? Date.parse(w.resets_at) : typeof w.resets_at === "number" ? w.resets_at * (w.resets_at < 1e12 ? 1000 : 1) : NaN;
    out.push({ id: key, label, usedPercent: clampPercent(used), ...(Number.isFinite(reset) ? { resetsAt: reset } : {}), windowMinutes: minutes });
  };
  for (const d of WINDOW_DEFS) add(d.key, t(d.label), d.minutes);
  for (const key of Object.keys(body)) {
    if (!seen.has(key) && /^seven_day_/.test(key)) add(key, t("7 days · {name}", { name: key.slice(10) }), 10080);
  }
  // one model's weekly limit (Fable) may have no seven_day_* key and be listed only here
  for (const l of Array.isArray(body.limits) ? body.limits : []) {
    const name = l?.scope?.model?.display_name;
    if (l?.kind !== "weekly_scoped" || typeof name !== "string" || !name) continue;
    const key = `seven_day_${name.toLowerCase().replace(/\W+/g, "_")}`;
    if (!seen.has(key)) add(key, t("7 days · {name}", { name }), 10080, { utilization: l.percent, resets_at: l.resets_at });
  }
  return out;
}

async function isInsufficientScope(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  try {
    const body = await res.json() as any;
    if (body?.error?.details?.error_code === "oauth_scope_insufficient") return true;
    return body?.error?.type === "permission_error" && /scope requirement/i.test(body?.error?.message ?? "");
  } catch {
    return false;
  }
}

/**
 * One usage read. Read-only: never refreshes or writes a token (Claude Code does that itself).
 * An expired token is skipped without a request; after a 401/403 the same token (by 16-char fingerprint) is left alone
 * for 30 minutes (insufficient-scope 403s do not flag needs_login).
 * On any failure the previous windows stay with the reason as the error. The token is never stored.
 */
export async function fetchClaudeQuota(deps: ClaudeDeps = {}, last?: ProviderQuota): Promise<ProviderQuota> {
  const now = (deps.now ?? Date.now)();
  const blocked = deps.blocked ?? blockedTokens;
  // the last windows stay, marked stale (#577: an expired token must not look like a current reading); a sign-in problem
  // also says needs_login, so the phone shows "Sign in again on your computer"
  const keep = (error: string, plan?: string, signIn = false): ProviderQuota => ({
    id: "claude",
    name: "Claude",
    plan: plan ?? last?.plan,
    windows: last?.windows ?? [],
    error,
    updatedAt: now,
    ...(last?.windows?.length ? { stale: true } : {}),
    ...(signIn ? { status: "needs_login" as const } : {}),
  });
  const creds = await readClaudeToken(deps);
  if (!creds) {
    const st = await fileSignInState(deps);
    if (st === "unsupported") return keep(t(TOKEN_AUTH_UNSUPPORTED));
    return keep(t(st === "no-token" ? TOKEN_NOT_IN_FILE : SIGNED_OUT), undefined, true);
  }
  if (creds.expiresAt !== undefined && creds.expiresAt <= now) return keep(t(TOKEN_EXPIRED), creds.plan, true);
  const fp = tokenFingerprint(creds.accessToken);
  const block = blocked.get(fp);
  if (block) {
    if (now < block.until) return block.scopeOnly ? keep(t(TOKEN_NO_USAGE_SCOPE), creds.plan) : keep(t(TOKEN_EXPIRED), creds.plan, true);
    blocked.delete(fp);
  }
  try {
    const res = await (deps.fetch ?? fetch)(USAGE_URL, {
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
        "anthropic-beta": "oauth-2025-04-20",
        Accept: "application/json",
        "User-Agent": "nookdeck",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) {
      const scopeOnly = await isInsufficientScope(res);
      blocked.set(fp, { until: now + UNAUTHORIZED_BACKOFF_MS, ...(scopeOnly ? { scopeOnly: true } : {}) });
      return scopeOnly ? keep(t(TOKEN_NO_USAGE_SCOPE), creds.plan) : keep(t(TOKEN_EXPIRED), creds.plan, true);
    }
    if (res.status === 429) return keep(t(RATE_LIMITED), creds.plan);
    if (!res.ok) return keep(t("Claude returned error {status}", { status: res.status }), creds.plan);
    const windows = parseUsage(await res.json());
    if (windows.length === 0) return keep(t("Could not read the Claude quota"), creds.plan);
    return { id: "claude", name: "Claude", plan: creds.plan, windows, updatedAt: now };
  } catch (err: any) {
    return keep(t("Could not reach Claude: {msg}", { msg: err?.message ?? err }), creds.plan);
  }
}
