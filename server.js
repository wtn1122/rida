import express from "express";
import cors from "cors";
import qrcode from "qrcode";
import pino from "pino";
import os from "node:os";
import path from "node:path";
import { mkdir, rm, writeFile, unlink } from "node:fs/promises";
import baileysModule from "@whiskeysockets/baileys";

// Baileys 6.x is CommonJS. Under Node ESM its default import is the complete
// exports object, not makeWASocket itself. Resolve both shapes.
const baileys = baileysModule?.makeWASocket
  ? baileysModule
  : baileysModule?.default || baileysModule;
const makeWASocket = baileys.makeWASocket || baileys.default;
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = baileys;

if (typeof makeWASocket !== "function") {
  throw new TypeError("Baileys socket export could not be loaded");
}

// لا يحتاج أي متغيرات: Railway يضبط PORT تلقائياً.
const PORT = process.env.PORT || 3000;
// كلمة سر اختيارية: إن ضبطت SERVICE_TOKEN في Railway يجب كتابة نفس القيمة في لوحة تحكم المتجر.
const PASSWORD = String(process.env.SERVICE_TOKEN || "").trim();

process.on("unhandledRejection", (e) => console.error("unhandled", e));
process.on("uncaughtException", (e) => console.error("uncaught", e));

/* ---------- مجلد الجلسة: أول مجلد قابل للكتابة ---------- */
// /data يعمل فقط إن كان عندك قرص Disk؛ وإلا نستخدم مجلد المشروع ثم مجلد النظام المؤقت.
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

// حماية نقاط التحكم بكلمة السر (إن وُجدت). / و /ping تبقى مفتوحة لفحص Railway.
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
    return undefined; // يستخدم النسخة المضمّنة في المكتبة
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
      browser: ["Store Notifier", "Chrome", "1.0"],
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    sock = nextSocket;

    nextSocket.ev.on("creds.update", saveCreds);
    nextSocket.ev.on("connection.update", async (u) => {
      if (myGeneration !== generation) return;
      const { connection, lastDisconnect, qr } = u;
      if (qr) {
        lastQr = await qrcode.toDataURL(qr);
        connected = false;
      }
      if (connection === "open") {
        connected = true;
        lastQr = "";
        startupError = "";
        console.log("WhatsApp connected ✅");
      }
      if (connection === "close") {
        connected = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        console.log("connection closed", code);
        if (code === DisconnectReason.loggedOut) {
          // خرج من الأجهزة المرتبطة: نحذف الجلسة ونولّد QR جديد تلقائياً
          await rm(dir, { recursive: true, force: true }).catch(() => {});
          AUTH_DIR = "";
        }
        reconnectTimer = setTimeout(() => start().catch(() => {}), 5000);
      }
    });
  })();
  try {
    await starting;
  } catch (error) {
    startupError = error?.message || String(error);
    connected = false;
    console.error("start failed", error);
    // إعادة المحاولة تلقائياً بدل التوقف
    retryTimer = setTimeout(() => start().catch(() => {}), 15000);
    throw error;
  } finally {
    starting = null;
  }
}
start().catch(() => {});

/* ---------- إبقاء السيرفر مستيقظاً على خطة Railway المجانية ---------- */
// Railway يضبط RENDER_EXTERNAL_URL تلقائياً — لا تحتاج لإضافته.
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
    sessionFolder: AUTH_DIR || undefined,
    persistentAuth: AUTH_DIR.startsWith("/data/"),
    passwordProtected: !!PASSWORD,
  });
});

app.get("/qr", guard, (_req, res) => res.json({ qr: lastQr || null, connected }));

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
  connected = false;
  lastQr = "";
  start().catch(() => {});
  res.json({ ok: true, message: "connection reinitialized; saved session preserved" });
});

app.listen(PORT, () => console.log("listening on " + PORT));
