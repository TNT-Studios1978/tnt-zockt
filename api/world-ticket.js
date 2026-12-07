// Vercel Serverless Function
// Stellt ein kurz gültiges, signiertes Ticket für die TNT-Zockt Virtual World aus.
// Damit erscheint man dort mit dem Namen und Bild des Website-Logins (Twitch oder Kick) oder mit einem eigenen Konto der Welt.
// Für Twitch-Konten steht die Abo-Stufe beim Kanal im Ticket (tier 0 bis 3, für die Abo-Skins).
// Das Herkunftsland (country) steht ebenfalls drin: Die Welt sperrt damit das Internationale Casino für die Schweiz.
//
// Erneuern aus der Welt: POST mit "Authorization: World <ticket>" liefert ein neues Ticket mit
// aktueller Abo-Stufe, aber derselben Ablaufzeit. So zählt ein frisches Abo ohne neues Einloggen.

import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./_lib/coins.js";
import { sign, ticketsConfigured, verify } from "./_lib/ticket.js";
import { subTierOf } from "./_lib/twitchSubs.js";
import { ownedItems } from "./_lib/shop.js";
import { worldSubsPage } from "./_lib/worldSubs.js";
import { handleWorldCasinos } from "./_lib/worldCasinos.js";
import { accountStillActive, handleWorldAccounts, playerFromAccount } from "./_lib/worldAccounts.js";
import { handleWorldVisits } from "./_lib/worldVisits.js";

const TICKET_SECONDS = 6 * 60 * 60;

// Nur die Welt darf Tickets aus dem Browser erneuern.
const ORIGINS = new Set(
  ["https://152-67-91-74.sslip.io", "https://144-24-253-88.sslip.io", "https://virtual.tnt-zockt.ch"]
    .concat((process.env.WORLD_ORIGINS || "").split(","))
    .map((value) => value.trim())
    .filter(Boolean)
);

function cors(req, res) {
  const origin = req.headers.origin;
  if (origin && ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Max-Age", "600");
  }
}

/** Rücksprung-Adresse für Mails der eigenen Konten: die Welt, aus der die Anfrage kommt. */
function worldHome(req) {
  const origin = req.headers.origin;
  return `${origin && ORIGINS.has(origin) ? origin : "https://virtual.tnt-zockt.ch"}/virtual/`;
}

/**
 * Supabase-Login: Twitch (Name und Bild aus identity_data, diese Werte kann der Nutzer nicht selbst ändern),
 * sonst ein eigenes Konto der Welt (world_accounts, z. B. nach dem Link in der Bestätigungsmail).
 */
async function playerFromToken(token, req) {
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${token}`, apikey: SUPABASE_ANON_KEY }
  });
  if (!r.ok) return null;
  const user = await r.json();
  const twitch = (user.identities || []).find((identity) => identity.provider === "twitch");
  if (!twitch) return playerFromAccount(user.id, req).catch((err) => (err && err.status === 403 ? { banned: err.code } : null));
  const data = twitch.identity_data || {};
  const id = data.sub || data.provider_id || twitch.id;
  const name = data.preferred_username || data.nickname || data.name || data.user_name || "";
  if (!id || !name) return null;
  // login: derselbe Schlüssel wie bei den TNT-Coins der Website (api/_lib/coins.js), klein geschrieben.
  const login = String(name).toLowerCase();
  return {
    sub: `twitch:${id}`,
    name: String(name).slice(0, 24),
    avatar: data.avatar_url || data.picture || "",
    login: /^[a-z0-9_]{1,25}$/.test(login) ? login : undefined
  };
}

/** Abo-Stufe nur für Twitch-Konten. */
async function tierFor(player) {
  const sub = String(player.sub || "");
  return sub.startsWith("twitch:") ? subTierOf(sub.slice("twitch:".length)) : 0;
}

/** Abo-Stufe und gekaufte Boutique-Artikel zusammen. */
async function perksFor(player) {
  const [tier, items] = await Promise.all([tierFor(player), ownedItems(player.sub)]);
  return { tier, items };
}

/** Herkunftsland (zwei Buchstaben, z. B. CH) aus der Geolocation von Vercel. Für die Ländersperre der Casino-Räume. */
function countryOf(req) {
  const value = String(req.headers["x-vercel-ip-country"] || "").toUpperCase();
  return /^[A-Z]{2}$/.test(value) ? value : "";
}

/** Neues Ticket (6 Stunden) mit Abo-Stufe, Käufen und Land. */
async function newTicket(req, player) {
  const { tier, items } = await perksFor(player);
  const exp = Math.floor(Date.now() / 1000) + TICKET_SECONDS;
  const country = countryOf(req);
  return { ticket: sign("world", { ...player, tier, items, country, exp }), exp, tier, items };
}

export default async function handler(req, res) {
  cors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  // /api/world-visit (Besuche der Welt zählen) läuft per Umleitung hier durch
  if (await handleWorldVisits(req, res, ORIGINS)) return;
  // /api/world-casinos und /api/world-casino-consent (Casino-Räume der Welt) laufen per Umleitung hier durch
  if (await handleWorldCasinos(req, res)) return;
  // /api/world-account (eigene Konten: Registrierung, Anmeldung, Passwort) läuft per Umleitung hier durch
  if (await handleWorldAccounts(req, res, { redirectTo: worldHome(req), issueTicket: (player) => newTicket(req, player) })) return;
  // /api/world-subs (Twitch-Abos verbinden) läuft per Umleitung hier durch
  if (req.method === "GET") return worldSubsPage(req, res);
  if (req.method !== "POST") return res.status(405).json({ error: "Nur POST erlaubt" });
  if (!ticketsConfigured()) return res.status(503).json({ error: "Welt-Tickets nicht eingerichtet" });
  res.setHeader("Cache-Control", "no-store");

  try {
    const auth = req.headers["authorization"] || "";

    // Erneuern: Identität aus dem alten Ticket, Ablauf bleibt gleich
    const renew = /^World\s+(\S+)$/i.exec(auth);
    if (renew) {
      const old = verify("world", renew[1]);
      if (!old) return res.status(401).json({ error: "Ticket abgelaufen" });
      // Eigene Konten: gesperrt heisst sofort kein neues Ticket mehr
      if (String(old.sub).startsWith("user:") && !(await accountStillActive(old.sub, req))) return res.status(403).json({ error: "banned" });
      const player = { sub: old.sub, name: old.name, avatar: old.avatar || "", login: old.login, ...(old.idv ? { idv: true } : {}) };
      const { tier, items } = await perksFor(player);
      // Land beim Erneuern frisch bestimmen (Reise, VPN)
      const country = countryOf(req);
      return res.status(200).json({ ticket: sign("world", { ...player, tier, items, country, exp: old.exp }), exp: old.exp, tier, items });
    }

    let player = null;
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    if (match) player = await playerFromToken(match[1], req);
    else {
      // Kick: das signierte Sitzungszeichen aus kick-auth.
      const session = verify("kicks", (req.body || {}).kickSession);
      if (session) player = { sub: session.sub, name: session.name, avatar: session.avatar || "" };
    }
    if (player && player.banned) return res.status(403).json({ error: player.banned });
    if (!player) return res.status(401).json({ error: "Nicht angemeldet" });
    return res.status(200).json(await newTicket(req, player));
  } catch (err) {
    return res.status(500).json({ error: "Ticket konnte nicht ausgestellt werden" });
  }
}
