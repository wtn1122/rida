import express from "express";
import cors from "cors";
import qrcode from "qrcode";
import pino from "pino";
import os from "node:os";
import path from "node:path";
import { mkdir, rm, writeFile, unlink } from "node:fs/promises";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";

/* ---------- \u0625\u0635\u0644\u0627\u062D \u062E\u0637\u0623 405 ---------- */
// \u0648\u0627\u062A\u0633\u0627\u0628 \u0635\u0627\u0631 \u064A\u0631\u0641\u0636 \u0623\u064A \u0627\u062A\u0635\u0627\u0644 \u064A\u0639\u0631\u0651\u0641 \u0646\u0641\u0633\u0647 \u0643\u0640 "WEB" \u0648\u064A\u063A\u0644\u0642\u0647 \u0628\u062E\u0637\u0623 405 \u0642\u0628\u0644 \u0638\u0647\u0648\u0631 QR.
// \u0646\u0639\u062F\u0651\u0644 \u0645\u0643\u062A\u0628\u0629 Baileys \u0642\u0628\u0644 \u062A\u062D\u0645\u064A\u0644\u0647\u0627 \u0644\u062A\u0639\u0631\u0651\u0641 \u0646\u0641\u0633\u0647\u0627 \u0643\u0640 "MACOS" (\u0646\u0641\u0633 \u062A\u0637\u0628\u064A\u0642 \u0648\u0627\u062A\u0633\u0627\u0628 \u0644\u0644\u0645\u0627\u0643).
function patchBaileysPlatform() {
  const candidates = [];
  try {
    const main = createRequire(import.meta.url).resolve("@whiskeysockets/baileys");
    candidates.push(path.join(path.dirname(main), "Utils", "validate-connection.js"));
  } catch {}
  candidates.push(path.join(process.cwd(), "node_modules", "@whiskeysockets", "baileys", "lib", "Utils", "validate-connection.js"));
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue;
      const src = readFileSync(file, "utf8");
      if (src.includes("Platform.WEB,")) {
        writeFileSync(file, src.replace(/UserAgent\.Platform\.WEB,/g, "UserAgent.Platform.MACOS,"));
        console.log("baileys platform patched (405 fix)");
      } else {
        console.log("baileys platform ok");
      }
      return true;
    } catch (e) {
      console.error("baileys patch failed", e?.message || e);
    }
  }
  console.error("baileys patch: file not found");
  return false;
}
patchBaileysPlatform();
const baileysNs = await import("@whiskeysockets/baileys");

// Resolve makeWASocket for every Baileys build (ESM named, CJS default, or default = function).
const baileys = baileysNs.makeWASocket ? baileysNs : baileysNs.default || baileysNs;
const makeWASocket =
  typeof baileysNs.makeWASocket === "function" ? baileysNs.makeWASocket
  : typeof baileysNs.default === "function" ? baileysNs.default
  : baileysNs.default?.makeWASocket || baileysNs.default?.default;
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = baileys;

if (typeof makeWASocket !== "function") {
  throw new TypeError("Baileys socket export could not be loaded");
}

// \u0644\u0627 \u064A\u062D\u062A\u0627\u062C \u0623\u064A \u0645\u062A\u063A\u064A\u0631\u0627\u062A: Railway \u064A\u0636\u0628\u0637 PORT \u062A\u0644\u0642\u0627\u0626\u064A\u0627\u064B.
const PORT = process.env.PORT || 3000;
// \u0643\u0644\u0645\u0629 \u0633\u0631 \u0627\u062E\u062A\u064A\u0627\u0631\u064A\u0629: \u0625\u0646 \u0636\u0628\u0637\u062A SERVICE_TOKEN \u0641\u064A Railway \u064A\u062C\u0628 \u0643\u062A\u0627\u0628\u0629 \u0646\u0641\u0633 \u0627\u0644\u0642\u064A\u0645\u0629 \u0641\u064A \u0644\u0648\u062D\u0629 \u062A\u062D\u0643\u0645 \u0627\u0644\u0645\u062A\u062C\u0631.
const PASSWORD = String(process.env.SERVICE_TOKEN || "").trim();

process.on("unhandledRejection", (e) => console.error("unhandled", e));
process.on("uncaughtException", (e) => console.error("uncaught", e));

/* ---------- \u0645\u062C\u0644\u062F \u0627\u0644\u062C\u0644\u0633\u0629: \u0623\u0648\u0644 \u0645\u062C\u0644\u062F \u0642\u0627\u0628\u0644 \u0644\u0644\u0643\u062A\u0627\u0628\u0629 ---------- */
// /data \u064A\u0639\u0645\u0644 \u0641\u0642\u0637 \u0625\u0646 \u0643\u0627\u0646 \u0639\u0646\u062F\u0643 \u0642\u0631\u0635 Disk\u061B \u0648\u0625\u0644\u0627 \u0646\u0633\u062A\u062E\u062F\u0645 \u0645\u062C\u0644\u062F \u0627\u0644\u0645\u0634\u0631\u0648\u0639 \u062B\u0645 \u0645\u062C\u0644\u062F \u0627\u0644\u0646\u0638\u0627\u0645 \u0627\u0644\u0645\u0624\u0642\u062A.
const CANDIDATE_DIRS = [
  "/data/auth",
  path.join(process.cwd(), "auth"),
  path.join(os.tmpdir(), "whatsapp-auth"),
];
let AUTH_DIR = "";

async function canWrite(dir) {
  try {
    await mkdir(dir, { recursive: true });
    const probe = path.join(dir, ".write-test");
    await writeFile(probe, "ok");
    await unlink(probe);
    return true;
  } catch {
    return false;
  }
}

async function resolveAuthDir() {
  if (AUTH_DIR) return AUTH_DIR;
  for (const dir of CANDIDATE_DIRS) {
    if (await canWrite(dir)) {
      AUTH_DIR = dir;
      console.log("session folder: " + dir);
      return dir;
    }
  }
  throw new Error("no writable folder for the WhatsApp session");
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));

// \u062D\u0645\u0627\u064A\u0629 \u0646\u0642\u0627\u0637 \u0627\u0644\u062A\u062D\u0643\u0645 \u0628\u0643\u0644\u0645\u0629 \u0627\u0644\u0633\u0631 (\u0625\u0646 \u0648\u064F\u062C\u062F\u062A). / \u0648 /ping \u062A\u0628\u0642\u0649 \u0645\u0641\u062A\u0648\u062D\u0629 \u0644\u0641\u062D\u0635 Railway.
function guard(req, res, next) {
  if (!PASSWORD) return next();
  const header = String(req.headers.authorization || "");
  const given = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (given === PASSWORD) return next();
  return res.status(401).json({ error: "wrong password" });
}

let sock = null;
let connected = false;
let lastQr = "";
let starting = null;
let reconnectTimer = null;
let retryTimer = null;
let generation = 0;
let startupError = "";
let qrAt = 0;
let failCount = 0;

async function stopSocket() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const current = sock;
  sock = null;
  if (!current) return;
  try { current.ev.removeAllListeners(); } catch {}
  try { current.ws?.close(); } catch {}
  try { current.end?.(new Error("reinitialize")); } catch {}
}

async function latestVersion() {
  try {
    const { version } = await fetchLatestBaileysVersion();
    return version;
  } catch {
    return undefined; // \u064A\u0633\u062A\u062E\u062F\u0645 \u0627\u0644\u0646\u0633\u062E\u0629 \u0627\u0644\u0645\u0636\u0645\u0651\u0646\u0629 \u0641\u064A \u0627\u0644\u0645\u0643\u062A\u0628\u0629
  }
}

async function start() {
  if (starting) return starting;
  const myGeneration = ++generation;
  startupError = "";
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  starting = (async () => {
    const dir = await resolveAuthDir();
    await stopSocket();
    const { state, saveCreds } = await useMultiFileAuthState(dir);
    const version = await latestVersion();
    const nextSocket = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: "silent" }),
      browser: baileys.Browsers?.macOS ? baileys.Browsers.macOS("Desktop") : ["Mac OS", "Desktop", "14.4.1"],
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    sock = nextSocket;

    nextSocket.ev.on("creds.update", saveCreds);
    nextSocket.ev.on("connection.update", async (u) => {
      if (myGeneration !== generation) return;
      const { connection, lastDisconnect, qr } = u;
      if (qr) {
        // \u0648\u0627\u062A\u0633\u0627\u0628 \u064A\u0631\u0633\u0644 \u0631\u0645\u0632\u0627\u064B \u062C\u062F\u064A\u062F\u0627\u064B \u0643\u0644 ~20 \u062B\u0627\u0646\u064A\u0629\u061B \u0646\u062D\u0641\u0638 \u0627\u0644\u0623\u062D\u062F\u062B \u062F\u0627\u0626\u0645\u0627\u064B
        lastQr = await qrcode.toDataURL(qr, { margin: 1, width: 320 });
        qrAt = Date.now();
        connected = false;
        failCount = 0;
      }
      if (connection === "open") {
        connected = true;
        lastQr = "";
        startupError = "";
        failCount = 0;
        console.log("WhatsApp connected \u2705");
      }
      if (connection === "close") {
        connected = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        console.log("connection closed", code);
        lastQr = "";
        failCount++;
        // 401 \u062E\u0631\u0648\u062C\u060C 403 \u0645\u062D\u0638\u0648\u0631\u060C 405 \u062C\u0644\u0633\u0629 \u062A\u0627\u0644\u0641\u0629\u060C 500 badSession: \u0646\u062D\u0630\u0641 \u0627\u0644\u062C\u0644\u0633\u0629 \u0648\u0646\u0648\u0644\u0651\u062F QR \u062C\u062F\u064A\u062F.
        // \u0648\u0625\u0630\u0627 \u062A\u0643\u0631\u0631 \u0627\u0644\u0641\u0634\u0644 3 \u0645\u0631\u0627\u062A \u0628\u062F\u0648\u0646 QR \u0646\u0639\u062A\u0628\u0631 \u0627\u0644\u062C\u0644\u0633\u0629 \u062A\u0627\u0644\u0641\u0629 \u0623\u064A\u0636\u0627\u064B.
        const badSession = [DisconnectReason.loggedOut, 401, 403, 405, DisconnectReason.badSession].includes(code) || failCount >= 3;
        if (badSession) {
          failCount = 0;
          // \u062E\u0631\u062C \u0645\u0646 \u0627\u0644\u0623\u062C\u0647\u0632\u0629 \u0627\u0644\u0645\u0631\u062A\u0628\u0637\u0629: \u0646\u062D\u0630\u0641 \u0627\u0644\u062C\u0644\u0633\u0629 \u0648\u0646\u0648\u0644\u0651\u062F QR \u062C\u062F\u064A\u062F \u062A\u0644\u0642\u0627\u0626\u064A\u0627\u064B
          await rm(dir, { recursive: true, force: true }).catch(() => {});
          AUTH_DIR = "";
        }
        reconnectTimer = setTimeout(() => start().catch(() => {}), code === DisconnectReason.restartRequired ? 500 : 3000);
      }
    });
  })();
  try {
    await starting;
  } catch (error) {
    startupError = error?.message || String(error);
    connected = false;
    console.error("start failed", error);
    // \u0625\u0639\u0627\u062F\u0629 \u0627\u0644\u0645\u062D\u0627\u0648\u0644\u0629 \u062A\u0644\u0642\u0627\u0626\u064A\u0627\u064B \u0628\u062F\u0644 \u0627\u0644\u062A\u0648\u0642\u0641
    retryTimer = setTimeout(() => start().catch(() => {}), 15000);
    throw error;
  } finally {
    starting = null;
  }
}
start().catch(() => {});

/* ---------- \u0625\u0628\u0642\u0627\u0621 \u0627\u0644\u0633\u064A\u0631\u0641\u0631 \u0645\u0633\u062A\u064A\u0642\u0638\u0627\u064B \u0639\u0644\u0649 \u062E\u0637\u0629 Railway \u0627\u0644\u0645\u062C\u0627\u0646\u064A\u0629 ---------- */
// Railway \u064A\u0636\u0628\u0637 RENDER_EXTERNAL_URL \u062A\u0644\u0642\u0627\u0626\u064A\u0627\u064B \u2014 \u0644\u0627 \u062A\u062D\u062A\u0627\u062C \u0644\u0625\u0636\u0627\u0641\u062A\u0647.
const SELF_URL = process.env.RENDER_EXTERNAL_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? "https://" + process.env.RAILWAY_PUBLIC_DOMAIN : "");
if (SELF_URL) {
  setInterval(() => {
    fetch(SELF_URL + "/ping").catch(() => {});
  }, 10 * 60 * 1000);
}

app.get("/", (_req, res) => res.json({ ok: true, service: "whatsapp-notifier", connected }));
app.get("/ping", (_req, res) => res.json({ ok: true }));

app.get("/status", guard, (_req, res) => {
  res.json({
    ok: !startupError,
    connected,
    status: startupError ? "error" : connected ? "connected" : starting ? "starting" : "waiting",
    error: startupError || undefined,
    qr: lastQr || undefined,
    qrAgeSec: lastQr ? Math.round((Date.now() - qrAt) / 1000) : undefined,
    sessionFolder: AUTH_DIR || undefined,
    persistentAuth: AUTH_DIR.startsWith("/data/"),
    passwordProtected: !!PASSWORD,
  });
});

app.get("/qr", guard, (_req, res) => res.json({ qr: lastQr || null, connected }));

// \u0635\u0641\u062D\u0629 QR \u062A\u062A\u062D\u062F\u062B \u062A\u0644\u0642\u0627\u0626\u064A\u0627\u064B \u0643\u0644 5 \u062B\u0648\u0627\u0646\u064D (\u062A\u0641\u062A\u062D \u0645\u0646 \u0627\u0644\u0645\u062A\u0635\u0641\u062D \u0645\u0628\u0627\u0634\u0631\u0629). \u0645\u062D\u0645\u064A\u0629 \u0628\u0643\u0644\u0645\u0629 \u0627\u0644\u0633\u0631 \u0639\u0628\u0631 ?key= \u0625\u0646 \u0648\u064F\u062C\u062F\u062A.
app.get("/qr-page", (req, res) => {
  if (PASSWORD && String(req.query.key || "") !== PASSWORD) return res.status(401).send("wrong password");
  res.set("Cache-Control", "no-store");
  const body = connected
    ? "<h2 style='color:#25D366'>\u2705 \u0648\u0627\u062A\u0633\u0627\u0628 \u0645\u0631\u062A\u0628\u0637</h2>"
    : lastQr
      ? "<img src='" + lastQr + "' style='width:300px;background:#fff;padding:8px;border-radius:12px'/><p>\u0627\u0645\u0633\u062D \u0627\u0644\u0631\u0645\u0632 \u0645\u0646 \u0648\u0627\u062A\u0633\u0627\u0628 \u203A \u0627\u0644\u0623\u062C\u0647\u0632\u0629 \u0627\u0644\u0645\u0631\u062A\u0628\u0637\u0629 \u203A \u0631\u0628\u0637 \u062C\u0647\u0627\u0632</p>"
      : "<p>\u23F3 \u062C\u0627\u0631\u064D \u062A\u0648\u0644\u064A\u062F \u0631\u0645\u0632 QR\u2026</p>";
  res.send("<!doctype html><meta charset=utf-8><meta http-equiv=refresh content=5><body dir=rtl style='font-family:sans-serif;text-align:center;padding:30px'>" + body + "</body>");
});

app.post("/send", guard, async (req, res) => {
  try {
    const { to, message } = req.body || {};
    if (!to || !message) return res.status(400).json({ error: "to & message required" });
    if (!sock || !connected) return res.status(503).json({ error: "whatsapp not connected" });
    const jid = String(to).replace(/\D/g, "") + "@s.whatsapp.net";
    await sock.sendMessage(jid, { text: String(message) });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e?.message || "send failed" });
  }
});

app.post("/logout", guard, async (_req, res) => {
  try {
    await sock?.logout();
  } catch {}
  generation++;
  await stopSocket();
  if (AUTH_DIR) await rm(AUTH_DIR, { recursive: true, force: true }).catch(() => {});
  AUTH_DIR = "";
  connected = false;
  lastQr = "";
  start().catch(() => {});
  res.json({ ok: true, message: "logged out; new QR is being generated" });
});

app.post("/restart", guard, async (_req, res) => {
  generation++;
  await stopSocket();
  connected = false;
  lastQr = "";
  start().catch(() => {});
  res.json({ ok: true, message: "connection reinitialized; saved session preserved" });
});

app.listen(PORT, () => console.log("listening on " + PORT));
