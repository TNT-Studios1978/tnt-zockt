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

import { createHmac } from "node:crypto";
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
  const base = `world_accounts?user_id=eq.${userId}&limit=1&select=user_id,username,country,birthdate,banned_at,id_verified_at`;
  // review_status kommt aus supabase-world-account-review.sql; fehlt die Spalte noch, ohne Prüf-Status weiter
  const rows = await rest(`${base},review_status`).catch(() => rest(base));
  return rows && rows[0] ? rows[0] : null;
}

/** Konto wartet auf Freigabe (Antrag nach IP-Sperre) oder wurde abgelehnt: kein Ticket. */
function checkReview(account) {
  if (account.review_status === "pending") throw new AccountError(403, "review-pending");
  if (account.review_status === "rejected") throw new AccountError(403, "review-rejected");
}

/* ---------- Sperre über die IP-Adresse (gegen neue Konten nach einer Sperre) ---------- */

/** IP des Besuchers (Vercel setzt x-real-ip und x-forwarded-for), sonst "". */
function clientIp(req) {
  const headers = (req && req.headers) || {};
  const value = String(headers["x-real-ip"] || String(headers["x-forwarded-for"] || "").split(",")[0] || "").trim();
  return value.length <= 64 ? value : "";
}

/**
 * Fingerabdruck der IP (HMAC mit dem Ticket-Geheimnis): Die Adresse selbst wird nie gespeichert.
 * IPv6: nur die ersten 64 Bit (ein Anschluss bekommt meist einen ganzen Block). "" ohne IP oder Geheimnis.
 */
export function ipHash(req) {
  const secret = (process.env.WORLD_TICKET_SECRET || "").trim();
  let ip = clientIp(req);
  if (!ip || secret.length < 32) return "";
  if (ip.includes(":")) ip = ip.toLowerCase().split(":").slice(0, 4).join(":") + "::/64";
  return createHmac("sha256", secret).update(`ip:${ip}`).digest("base64url");
}

/** Wurde von dieser IP schon ein gesperrtes Konto benutzt? Dann keine Registrierung und keine Anmeldung (ohne Zeitlimit). */
async function ipBlocked(hash) {
  if (!hash) return false;
  // Fehlt die Tabelle (SQL noch nicht ausgeführt) oder klemmt die Datenbank: Anmeldung nicht blockieren
  const rows = await rest(
    `world_account_ips?ip_hash=eq.${encodeURIComponent(hash)}&select=user_id,world_accounts!inner(banned_at)&world_accounts.banned_at=not.is.null&limit=1`
  ).catch(() => null);
  return Boolean(rows && rows.length);
}

/** IP-Fingerabdruck zum Konto merken (erste und letzte Nutzung). Fehler stören die Anmeldung nicht. */
async function rememberIp(userId, hash) {
  if (!hash || !UUID.test(String(userId || ""))) return;
  await rest("world_account_ips?on_conflict=user_id,ip_hash", {
    method: "POST",
    prefer: "resolution=merge-duplicates,return=minimal",
    body: { user_id: userId, ip_hash: hash, last_seen: new Date().toISOString() }
  }).catch(() => undefined);
}

/** Name zum Vergleichen: klein, ohne Akzente, Leerzeichen und Bindestriche. */
function nameKey(value) {
  return String(value || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z]/g, "");
}

/** Gibt es ein gesperrtes Konto mit gleichem Namen und Geburtsdatum? */
async function samePersonBanned(fullName, birthdate) {
  const rows = await rest(`world_accounts?birthdate=eq.${birthdate}&banned_at=not.is.null&select=full_name&limit=50`);
  const key = nameKey(fullName);
  return Boolean(key && (rows || []).some((row) => nameKey(row.full_name) === key));
}

/**
 * Spieler fürs Welt-Ticket aus einem Supabase-Konto mit Eintrag in world_accounts, sonst null.
 * Wirft bei gesperrten Konten (403 banned), Konten in Prüfung (review-pending/-rejected) und bei Anmeldung von einer
 * gesperrten IP (403 blocked). Verifizierte Konten (von TNT freigegeben, id_verified_at) betrifft die IP-Sperre nicht.
 * Mit req wird die IP geprüft und zum Konto gemerkt.
 */
export async function playerFromAccount(userId, req) {
  const account = await accountByUser(userId);
  if (!account) return null;
  if (account.banned_at) throw new AccountError(403, "banned");
  checkReview(account);
  // Doppelt hält besser: das Alter auch bei jeder Anmeldung prüfen
  if ((ageOf(account.birthdate) ?? 0) < MIN_AGE) throw new AccountError(403, "too-young");
  if (req) {
    const hash = ipHash(req);
    if (!account.id_verified_at && (await ipBlocked(hash))) throw new AccountError(403, "blocked");
    await rememberIp(account.user_id, hash);
  }
  return { sub: `user:${account.user_id}`, name: account.username, avatar: "", idv: Boolean(account.id_verified_at) };
}

/** Beim Erneuern eines Tickets: Konto noch da, nicht gesperrt, nicht in Prüfung und (unverifiziert) nicht von einer gesperrten IP? */
export async function accountStillActive(sub, req) {
  const userId = String(sub || "").replace(/^user:/, "");
  const account = await accountByUser(userId);
  if (!account || account.banned_at || account.review_status) return false;
  return Boolean(account.id_verified_at) || !(await ipBlocked(ipHash(req)));
}

async function register(body, redirectTo, req) {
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

  // Gesperrt: keine neuen Konten von derselben IP und nicht für dieselbe Person (Name und Geburtsdatum)
  // Mit «Aufhebung beantragen» entsteht das Konto trotzdem, wartet aber auf Freigabe durch TNT (review_status pending).
  const hash = ipHash(req);
  let review = null;
  if ((await ipBlocked(hash)) || (await samePersonBanned(fullName, birthdate))) {
    if (body.requestUnblock !== true) throw new AccountError(403, "blocked");
    review = { review_status: "pending", review_message: text(body.unblockMessage, 500), review_requested_at: new Date().toISOString() };
  }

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
      body: { user_id: user.id, username, full_name: fullName, country, birthdate, rules_version: RULES_VERSION, ...(review || {}) }
    });
  } catch (err) {
    // Benutzername inzwischen vergeben (gleichzeitige Anmeldung): angelegtes Konto wieder entfernen
    await auth(`admin/users/${user.id}`, { method: "DELETE", admin: true }).catch(() => undefined);
    throw new AccountError(409, "username-taken");
  }
  await rememberIp(user.id, hash);
  if (review) return { status: "review-requested" };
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

/** Benutzername/E-Mail und Passwort prüfen. Liefert die Konto-ID und meldet die Supabase-Sitzung gleich wieder ab. */
async function checkPassword(body) {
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
  // Die Supabase-Sitzung wird nicht gebraucht (gespielt wird mit dem Welt-Ticket)
  await auth("logout?scope=local", { token: result.data.access_token }).catch(() => undefined);
  return result.data.user && result.data.user.id;
}

async function login(body, req) {
  const player = await playerFromAccount(await checkPassword(body), req);
  if (!player) throw new AccountError(403, "no-account");
  return player;
}

/**
 * Bestehendes Konto, das wegen einer gesperrten IP nicht mehr hinein kommt: Aufhebung beantragen (mit Passwort).
 * Das Konto wartet dann auf Freigabe durch TNT (Ausweis prüfen, dann id_verified_at setzen und review_status leeren).
 */
async function requestUnblock(body) {
  const account = await accountByUser(await checkPassword(body));
  if (!account) throw new AccountError(403, "no-account");
  if (account.banned_at) throw new AccountError(403, "banned");
  if (account.review_status === "rejected") throw new AccountError(403, "review-rejected");
  if (account.id_verified_at) throw new AccountError(409, "already-verified");
  await rest(`world_accounts?user_id=eq.${account.user_id}`, {
    method: "PATCH",
    prefer: "return=minimal",
    body: { review_status: "pending", review_message: text(body.unblockMessage, 500), review_requested_at: new Date().toISOString() }
  });
  return { status: "review-requested" };
}

async function reset(body, redirectTo) {
  const email = await emailFor(body.login);
  if (email) await auth(`recover?redirect_to=${encodeURIComponent(redirectTo)}`, { body: { email } }).catch(() => undefined);
  return { status: "check-mail" };
}

async function newPassword(body, req) {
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
  const player = await playerFromAccount(user.data.id, req).finally(() => auth("logout?scope=local", { token }).catch(() => undefined));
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
    if (body.action === "register") res.status(200).json(await register(body, redirectTo, req));
    else if (body.action === "login") res.status(200).json(await issueTicket(await login(body, req)));
    else if (body.action === "reset") res.status(200).json(await reset(body, redirectTo));
    else if (body.action === "unblock") res.status(200).json(await requestUnblock(body));
    else if (body.action === "password") res.status(200).json(await issueTicket(await newPassword(body, req)));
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
