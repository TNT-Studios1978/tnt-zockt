// Besuche der Virtual World zählen (Admin-Bereich "Besucher" und "Nutzer"). Dateien in api/_lib sind keine Endpunkte.
//
// POST /api/world-visit (Umleitung auf /api/world-ticket?visit=1), nur aus der Welt von TNT:
//   { visitor, referrer }          neuer Besuch, Antwort { visit } (signiert, 12 Stunden gültig)
//   { visit, ticket? }             Lebenszeichen jede Minute: Dauer, und Name sobald angemeldet
// Gespeichert werden Land und eine zufällige Browser-Kennung, keine IP (Tabelle world_visits).

import { rest } from "./coins.js";
import { sign, verify } from "./ticket.js";

const VISIT_SECONDS = 12 * 60 * 60;

function body(req) {
  if (req.body && typeof req.body === "object") return req.body;
  // navigator.sendBeacon schickt Text, damit der Browser keine Vorab-Anfrage braucht
  try {
    return JSON.parse(String(req.body || "{}"));
  } catch (e) {
    return {};
  }
}

function countryOf(req) {
  const value = String(req.headers["x-vercel-ip-country"] || "").toUpperCase();
  return /^[A-Z]{2}$/.test(value) ? value : null;
}

/** Herkunft nur als Adresse ohne Pfad und Parameter (z. B. https://www.twitch.tv). */
function cleanReferrer(value) {
  try {
    const url = new URL(String(value || ""));
    return /^https?:$/.test(url.protocol) ? url.origin.slice(0, 120) : null;
  } catch (e) {
    return null;
  }
}

/** Angemeldeter Spieler aus dem Welt-Ticket, sonst null. */
function playerOf(ticket) {
  const payload = verify("world", ticket);
  if (!payload || typeof payload.sub !== "string") return null;
  const kind = payload.sub.split(":")[0];
  return {
    player: payload.sub.slice(0, 80),
    name: String(payload.name || "").slice(0, 40) || null,
    platform: kind === "twitch" || kind === "kick" ? kind : "konto",
    // Gleicher Schlüssel wie user_logins der Website: Twitch-Login klein, Kick als "kick:<name>"
    login: kind === "twitch" ? payload.login || null : kind === "kick" ? `kick:${payload.name}` : null,
    tier: Number.isInteger(payload.tier) ? Math.max(0, Math.min(3, payload.tier)) : 0,
    country: typeof payload.country === "string" && /^[A-Z]{2}$/.test(payload.country) ? payload.country : null
  };
}

/** Bearbeitet /api/world-visit. Liefert false, wenn die Anfrage nicht dafür ist. */
export async function handleWorldVisits(req, res, origins) {
  if (!req.query || req.query.visit !== "1") return false;
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Nur POST erlaubt" }), true;
  // Nur die Welt von TNT zählt (Welten anderer Streamer haben eigene Adressen)
  if (!origins.has(req.headers.origin || "")) return res.status(403).json({ error: "Nicht erlaubt" }), true;

  const data = body(req);
  const player = typeof data.ticket === "string" && data.ticket ? playerOf(data.ticket) : null;
  try {
    if (typeof data.visit === "string") {
      const visit = verify("visit", data.visit);
      if (!visit || !Number.isInteger(visit.id)) return res.status(400).json({ error: "Besuch unbekannt" }), true;
      const seconds = Math.max(0, Math.min(VISIT_SECONDS, Math.round((Date.now() - visit.t) / 1000)));
      const update = { last_seen: new Date().toISOString(), seconds };
      if (player) {
        Object.assign(update, { player: player.player, name: player.name, platform: player.platform, login: player.login, tier: player.tier });
        if (player.country) update.country = player.country;
      }
      await rest(`world_visits?id=eq.${visit.id}`, { method: "PATCH", body: update, prefer: "return=minimal" });
      return res.status(204).end(), true;
    }

    const visitor = typeof data.visitor === "string" && /^[A-Za-z0-9-]{8,64}$/.test(data.visitor) ? data.visitor : null;
    if (!visitor) return res.status(400).json({ error: "Besucher fehlt" }), true;
    const row = {
      visitor,
      country: (player && player.country) || countryOf(req),
      referrer: cleanReferrer(data.referrer),
      ...(player ? { player: player.player, name: player.name, platform: player.platform, login: player.login, tier: player.tier } : {})
    };
    const created = await rest("world_visits?select=id", { method: "POST", body: row, prefer: "return=representation" });
    const id = created && created[0] && created[0].id;
    if (!Number.isInteger(id)) return res.status(500).json({ error: "Besuch nicht gespeichert" }), true;
    const exp = Math.floor(Date.now() / 1000) + VISIT_SECONDS;
    return res.status(200).json({ visit: sign("visit", { id, t: Date.now(), exp }) }), true;
  } catch (err) {
    // Zählen darf die Welt nie stören (z. B. Tabelle noch nicht angelegt)
    console.error("world-visit", err && err.message);
    return res.status(202).json({ ok: false }), true;
  }
}
