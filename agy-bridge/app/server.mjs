#!/usr/bin/env node
/**
 * agy-assist-bridge: Local HTTP bridge connecting Home Assistant Assist
 * to the running Antigravity Desktop language server (ConversationService).
 *
 * Zero external dependencies (Node.js >= 18).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const HOME = os.homedir();
const DEFAULT_CONFIG_PATH = path.join(HOME, ".agy-assist-bridge.json");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DESKTOP_MODELS = new Set(["flash_lite", "flash", "pro"]);
const VALID_BACKENDS = new Set(["auto", "desktop", "cli"]);

function resolveCliExe() {
  if (process.env.AGY_CLI_EXE) return process.env.AGY_CLI_EXE;
  if (process.platform === "win32") return "agy.exe";
  const candidates = [
    path.join(HOME, ".local", "bin", "agy"),
    path.join(HOME, ".antigravity", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
  return candidates.find((p) => fs.existsSync(p)) || "agy";
}

function resolveLsExe() {
  if (process.env.AGY_DESKTOP_LS_EXE) return process.env.AGY_DESKTOP_LS_EXE;
  if (process.platform === "darwin") {
    const macCandidates = [
      "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
      "/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm",
      "/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos",
    ];
    return macCandidates.find((p) => fs.existsSync(p)) || macCandidates[0];
  }
  if (process.platform === "linux") {
    return "/usr/share/antigravity/resources/bin/language_server";
  }
  return path.join(HOME, "AppData", "Local", "Programs", "antigravity", "resources", "bin", "language_server.exe");
}

const AGY_CLI_EXE = resolveCliExe();

let cachedCliModels = null;
let cachedCliModelsAt = 0;
let cachedUsage = null;
let cachedUsageAt = 0;

function parseArgs(argv) {
  const args = { resetToken: false, port: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--reset-token") args.resetToken = true;
    if (argv[i] === "--port" && argv[i + 1]) {
      args.port = Number(argv[++i]);
    }
  }
  return args;
}

function generateToken() {
  return crypto.randomBytes(24).toString("base64url");
}

function getLanIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const iface of nets[name] || []) {
      if (iface.family === "IPv4" && !iface.internal) {
        return iface.address;
      }
    }
  }
  return "127.0.0.1";
}

function loadOrCreateConfig(cliArgs) {
  const cfgPath = process.env.AGY_BRIDGE_CONFIG || DEFAULT_CONFIG_PATH;
  let fileCfg = {};
  let dirty = false;

  if (fs.existsSync(cfgPath)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    } catch (err) {
      console.error(`[bridge] Failed to parse ${cfgPath}: ${err.message}`);
    }
  } else {
    dirty = true;
  }

  if (cliArgs.resetToken || !fileCfg.token || fileCfg.token === "change-me-to-a-long-random-secret") {
    fileCfg.token = generateToken();
    dirty = true;
  }
  if (!fileCfg.port) {
    fileCfg.port = 8766;
    dirty = true;
  }
  if (!fileCfg.host) {
    fileCfg.host = "0.0.0.0";
    dirty = true;
  }
  if (!fileCfg.defaultModel) {
    fileCfg.defaultModel = "default";
    dirty = true;
  }

  if (dirty) {
    try {
      fs.writeFileSync(cfgPath, JSON.stringify(fileCfg, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch (err) {
      console.error(`[bridge] Warning: could not save ${cfgPath}: ${err.message}`);
    }
  }

  const port = Number(cliArgs.port || process.env.AGY_BRIDGE_PORT || fileCfg.port || 8766);
  const host = process.env.AGY_BRIDGE_HOST || fileCfg.host || "0.0.0.0";
  const token = String(process.env.AGY_BRIDGE_TOKEN || fileCfg.token || "").trim();
  const defaultModel = String(process.env.AGY_BRIDGE_MODEL || fileCfg.defaultModel || "default").trim();
  const defaultBackend = VALID_BACKENDS.has(process.env.AGY_BRIDGE_BACKEND || fileCfg.defaultBackend)
    ? (process.env.AGY_BRIDGE_BACKEND || fileCfg.defaultBackend)
    : "auto";
  const sessions = (fileCfg.sessions && typeof fileCfg.sessions === "object") ? fileCfg.sessions : {};

  return { cfgPath, port, host, token, defaultModel, defaultBackend, sessions };
}

const CLI_ARGS = parseArgs(process.argv.slice(2));
const CONFIG = loadOrCreateConfig(CLI_ARGS);

function savePersistentSession(key, agyId) {
  CONFIG.sessions[key] = agyId;
  try {
    const raw = fs.existsSync(CONFIG.cfgPath)
      ? JSON.parse(fs.readFileSync(CONFIG.cfgPath, "utf8"))
      : {};
    raw.sessions = CONFIG.sessions;
    fs.writeFileSync(CONFIG.cfgPath, JSON.stringify(raw, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch (err) {
    console.error(`[bridge] Warning: could not persist session: ${err.message}`);
  }
}

const ENV_PATH = process.env.AGY_DESKTOP_ENV || "";
const BRAIN_DIR =
  process.env.AGY_DESKTOP_BRAIN || path.join(HOME, ".gemini", "antigravity", "brain");
const DAEMON_DIR =
  process.env.AGY_DESKTOP_DAEMON || path.join(HOME, ".gemini", "antigravity", "daemon");
const LS_EXE = resolveLsExe();

// Optional in-memory HA conversation_id -> AGY conversation UUID map when reuse_conversation is enabled.
const sessionMap = new Map();

function loadEnvFallback() {
  if (!ENV_PATH) throw new Error("AGY_DESKTOP_ENV is not set");
  const raw = JSON.parse(fs.readFileSync(ENV_PATH, "utf8"));
  const address = raw.ANTIGRAVITY_LS_ADDRESS;
  const token = raw.ANTIGRAVITY_CSRF_TOKEN;
  if (!address || !token) {
    throw new Error("env.json is missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN");
  }
  return { address, token };
}

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: "127.0.0.1", port, timeout: 500 });
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("timeout", () => { s.destroy(); resolve(false); });
    s.once("error", () => resolve(false));
  });
}

async function candidates() {
  const out = [];
  try {
    const files = fs.readdirSync(DAEMON_DIR)
      .filter((f) => /^hub_.*\.json$/.test(f))
      .map((f) => ({ f, t: fs.statSync(path.join(DAEMON_DIR, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of files) {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(DAEMON_DIR, f), "utf8"));
        const port = Number(d.httpPort || 0);
        const token = String(d.csrfToken || "").trim();
        if (port && token && (await portOpen(port))) {
          out.push({ address: `localhost:${port}`, token, source: "daemon" });
        }
      } catch { /* skip unreadable hub file */ }
    }
  } catch { /* no daemon dir */ }
  try {
    out.push({ ...loadEnvFallback(), source: "env.json" });
  } catch { /* no env.json */ }
  return out;
}

async function rpc(method, body = {}) {
  const cands = await candidates();
  if (!cands.length) {
    throw new Error("Antigravity Desktop is not reachable (no live daemon hub file).");
  }
  let lastErr;
  for (const { address, token, source } of cands) {
    let res;
    try {
      res = await fetch(`http://${address}/product.v1.ConversationService/${method}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": token,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
    } catch (e) {
      lastErr = new Error(`Cannot reach Antigravity at ${address} via ${source} (${e.cause?.code || e.message})`);
      continue;
    }
    const text = await res.text();
    if ([401, 403, 404].includes(res.status)) {
      lastErr = new Error(`${method} rejected via ${source}: HTTP ${res.status} ${text.slice(0, 200)}`);
      continue;
    }
    if (!res.ok) {
      throw new Error(`${method} failed: HTTP ${res.status} ${text.slice(0, 300)}`);
    }
    return text ? JSON.parse(text) : {};
  }
  throw lastErr;
}

function runLs(args, env) {
  return new Promise((resolve) => {
    const p = spawn(LS_EXE, args, { env, windowsHide: true });
    let out = "";
    let err = "";
    const timer = setTimeout(() => p.kill(), 30000);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out, err: String(e.message) }); });
    p.on("close", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

async function sendToConversation(conversationId, message) {
  const cands = await candidates();
  if (!cands.length) throw new Error("Antigravity Desktop is not reachable.");
  let last = "";
  for (const c of cands) {
    const env = { ...process.env, ANTIGRAVITY_LS_ADDRESS: c.address, ANTIGRAVITY_CSRF_TOKEN: c.token };
    const r = await runLs(["agentapi", "send-message", conversationId, message], env);
    const clean = (s) => String(s).split(c.token).join("<redacted>").trim();
    if (r.code === 0 && !/"error"/i.test(r.out)) {
      return { via: c.source, output: clean(r.out).slice(0, 500) };
    }
    last = `via ${c.source}: code=${r.code} stdout=${clean(r.out).slice(0, 300)} stderr=${clean(r.err).slice(0, 300)}`;
  }
  throw new Error(`send-message failed (${last})`);
}

function transcriptRows(conversationId) {
  const file = path.join(BRAIN_DIR, conversationId, ".system_generated", "logs", "transcript.jsonl");
  if (!fs.existsSync(file)) return null;
  const rows = [];
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      rows.push({ step: Number(o.step_index), type: o.type, content: (o.content || "").trim() });
    } catch { /* skip malformed line */ }
  }
  return rows;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeAssistTitle(text) {
  const singleLine = String(text || "").replace(/\s+/g, " ").trim();
  const snippet = singleLine.length > 48 ? `${singleLine.slice(0, 45)}...` : singleLine;
  return snippet ? `Assist: ${snippet}` : "Assist: New Request";
}

function formatAssistPrompt(payload) {
  const meta = [];
  if (payload.language) meta.push(`language=${payload.language}`);
  if (payload.area_name) meta.push(`area=${payload.area_name}`);
  if (payload.device_id) meta.push(`device=${payload.device_id}`);
  const header = meta.length
    ? `[Home Assistant Assist (${meta.join(", ")})]`
    : "[Home Assistant Assist]";
  return `${header}\nReply concisely in plain spoken-friendly text unless detailed formatting is requested.\n\nUser: ${payload.text}`;
}

async function waitForReply(conversationId, baselineStep, timeoutSeconds) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let idleStreak = 0;
  let replies = [];
  while (Date.now() < deadline) {
    await sleep(1500);
    const rows = transcriptRows(conversationId) || [];
    replies = rows.filter((r) => r.step > baselineStep && r.type === "PLANNER_RESPONSE" && r.content);
    let state = "";
    try {
      const r = await rpc("GetConversation", { conversationId });
      state = (r.conversation || r).state?.runState || "";
    } catch { /* transient; retry */ }
    idleStreak = replies.length && state === "RUN_STATE_IDLE" ? idleStreak + 1 : 0;
    if (idleStreak >= 2) break;
  }
  return {
    finished: idleStreak >= 2,
    timedOut: idleStreak < 2,
    reply: replies.map((r) => r.content).join("\n\n").trim(),
  };
}

function runCliProcess(args, timeoutMs) {
  return new Promise((resolve) => {
    const p = spawn(AGY_CLI_EXE, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => p.kill(), timeoutMs);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out, err: String(e.message) }); });
    p.on("close", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

async function getCliModels() {
  if (cachedCliModels && Date.now() - cachedCliModelsAt < 300000) {
    return cachedCliModels;
  }
  const r = await runCliProcess(["-p", "x", "--model", "__list__"], 5000);
  const text = `${r.out}\n${r.err}`;
  const models = [];
  let inList = false;
  for (const line of text.split(/\r?\n/)) {
    if (/Available models:/i.test(line)) {
      inList = true;
      continue;
    }
    if (inList) {
      const m = line.trim();
      if (m) models.push(m);
    }
  }
  cachedCliModels = models;
  cachedCliModelsAt = Date.now();
  return models;
}

async function getAvailableModels() {
  const models = ["default"];
  if (CONFIG.defaultBackend !== "cli") {
    for (const m of DESKTOP_MODELS) models.push(m);
  }
  const cliModels = await getCliModels();
  for (const m of cliModels) {
    if (!models.includes(m)) models.push(m);
  }
  return models;
}

async function handleCliAssist(payload, model, timeoutSeconds, reuse, reuseKey) {
  const prompt = formatAssistPrompt(payload);
  const cliKey = `cli:${reuseKey}`;
  const existingId = reuse ? (sessionMap.get(cliKey) || CONFIG.sessions[cliKey] || null) : null;

  const args = ["-p", prompt, "--mode", "auto", "--output-format", "json", "--print-timeout", `${timeoutSeconds}s`];
  if (model && model !== "default" && !DESKTOP_MODELS.has(model)) {
    args.push("--model", model);
  }
  if (existingId) {
    args.push("--resume", existingId);
  }

  const r = await runCliProcess(args, (timeoutSeconds + 10) * 1000);
  if (r.code !== 0 && !r.out.trim()) {
    throw new Error(`agy CLI failed (code=${r.code}): ${r.err.trim().slice(0, 300)}`);
  }

  let reply = r.out.trim();
  let cliConvId = existingId || null;
  try {
    const parsed = JSON.parse(reply);
    reply = String(parsed.result || parsed.response || parsed.text || parsed.content || reply).trim();
    if (parsed.conversation_id || parsed.conversationId || parsed.session_id) {
      cliConvId = String(parsed.conversation_id || parsed.conversationId || parsed.session_id);
    }
  } catch { /* fallback to raw stdout text */ }

  if (reuse && cliConvId) {
    sessionMap.set(cliKey, cliConvId);
    savePersistentSession(cliKey, cliConvId);
  }

  return {
    reply: reply || "Antigravity CLI did not return a response.",
    agy_conversation_id: cliConvId,
    backend: "cli",
    model,
    finished: true,
    timed_out: false,
  };
}

async function handleAssist(payload) {
  const text = String(payload.text || "").trim();
  if (!text) {
    const err = new Error("Missing 'text' in request body.");
    err.statusCode = 400;
    throw err;
  }

  const model = String(payload.model || CONFIG.defaultModel || "default").trim();
  const requestedBackend = VALID_BACKENDS.has(payload.backend) ? payload.backend : CONFIG.defaultBackend;
  const timeoutSeconds = Math.min(Math.max(Number(payload.timeout_seconds) || 90, 5), 300);
  const reuse = Boolean(payload.reuse_conversation);
  const reuseKey = payload.profile_id ? `profile:${payload.profile_id}` : "default";

  let useBackend = requestedBackend;
  if (useBackend === "auto") {
    const cands = await candidates();
    useBackend = cands.length > 0 ? "desktop" : "cli";
  }

  if (useBackend === "cli") {
    return await handleCliAssist(payload, model, timeoutSeconds, reuse, reuseKey);
  }

  const prompt = formatAssistPrompt(payload);

  let agyId = reuse ? (sessionMap.get(reuseKey) || CONFIG.sessions[reuseKey] || null) : null;
  let title = "";
  let baseline = -1;

  if (agyId && UUID_RE.test(agyId)) {
    const before = transcriptRows(agyId);
    if (before) {
      baseline = before.reduce((m, r) => (Number.isFinite(r.step) && r.step > m ? r.step : m), -1);
      await sendToConversation(agyId, prompt);
    } else {
      agyId = null;
    }
  }

  if (!agyId) {
    title = reuse
      ? `Assist: ${String(payload.profile_name || "Home Assistant").trim()}`
      : makeAssistTitle(text);
    const createBody = {
      title,
      tags: ["ha-assist"],
      prompt: [{ text: prompt }],
    };
    if (DESKTOP_MODELS.has(model)) {
      createBody.model = model;
    }
    const created = await rpc("CreateConversation", createBody);
    const conv = created.conversation || created;
    agyId = conv.id;
    if (reuse && agyId) {
      sessionMap.set(reuseKey, agyId);
      savePersistentSession(reuseKey, agyId);
    }
  }

  const result = await waitForReply(agyId, baseline, timeoutSeconds);
  return {
    reply: result.reply || (result.timedOut ? "Timed out waiting for Antigravity Desktop." : ""),
    agy_conversation_id: agyId,
    title: title || undefined,
    backend: "desktop",
    model,
    finished: result.finished,
    timed_out: result.timedOut,
  };
}

function isAuthorized(req) {
  if (!CONFIG.token) return false;
  const header = String(req.headers.authorization || "");
  if (!header.startsWith("Bearer ")) return false;
  const provided = Buffer.from(header.slice(7).trim(), "utf8");
  const expected = Buffer.from(CONFIG.token, "utf8");
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        const err = new Error("Payload too large");
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        const err = new Error("Invalid JSON body");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

async function handleGenerateImage(payload) {
  const instructions = String(payload.instructions || payload.text || "").trim();
  if (!instructions) {
    const err = new Error("Missing 'instructions' in request body.");
    err.statusCode = 400;
    throw err;
  }

  const outFile = path.join(os.tmpdir(), `agy-assist-img-${crypto.randomUUID()}.png`);
  const imgPrompt =
    `Use your image-generator tool (or generate an image) for this request and save or copy the resulting PNG file to: ${outFile}\n` +
    `Reply ONLY with the saved file path.\n\nRequest: ${instructions}`;

  const out = await handleAssist({
    ...payload,
    text: imgPrompt,
    reuse_conversation: false,
  });

  let imgPath = fs.existsSync(outFile) ? outFile : null;
  if (!imgPath && out.reply) {
    const match = out.reply.match(/([A-Za-z]:\\[^\s"'`]+\.(?:png|jpe?g|webp)|\/[^\s"'`]+\.(?:png|jpe?g|webp))/i);
    if (match && fs.existsSync(match[1])) {
      imgPath = match[1];
    }
  }
  if (!imgPath && out.agy_conversation_id) {
    const brainConvDir = path.join(BRAIN_DIR, out.agy_conversation_id);
    if (fs.existsSync(brainConvDir)) {
      const imgs = fs.readdirSync(brainConvDir)
        .filter((f) => /\.(?:png|jpe?g|webp)$/i.test(f))
        .map((f) => ({ p: path.join(brainConvDir, f), t: fs.statSync(path.join(brainConvDir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      if (imgs.length) imgPath = imgs[0].p;
    }
  }

  if (!imgPath) {
    const err = new Error("Antigravity did not produce an image file.");
    err.statusCode = 502;
    throw err;
  }

  const bytes = fs.readFileSync(imgPath);
  const ext = path.extname(imgPath).toLowerCase();
  const mimeType = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : "image/png";
  if (imgPath === outFile) {
    try { fs.unlinkSync(outFile); } catch { /* ignore cleanup error */ }
  }

  return {
    ok: true,
    image_base64: bytes.toString("base64"),
    mime_type: mimeType,
    backend: out.backend,
    model: out.model,
  };
}

async function getQuotaUsage(refresh = false) {
  if (!refresh && cachedUsage && Date.now() - cachedUsageAt < 300000) {
    return { ...cachedUsage, cached: true };
  }
  const r = await runCliProcess(["usage", "--json"], 10000);
  if (r.code !== 0 && !r.out.trim()) {
    throw new Error(`agy usage failed (code=${r.code}): ${r.err.trim().slice(0, 200)}`);
  }
  const raw = JSON.parse(r.out.trim());
  const groups = raw?.command?.data?.groups || [];
  const buckets = {};
  for (const g of groups) {
    for (const b of g.buckets || []) {
      const id = String(b.id || "");
      if (!id) continue;
      const frac = Number(b.remaining_fraction);
      buckets[id] = {
        id,
        group: g.name,
        name: b.name,
        window: b.window,
        remaining_percent: Number.isFinite(frac) ? Math.round(frac * 1000) / 10 : null,
        reset_time: b.reset_time || null,
        description: b.description || null,
      };
    }
  }
  const out = { ok: true, cached: false, buckets };
  cachedUsage = out;
  cachedUsageAt = Date.now();
  return out;
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || "").split("?")[0];

  if (req.method === "GET" && urlPath === "/health") {
    const cands = await candidates();
    return sendJson(res, 200, {
      ok: true,
      antigravity_running: cands.length > 0,
      default_model: CONFIG.defaultModel,
    });
  }

  if (!isAuthorized(req)) {
    return sendJson(res, 401, { error: "Unauthorized" });
  }

  if (req.method === "GET" && urlPath === "/v1/ping") {
    const [cands, models] = await Promise.all([candidates(), getAvailableModels()]);
    return sendJson(res, 200, {
      ok: true,
      antigravity_running: cands.length > 0,
      default_model: CONFIG.defaultModel,
      models,
    });
  }

  if (req.method === "GET" && urlPath === "/v1/models") {
    const models = await getAvailableModels();
    return sendJson(res, 200, { models });
  }

  if (req.method === "GET" && urlPath === "/v1/usage") {
    try {
      const refresh = (req.url || "").includes("refresh=true");
      const usage = await getQuotaUsage(refresh);
      return sendJson(res, 200, usage);
    } catch (err) {
      return sendJson(res, 502, { ok: false, error: err.message });
    }
  }

  if (req.method === "POST" && urlPath === "/v1/assist") {
    try {
      const payload = await readJsonBody(req);
      const out = await handleAssist(payload);
      return sendJson(res, 200, out);
    } catch (err) {
      const status = err.statusCode || 502;
      return sendJson(res, status, { error: err.message });
    }
  }

  if (req.method === "POST" && urlPath === "/v1/generate-image") {
    try {
      const payload = await readJsonBody(req);
      const out = await handleGenerateImage(payload);
      return sendJson(res, 200, out);
    } catch (err) {
      const status = err.statusCode || 502;
      return sendJson(res, status, { error: err.message });
    }
  }

  return sendJson(res, 404, { error: "Not found" });
});

server.listen(CONFIG.port, CONFIG.host, () => {
  const lanIp = getLanIp();
  console.log("==================================================");
  console.log(" Antigravity Assist Bridge is running");
  console.log(` Bridge URL : http://${lanIp}:${CONFIG.port}`);
  console.log(` Token      : ${CONFIG.token}`);
  console.log(` Config     : ${CONFIG.cfgPath}`);
  console.log("==================================================");
});
