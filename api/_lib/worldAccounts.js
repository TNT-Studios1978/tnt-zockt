// Eigene Konten der Virtual World (ohne Twitch/Kick): Benutzername oder E-Mail plus Passwort.
// Dateien in api/_lib sind keine eigenen Endpunkte; aufgerufen über /api/world-account (Umleitung auf
// /api/world-ticket?account=1, siehe vercel.json). Nur POST, JSON mit "action":
//
// - register: Benutzername, Name, Land, E-Mail, Geburtsdatum, Passwort (zweimal), Regeln bestätigt.
//   Unter 18 gibt es kein Konto. Supabase schickt die Bestätigungsmail; der Link führt zurück in die Welt.
// - login: Benutzername oder E-Mail plus Passwort. Antwort: Welt-Ticket (sub user:<uuid>).
// - reset: Mail zum Zurücksetzen des Passworts (Antwort immer gleich, damit sich Konten nicht erraten lassen).
// - password: neues Passwort mit dem Zugang aus dem Mail-Link, danach angemeldet.
//
// Die Angaben stehen in world_accounts (nur mit dem Server-Schlüssel lesbar). Gesperrte Konten (banned_at)
// bekommen kein Ticket mehr, auch nicht beim Erneuern. Ausweis-Prüfung (id_verified_at) ist für die Casino-Räume.

import { SUPABASE_URL, SUPABASE_ANON_KEY, rest, serviceHeaders } from "./coins.js";

/** Version des Regel-Hinweises bei der Registrierung. Bei einer Textänderung erhöhen (auch in der Welt). */
export const RULES_VERSION = 1;
const MIN_AGE = 18;
const USERNAME = /^[A-Za-z0-9_]{3,20}$/;
/** Namen, die nach TNT-Zockt oder Team aussehen, gibt es nicht. */
const RESERVED = /(tnt|admin|moderat|support|system|official|offiziell)/i;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[A-Za-z]{2,}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const text = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");

class AccountError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

/** Alter in ganzen Jahren am heutigen Tag (UTC), null bei ungültigem Datum. */
export function ageOf(birthdate, now = new Date()) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(birthdate || ""));
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  let age = now.getUTCFullYear() - year;
  if (now.getUTCMonth() + 1 < month || (now.getUTCMonth() + 1 === month && now.getUTCDate() < day)) age -= 1;
  return age >= 0 && age <= 120 ? age : null;
}

function passwordProblem(password, repeat) {
  if (typeof password !== "string" || password.length < 10 || password.length > 72) return "password-length";
  if (password !== repeat) return "password-mismatch";
  return null;
}

async function auth(path, { method = "POST", body, token, admin = false } = {}) {
  const headers = admin
    ? serviceHeaders()
    : { apikey: SUPABASE_ANON_KEY, "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const r = await fetch(`${SUPABASE_URL}/auth/v1/${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
}

async function accountByUser(userId) {
  if (!UUID.test(String(userId || ""))) return null;
  const rows = await rest(`world_accounts?user_id=eq.${userId}&select=user_id,username,country,birthdate,banned_at,id_verified_at&limit=1`);
  return rows && rows[0] ? rows[0] : null;
}

/**
 * Spieler fürs Welt-Ticket aus einem Supabase-Konto mit Eintrag in world_accounts, sonst null.
 * Wirft bei gesperrten Konten (403 banned).
 */
export async function playerFromAccount(userId) {
  const account = await accountByUser(userId);
  if (!account) return null;
  if (account.banned_at) throw new AccountError(403, "banned");
  // Doppelt hält besser: das Alter auch bei jeder Anmeldung prüfen
  if ((ageOf(account.birthdate) ?? 0) < MIN_AGE) throw new AccountError(403, "too-young");
  return { sub: `user:${account.user_id}`, name: account.username, avatar: "", idv: Boolean(account.id_verified_at) };
}

/** Beim Erneuern eines Tickets: Konto noch da und nicht gesperrt? */
export async function accountStillActive(sub) {
  const userId = String(sub || "").replace(/^user:/, "");
  const account = await accountByUser(userId);
  return Boolean(account && !account.banned_at);
}

async function register(body, redirectTo) {
  const username = text(body.username, 40);
  const fullName = text(body.name, 120).replace(/\s+/g, " ");
  const country = text(body.country, 2).toUpperCase();
  const email = text(body.email, 254).toLowerCase();
  const birthdate = text(body.birthdate, 10);
  if (!USERNAME.test(username)) throw new AccountError(400, "username-invalid");
  if (RESERVED.test(username)) throw new AccountError(400, "username-reserved");
  if (fullName.length < 2 || fullName.length > 80 || !/^[\p{L}][\p{L}\p{M} .'-]*$/u.test(fullName)) throw new AccountError(400, "name-invalid");
  if (!/^[A-Z]{2}$/.test(country)) throw new AccountError(400, "country-invalid");
  if (!EMAIL.test(email)) throw new AccountError(400, "email-invalid");
  const age = ageOf(birthdate);
  if (age === null) throw new AccountError(400, "birthdate-invalid");
  if (age < MIN_AGE) throw new AccountError(403, "too-young");
  const problem = passwordProblem(body.password, body.password2);
  if (problem) throw new AccountError(400, problem);
  if (body.acceptRules !== true || Number(body.rulesVersion) !== RULES_VERSION) throw new AccountError(400, "rules");

  const taken = await rest(`world_accounts?username_lower=eq.${encodeURIComponent(username.toLowerCase())}&select=user_id&limit=1`);
  if (taken && taken.length) throw new AccountError(409, "username-taken");

  const signup = await auth(`signup?redirect_to=${encodeURIComponent(redirectTo)}`, {
    body: { email, password: body.password, data: { world_username: username } }
  });
  if (!signup.ok) {
    const message = String(signup.data.msg || signup.data.error_description || signup.data.message || "");
    if (signup.status === 429) throw new AccountError(429, "rate-limit");
    if (/password/i.test(message)) throw new AccountError(400, "password-weak");
    if (/already|registered|exists/i.test(message)) throw new AccountError(200, "check-mail");
    throw new AccountError(502, "signup-failed");
  }
  const user = signup.data.user || signup.data;
  // Bestehende Adresse: Supabase antwortet mit einem Platzhalter ohne Identitäten. Gleiche Antwort wie bei Erfolg,
  // damit sich nicht herausfinden lässt, welche Adressen ein Konto haben.
  if (!user || !UUID.test(String(user.id || "")) || (Array.isArray(user.identities) && user.identities.length === 0)) {
    return { status: "check-mail" };
  }
  try {
    await rest("world_accounts", {
      method: "POST",
      prefer: "return=minimal",
      body: { user_id: user.id, username, full_name: fullName, country, birthdate, rules_version: RULES_VERSION }
    });
  } catch (err) {
    // Benutzername inzwischen vergeben (gleichzeitige Anmeldung): angelegtes Konto wieder entfernen
    await auth(`admin/users/${user.id}`, { method: "DELETE", admin: true }).catch(() => undefined);
    throw new AccountError(409, "username-taken");
  }
  // Ohne E-Mail-Bestätigung (in Supabase ausgeschaltet) ist man gleich angemeldet
  return signup.data.access_token ? { status: "ready" } : { status: "check-mail" };
}

/** E-Mail zum Benutzernamen (oder die eingegebene Adresse), sonst "". */
async function emailFor(login) {
  const value = text(login, 254);
  if (value.includes("@")) return EMAIL.test(value) ? value.toLowerCase() : "";
  if (!USERNAME.test(value)) return "";
  const rows = await rest(`world_accounts?username_lower=eq.${encodeURIComponent(value.toLowerCase())}&select=user_id&limit=1`);
  if (!rows || !rows[0]) return "";
  const found = await auth(`admin/users/${rows[0].user_id}`, { method: "GET", admin: true });
  return found.ok && typeof found.data.email === "string" ? found.data.email : "";
}

async function login(body) {
  const email = await emailFor(body.login);
  const password = typeof body.password === "string" ? body.password.slice(0, 200) : "";
  if (!email || !password) throw new AccountError(401, "wrong-login");
  const result = await auth("token?grant_type=password", { body: { email, password } });
  if (!result.ok) {
    const message = String(result.data.error_code || result.data.msg || result.data.error_description || "");
    if (/not.?confirmed/i.test(message)) throw new AccountError(403, "unconfirmed");
    if (result.status === 429) throw new AccountError(429, "rate-limit");
    throw new AccountError(401, "wrong-login");
  }
  const player = await playerFromAccount(result.data.user && result.data.user.id);
  // Die Supabase-Sitzung wird nicht gebraucht (gespielt wird mit dem Welt-Ticket)
  await auth("logout?scope=local", { token: result.data.access_token }).catch(() => undefined);
  if (!player) throw new AccountError(403, "no-account");
  return player;
}

async function reset(body, redirectTo) {
  const email = await emailFor(body.login);
  if (email) await auth(`recover?redirect_to=${encodeURIComponent(redirectTo)}`, { body: { email } }).catch(() => undefined);
  return { status: "check-mail" };
}

async function newPassword(body) {
  const token = text(body.token, 4000);
  const problem = passwordProblem(body.password, body.password2);
  if (problem) throw new AccountError(400, problem);
  const user = await auth("user", { method: "GET", token });
  if (!user.ok) throw new AccountError(401, "link-expired");
  const changed = await auth("user", { method: "PUT", token, body: { password: body.password } });
  if (!changed.ok) {
    const message = String(changed.data.msg || changed.data.error_code || "");
    throw new AccountError(400, /same/i.test(message) ? "password-same" : "password-weak");
  }
  const player = await playerFromAccount(user.data.id);
  await auth("logout?scope=local", { token }).catch(() => undefined);
  if (!player) throw new AccountError(403, "no-account");
  return player;
}

/**
 * /api/world-account. issueTicket(player) gibt die Antwort mit Welt-Ticket zurück (aus world-ticket.js).
 * true, wenn die Anfrage hier beantwortet wurde.
 */
export async function handleWorldAccounts(req, res, { redirectTo, issueTicket }) {
  if (!req.query || !req.query.account) return false;
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.status(405).json({ error: "method" });
    return true;
  }
  const body = req.body && typeof req.body === "object" ? req.body : {};
  try {
    if (body.action === "register") res.status(200).json(await register(body, redirectTo));
    else if (body.action === "login") res.status(200).json(await issueTicket(await login(body)));
    else if (body.action === "reset") res.status(200).json(await reset(body, redirectTo));
    else if (body.action === "password") res.status(200).json(await issueTicket(await newPassword(body)));
    else res.status(400).json({ error: "action" });
  } catch (err) {
    if (err instanceof AccountError) {
      if (err.status === 200) res.status(200).json({ status: err.code });
      else res.status(err.status).json({ error: err.code });
    } else {
      res.status(500).json({ error: "server" });
    }
  }
  return true;
}
