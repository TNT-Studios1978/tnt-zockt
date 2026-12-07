// Vercel Serverless Function
// Tauscht den Kick-OAuth-Code gegen einen Access Token und holt die
// Nutzerdaten ab. Der Client Secret bleibt server-seitig geheim.

import { sign, ticketsConfigured } from "./_lib/ticket.js";

// Die Welt meldet direkt mit Kick an und tauscht den Code hier (gleiche Kick-App, Secret bleibt hier).
// Nur diese Adressen dürfen aus dem Browser aufrufen; dieselbe Liste wie bei /api/world-ticket.
const WORLD_ORIGINS = new Set(
  ["https://152-67-91-74.sslip.io", "https://144-24-253-88.sslip.io", "https://virtual.tnt-zockt.ch"]
    .concat((process.env.WORLD_ORIGINS || "").split(","))
    .map((value) => value.trim())
    .filter(Boolean)
);
// Rücksprung-Adressen der Welt: nur die Kick-Seite der Welt unter einer erlaubten Adresse
function worldRedirect(uri) {
  try {
    const url = new URL(uri);
    return WORLD_ORIGINS.has(url.origin) && url.pathname === "/virtual/kick-callback";
  } catch (e) {
    return false;
  }
}

export default async function handler(req, res) {
  const origin = req.headers.origin;
  const fromWorld = !!origin && WORLD_ORIGINS.has(origin);
  if (fromWorld) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') {
    return res.status(fromWorld ? 204 : 403).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Nur POST erlaubt' });
  }

  const { code, code_verifier, redirect_uri } = req.body || {};

  if (!code || !code_verifier || !redirect_uri) {
    return res.status(400).json({ error: 'code, code_verifier oder redirect_uri fehlt' });
  }
  // Aus der Welt nur mit der Kick-Seite der Welt als Rücksprung
  if (fromWorld && !worldRedirect(redirect_uri)) {
    return res.status(400).json({ error: 'redirect_uri nicht erlaubt' });
  }

  const clientId = process.env.KICK_CLIENT_ID;
  const clientSecret = process.env.KICK_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    return res.status(500).json({ error: 'Server nicht konfiguriert (Umgebungsvariablen fehlen)' });
  }

  try {
    // Schritt 1: Code gegen Access Token tauschen
    const tokenRes = await fetch('https://id.kick.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri,
        code_verifier,
        code
      })
    });
    const tokenData = await tokenRes.json();

    if (!tokenRes.ok) {
      return res.status(tokenRes.status).json({ error: 'Kick-Token-Fehler', details: tokenData });
    }

    // Schritt 2: Nutzerdaten abrufen
    const userRes = await fetch('https://api.kick.com/public/v1/users', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    const userData = await userRes.json();

    if (!userRes.ok) {
      return res.status(userRes.status).json({ error: 'Kick-Nutzer-Fehler', details: userData });
    }

    const user = (userData.data && userData.data[0]) || null;
    if (!user) {
      return res.status(404).json({ error: 'Kick-Nutzer nicht gefunden' });
    }

    const username = user.name || user.username || user.slug;
    const avatar = user.profile_picture || user.profile_pic || null;
    const userId = user.user_id || user.id;
    // Signiertes Sitzungszeichen (30 Tage): damit stellt /api/world-ticket später Welt-Tickets aus.
    const session_token = ticketsConfigured() && userId
      ? sign("kicks", { sub: `kick:${userId}`, name: String(username).slice(0, 24), avatar: avatar || "", exp: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60 })
      : null;

    return res.status(200).json({ username, avatar, user_id: userId, session_token });
  } catch (err) {
    return res.status(500).json({ error: 'Fehler bei Kick-Anmeldung', message: err.message });
  }
}
