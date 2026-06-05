import { createServer } from "node:http";
import { Socket } from "node:net";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, createReadStream, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { networkInterfaces } from "node:os";
import { DatabaseSync } from "node:sqlite";
import QRCode from "qrcode";
import { WebSocketServer } from "ws";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const distDir = join(rootDir, "dist");
const dataDir = join(rootDir, "data");
const port = Number(process.env.PORT || 4173);
const host = "0.0.0.0";
const startedAt = new Date().toISOString();
const isProduction = process.env.NODE_ENV === "production" || process.argv.includes("--production");
let cachedIperf3Path = null;
let iperfServerProcess = null;
let iperfServerPort = 5201;
let activeIperfRun = null;

mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(join(dataDir, "network-tests.sqlite"));

db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS test_sessions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    device_name TEXT NOT NULL,
    client_ip TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    config TEXT NOT NULL,
    summary TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS metric_samples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    latency_ms REAL,
    jitter_ms REAL,
    download_mbps REAL,
    upload_mbps REAL,
    error_rate REAL,
    disconnected INTEGER NOT NULL DEFAULT 0,
    event TEXT,
    FOREIGN KEY (session_id) REFERENCES test_sessions(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS roaming_markers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    label TEXT NOT NULL,
    note TEXT,
    FOREIGN KEY (session_id) REFERENCES test_sessions(id) ON DELETE CASCADE
  );
`);

const insertSession = db.prepare(`
  INSERT OR REPLACE INTO test_sessions
  (id, name, type, device_name, client_ip, started_at, ended_at, duration_ms, config, summary)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const insertSample = db.prepare(`
  INSERT INTO metric_samples
  (session_id, at_ms, latency_ms, jitter_ms, download_mbps, upload_mbps, error_rate, disconnected, event)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const insertMarker = db.prepare(`
  INSERT INTO roaming_markers (session_id, at_ms, label, note)
  VALUES (?, ?, ?, ?)
`);

function getLanAddresses() {
  const entries = [];
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    for (const addr of addrs || []) {
      if (addr.family === "IPv4" && !addr.internal) {
        const profile = classifyAddress(name, addr.address);
        entries.push({
          name,
          address: addr.address,
          url: `http://${addr.address}:${port}`,
          kind: profile.kind,
          warning: profile.warning,
          score: profile.score
        });
      }
    }
  }
  return entries.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, "zh-CN"));
}

function classifyAddress(name, address) {
  const lowerName = name.toLowerCase();
  const isPrivate =
    address.startsWith("10.") ||
    address.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(address);
  const isBenchmark = /^198\.(18|19)\./.test(address);
  const isLinkLocal = address.startsWith("169.254.");
  const isVirtual = /(clash|wsl|vethernet|hyper-v|virtual|vmware|docker|tailscale|zerotier|vpn|tun|tap)/i.test(name);
  const isWired = lowerName.includes("ethernet") || lowerName === "lan" || name.includes("\u4ee5\u592a") || name.includes("\u6709\u7ebf");
  const isWifi = /(wlan|wi-?fi)/i.test(name) || name.includes("\u65e0\u7ebf");

  let score = 0;
  if (isPrivate) score += 100;
  if (isWired) score += 30;
  if (isWifi) score += 20;
  if (isVirtual) score -= 120;
  if (isBenchmark) score -= 140;
  if (isLinkLocal) score -= 100;

  if (isBenchmark || lowerName.includes("clash")) {
    return {
      score,
      kind: "virtual",
      warning: "虚拟/代理网卡地址，不适合评估物理内网链路"
    };
  }
  if (isVirtual || isLinkLocal) {
    return {
      score,
      kind: "virtual",
      warning: "虚拟或系统内部网卡地址，不建议用于测速"
    };
  }
  return {
    score,
    kind: isWired ? "wired" : isWifi ? "wifi" : "lan",
    warning: ""
  };
}

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const value = raw || req.socket.remoteAddress || "";
  return value.replace(/^::ffff:/, "");
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function sendText(res, status, body, contentType = "text/plain; charset=utf-8", extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString("utf8");
  return body ? JSON.parse(body) : {};
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function findExecutableInTree(baseDir, depth = 2) {
  if (!baseDir || !existsSync(baseDir) || depth < 0) return null;
  try {
    for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
      const fullPath = join(baseDir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === "iperf3.exe") {
        return fullPath;
      }
      if (entry.isDirectory()) {
        const found = findExecutableInTree(fullPath, depth - 1);
        if (found) return found;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function getIperfCommand() {
  if (process.env.IPERF3_PATH) return process.env.IPERF3_PATH;
  if (cachedIperf3Path && existsSync(cachedIperf3Path)) return cachedIperf3Path;

  const candidates = [
    "/opt/homebrew/bin/iperf3",
    "/usr/local/bin/iperf3",
    "/opt/local/bin/iperf3",
    "/usr/bin/iperf3",
    join(process.env.ProgramData || "C:\\ProgramData", "chocolatey", "bin", "iperf3.exe"),
    join(process.env.ProgramData || "C:\\ProgramData", "chocolatey", "lib", "iperf3", "tools", "iperf3.exe"),
    join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Packages"),
    join(process.env.ProgramFiles || "C:\\Program Files", "iperf3", "iperf3.exe"),
    join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "iperf3", "iperf3.exe")
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate.toLowerCase().endsWith("packages")) {
      const found = findExecutableInTree(candidate, 3);
      if (found) {
        cachedIperf3Path = found;
        return found;
      }
    } else if (existsSync(candidate)) {
      cachedIperf3Path = candidate;
      return candidate;
    }
  }

  return "iperf3";
}

function isTcpPortOpen(portValue, hostValue = "127.0.0.1") {
  return new Promise((resolvePort) => {
    const socket = new Socket();
    const done = (open) => {
      socket.removeAllListeners();
      socket.destroy();
      resolvePort(open);
    };
    socket.setTimeout(500);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
    socket.connect(portValue, hostValue);
  });
}

function runProcess(command, args, options = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const { timeoutMs = 0, ...spawnOptions } = options;
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...spawnOptions
    });
    let stdout = "";
    let stderr = "";
    let finished = false;

    const timeout = timeoutMs
      ? setTimeout(() => {
          if (!finished) {
            child.kill("SIGTERM");
            rejectRun(new Error(`process_timeout:${timeoutMs}`));
          }
        }, timeoutMs)
      : null;

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      if (timeout) clearTimeout(timeout);
      finished = true;
      rejectRun(error);
    });
    child.on("close", (code) => {
      if (timeout) clearTimeout(timeout);
      finished = true;
      resolveRun({ code, stdout, stderr });
    });
  });
}

async function getIperfStatus() {
  const iperfCommand = getIperfCommand();
  const serverPortOpen = await isTcpPortOpen(iperfServerPort);
  try {
    const result = await runProcess(iperfCommand, ["--version"], { timeoutMs: 3000 });
    const firstLine = (result.stdout || result.stderr).split(/\r?\n/).find(Boolean) || "";
    return {
      available: result.code === 0,
      path: iperfCommand,
      version: firstLine,
      serverRunning: Boolean(iperfServerProcess) || serverPortOpen,
      serverManaged: Boolean(iperfServerProcess),
      serverPort: iperfServerPort,
      addresses: getLanAddresses()
    };
  } catch (error) {
    return {
      available: false,
      path: iperfCommand,
      version: "",
      serverRunning: Boolean(iperfServerProcess) || serverPortOpen,
      serverManaged: Boolean(iperfServerProcess),
      serverPort: iperfServerPort,
      addresses: getLanAddresses(),
      error: error.code === "ENOENT" ? "iperf3_not_found" : error.message
    };
  }
}

async function startIperfServer(portValue) {
  if (iperfServerProcess) {
    return { running: true, port: iperfServerPort, alreadyRunning: true };
  }
  const nextPort = Math.round(clampNumber(portValue, 1024, 65535, 5201));
  if (await isTcpPortOpen(nextPort)) {
    iperfServerPort = nextPort;
    return { running: true, port: nextPort, alreadyRunning: true, external: true };
  }
  const child = spawn(getIperfCommand(), ["-s", "-p", String(nextPort)], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  iperfServerProcess = child;
  iperfServerPort = nextPort;
  child.on("exit", () => {
    if (iperfServerProcess === child) {
      iperfServerProcess = null;
    }
  });
  child.on("error", () => {
    if (iperfServerProcess === child) {
      iperfServerProcess = null;
    }
  });
  return { running: true, port: nextPort, alreadyRunning: false };
}

function stopIperfServer() {
  if (!iperfServerProcess) {
    return { running: false, stopped: false };
  }
  const child = iperfServerProcess;
  iperfServerProcess = null;
  child.kill("SIGTERM");
  return { running: false, stopped: true };
}

function toMbps(bitsPerSecond) {
  const n = Number(bitsPerSecond);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n / 1_000_000) * 100) / 100;
}

function preferReceiverMbps(receiver, sender) {
  const receiverMbps = toMbps(receiver?.bits_per_second);
  return receiverMbps || toMbps(sender?.bits_per_second);
}

function isSelfTargetHost(targetHost) {
  const normalized = String(targetHost || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalized) return false;
  if (["localhost", "127.0.0.1", "::1", "0.0.0.0"].includes(normalized)) return true;
  return getLanAddresses().some((entry) => entry.address.toLowerCase() === normalized);
}

function parseIperfResult(raw, direction) {
  const data = JSON.parse(raw);
  const end = data.end || {};
  const sumSent = end.sum_sent || {};
  const sumReceived = end.sum_received || {};
  const reverseSumSent = end.sum_sent_bidir_reverse || {};
  const reverseSumReceived = end.sum_received_bidir_reverse || {};
  const intervals = Array.isArray(data.intervals) ? data.intervals : [];
  const intervalSamples = intervals.map((interval, index) => {
    const sum = interval.sum || {};
    const reverseSum = interval.sum_bidir_reverse || {};
    const endSeconds = Number(sum.end ?? reverseSum.end ?? index + 1);
    let downloadMbps = 0;
    let uploadMbps = 0;

    if (direction === "download") {
      downloadMbps = toMbps(sum.bits_per_second);
    } else if (direction === "upload") {
      uploadMbps = toMbps(sum.bits_per_second);
    } else {
      uploadMbps = toMbps(sum.bits_per_second);
      downloadMbps = toMbps(reverseSum.bits_per_second);
    }

    return {
      atMs: Math.round(endSeconds * 1000),
      downloadMbps,
      uploadMbps,
      latencyMs: null,
      jitterMs: null,
      errorRate: 0,
      disconnected: false
    };
  });

  let uploadMbps = 0;
  let downloadMbps = 0;
  if (direction === "download") {
    downloadMbps = preferReceiverMbps(sumReceived, sumSent);
  } else if (direction === "upload") {
    uploadMbps = preferReceiverMbps(sumReceived, sumSent);
  } else {
    uploadMbps = preferReceiverMbps(sumReceived, sumSent);
    downloadMbps = preferReceiverMbps(reverseSumReceived, reverseSumSent);
  }

  return {
    raw: data,
    summary: {
      uploadMbps,
      downloadMbps,
      sentMbps: toMbps(sumSent.bits_per_second),
      receivedMbps: toMbps(sumReceived.bits_per_second),
      retransmits: Number(sumSent.retransmits || 0),
      bytesSent: Number(sumSent.bytes || 0),
      bytesReceived: Number(sumReceived.bytes || 0)
    },
    samples: intervalSamples
  };
}

async function runIperfClient(payload) {
  if (activeIperfRun) {
    const error = new Error("iperf_busy");
    error.statusCode = 409;
    throw error;
  }
  const status = await getIperfStatus();
  if (!status.available) {
    const error = new Error("iperf3_not_found");
    error.statusCode = 404;
    throw error;
  }

  const targetHost = String(payload.targetHost || "").trim();
  if (!/^[a-zA-Z0-9:._-]+$/.test(targetHost)) {
    const error = new Error("invalid_target_host");
    error.statusCode = 400;
    throw error;
  }
  if (isSelfTargetHost(targetHost)) {
    const error = new Error("目标 IP 是服务器本机地址，会变成服务器自测并产生虚高结果；请填写另一台已运行 iperf3 -s 的 PC IP。");
    error.statusCode = 400;
    throw error;
  }

  const portNumber = Math.round(clampNumber(payload.port, 1024, 65535, 5201));
  const durationSec = Math.round(clampNumber(payload.durationSec, 3, 3600, 15));
  const streams = Math.round(clampNumber(payload.streams, 1, 64, 4));
  const direction = ["upload", "download", "bidir"].includes(payload.direction) ? payload.direction : "download";
  const args = ["-c", targetHost, "-p", String(portNumber), "-t", String(durationSec), "-P", String(streams), "-J"];
  if (direction === "download") args.push("-R");
  if (direction === "bidir") args.push("--bidir");

  const runId = randomUUID();
  activeIperfRun = { id: runId, startedAt: Date.now(), args };
  try {
    const result = await runProcess(getIperfCommand(), args, { timeoutMs: (durationSec + 20) * 1000 });
    if (result.code !== 0) {
      const error = new Error(result.stderr || result.stdout || `iperf3_exit_${result.code}`);
      error.statusCode = 502;
      throw error;
    }
    return {
      id: runId,
      command: `iperf3 ${args.join(" ")}`,
      targetHost,
      port: portNumber,
      durationSec,
      streams,
      direction,
      ...parseIperfResult(result.stdout, direction)
    };
  } finally {
    activeIperfRun = null;
  }
}

async function handleDownload(req, res, url) {
  const bytes = clampNumber(url.searchParams.get("bytes"), 16 * 1024, 1024 * 1024 * 1024, 8 * 1024 * 1024);
  const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, bytes));
  for (let i = 0; i < chunk.length; i += 1) {
    chunk[i] = i % 251;
  }

  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Length": bytes,
    "Cache-Control": "no-store",
    "X-Session-Id": url.searchParams.get("sessionId") || "",
    "X-Stream-Id": url.searchParams.get("streamId") || ""
  });

  let remaining = bytes;
  while (remaining > 0) {
    const slice = remaining >= chunk.length ? chunk : chunk.subarray(0, remaining);
    remaining -= slice.length;
    if (!res.write(slice)) {
      await new Promise((resolveDrain) => res.once("drain", resolveDrain));
    }
  }
  res.end();
}

async function handleUpload(req, res, url) {
  const started = performance.now();
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
  }
  const elapsedMs = Math.max(1, performance.now() - started);
  sendJson(res, 200, {
    sessionId: url.searchParams.get("sessionId") || null,
    streamId: url.searchParams.get("streamId") || null,
    bytes,
    elapsedMs,
    mbps: (bytes * 8) / elapsedMs / 1000
  });
}

function normalizeSessionPayload(payload, req) {
  const now = new Date().toISOString();
  const session = payload.session || {};
  return {
    id: String(session.id || randomUUID()),
    name: String(session.name || "未命名测试").trim().slice(0, 120) || "未命名测试",
    type: String(session.type || "speed"),
    deviceName: String(session.deviceName || "未知设备").trim().slice(0, 120) || "未知设备",
    clientIp: String(session.clientIp || getClientIp(req) || "unknown"),
    startedAt: String(session.startedAt || now),
    endedAt: String(session.endedAt || now),
    durationMs: Math.max(0, Number(session.durationMs || 0)),
    config: session.config || {},
    summary: session.summary || {},
    samples: Array.isArray(payload.samples) ? payload.samples.slice(0, 20000) : [],
    markers: Array.isArray(payload.markers) ? payload.markers.slice(0, 1000) : []
  };
}

function saveSession(payload, req) {
  const data = normalizeSessionPayload(payload, req);
  db.exec("BEGIN");
  try {
    insertSession.run(
      data.id,
      data.name,
      data.type,
      data.deviceName,
      data.clientIp,
      data.startedAt,
      data.endedAt,
      data.durationMs,
      JSON.stringify(data.config),
      JSON.stringify(data.summary)
    );
    db.prepare("DELETE FROM metric_samples WHERE session_id = ?").run(data.id);
    db.prepare("DELETE FROM roaming_markers WHERE session_id = ?").run(data.id);
    for (const sample of data.samples) {
      insertSample.run(
        data.id,
        Math.round(Number(sample.atMs || 0)),
        numberOrNull(sample.latencyMs),
        numberOrNull(sample.jitterMs),
        numberOrNull(sample.downloadMbps),
        numberOrNull(sample.uploadMbps),
        numberOrNull(sample.errorRate),
        sample.disconnected ? 1 : 0,
        sample.event ? String(sample.event).slice(0, 240) : null
      );
    }
    for (const marker of data.markers) {
      insertMarker.run(
        data.id,
        Math.round(Number(marker.atMs || 0)),
        String(marker.label || "标记").slice(0, 120),
        marker.note ? String(marker.note).slice(0, 500) : null
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return data.id;
}

function numberOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseJsonColumn(value, fallback) {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

function loadHistoryList() {
  const rows = db.prepare(`
    SELECT id, name, type, device_name, client_ip, started_at, ended_at, duration_ms, summary, created_at
    FROM test_sessions
    ORDER BY created_at DESC
    LIMIT 200
  `).all();
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    type: row.type,
    deviceName: row.device_name,
    clientIp: row.client_ip,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms,
    summary: parseJsonColumn(row.summary, {}),
    createdAt: row.created_at
  }));
}

function loadHistoryDetail(id) {
  const session = db.prepare(`
    SELECT id, name, type, device_name, client_ip, started_at, ended_at, duration_ms, config, summary, created_at
    FROM test_sessions
    WHERE id = ?
  `).get(id);
  if (!session) return null;
  const samples = db.prepare(`
    SELECT at_ms, latency_ms, jitter_ms, download_mbps, upload_mbps, error_rate, disconnected, event
    FROM metric_samples
    WHERE session_id = ?
    ORDER BY at_ms ASC, id ASC
  `).all(id);
  const markers = db.prepare(`
    SELECT at_ms, label, note
    FROM roaming_markers
    WHERE session_id = ?
    ORDER BY at_ms ASC, id ASC
  `).all(id);
  return {
    session: {
      id: session.id,
      name: session.name,
      type: session.type,
      deviceName: session.device_name,
      clientIp: session.client_ip,
      startedAt: session.started_at,
      endedAt: session.ended_at,
      durationMs: session.duration_ms,
      config: parseJsonColumn(session.config, {}),
      summary: parseJsonColumn(session.summary, {}),
      createdAt: session.created_at
    },
    samples: samples.map((sample) => ({
      atMs: sample.at_ms,
      latencyMs: sample.latency_ms,
      jitterMs: sample.jitter_ms,
      downloadMbps: sample.download_mbps,
      uploadMbps: sample.upload_mbps,
      errorRate: sample.error_rate,
      disconnected: Boolean(sample.disconnected),
      event: sample.event
    })),
    markers: markers.map((marker) => ({
      atMs: marker.at_ms,
      label: marker.label,
      note: marker.note
    }))
  };
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function toCsvValue(value) {
  const text = String(value ?? "");
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

function exportCsv(detail) {
  const rows = [
    ["kind", "name", "type", "atMs", "latencyMs", "jitterMs", "downloadMbps", "uploadMbps", "errorRate", "disconnected", "label", "note"]
  ];
  for (const sample of detail.samples) {
    rows.push([
      "sample",
      detail.session.name,
      detail.session.type,
      sample.atMs,
      sample.latencyMs ?? "",
      sample.jitterMs ?? "",
      sample.downloadMbps ?? "",
      sample.uploadMbps ?? "",
      sample.errorRate ?? "",
      sample.disconnected ? "1" : "0",
      "",
      sample.event ?? ""
    ]);
  }
  for (const marker of detail.markers) {
    rows.push([
      "marker",
      detail.session.name,
      detail.session.type,
      marker.atMs,
      "",
      "",
      "",
      "",
      "",
      "",
      marker.label,
      marker.note ?? ""
    ]);
  }
  return rows.map((row) => row.map(toCsvValue).join(",")).join("\r\n");
}

function exportHtml(detail) {
  const s = detail.session;
  const summary = s.summary || {};
  const sampleRows = detail.samples.slice(-240).map((sample) => `
    <tr>
      <td>${sample.atMs}</td>
      <td>${formatNumber(sample.downloadMbps)}</td>
      <td>${formatNumber(sample.uploadMbps)}</td>
      <td>${formatNumber(sample.latencyMs)}</td>
      <td>${formatNumber(sample.jitterMs)}</td>
      <td>${formatNumber(sample.errorRate)}</td>
      <td>${sample.disconnected ? "是" : "否"}</td>
      <td>${escapeHtml(sample.event || "")}</td>
    </tr>
  `).join("");
  const markerRows = detail.markers.map((marker) => `
    <tr>
      <td>${marker.atMs}</td>
      <td>${escapeHtml(marker.label)}</td>
      <td>${escapeHtml(marker.note || "")}</td>
    </tr>
  `).join("");

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(s.name)} - 内网测试报告</title>
  <style>
    body { margin: 0; font-family: "Microsoft YaHei", "Segoe UI", sans-serif; background: #f5f4ef; color: #1d2528; }
    main { max-width: 1120px; margin: 0 auto; padding: 36px 24px 60px; }
    h1 { font-size: 30px; margin: 0 0 8px; }
    .muted { color: #6b716e; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 14px; margin: 24px 0; }
    .card { background: #fffdf8; border: 1px solid #dad7ca; border-radius: 8px; padding: 16px; }
    .value { font-size: 25px; font-weight: 700; margin-top: 8px; }
    table { width: 100%; border-collapse: collapse; background: #fffdf8; border: 1px solid #dad7ca; margin-top: 14px; }
    th, td { padding: 9px 10px; border-bottom: 1px solid #e8e4d8; text-align: left; font-size: 13px; }
    th { background: #e9eee9; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(s.name)}</h1>
    <p class="muted">${escapeHtml(s.deviceName)} · ${escapeHtml(s.clientIp)} · ${escapeHtml(s.startedAt)} 至 ${escapeHtml(s.endedAt)}</p>
    <section class="grid">
      <div class="card"><div class="muted">下载峰值</div><div class="value">${formatNumber(summary.peakDownloadMbps)} Mbps</div></div>
      <div class="card"><div class="muted">上传峰值</div><div class="value">${formatNumber(summary.peakUploadMbps)} Mbps</div></div>
      <div class="card"><div class="muted">平均延迟</div><div class="value">${formatNumber(summary.avgLatencyMs)} ms</div></div>
      <div class="card"><div class="muted">错误率</div><div class="value">${formatNumber(summary.errorRate)}%</div></div>
      <div class="card"><div class="muted">断连次数</div><div class="value">${summary.disconnectCount ?? 0}</div></div>
      <div class="card"><div class="muted">时长</div><div class="value">${Math.round((s.durationMs || 0) / 1000)} s</div></div>
    </section>
    <h2>采样数据</h2>
    <table>
      <thead><tr><th>ms</th><th>下载 Mbps</th><th>上传 Mbps</th><th>延迟 ms</th><th>抖动 ms</th><th>错误率 %</th><th>断连</th><th>事件</th></tr></thead>
      <tbody>${sampleRows}</tbody>
    </table>
    <h2>漫游标记</h2>
    <table>
      <thead><tr><th>ms</th><th>位置</th><th>备注</th></tr></thead>
      <tbody>${markerRows || "<tr><td colspan=\"3\">无</td></tr>"}</tbody>
    </table>
  </main>
</body>
</html>`;
}

function formatNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0";
  return n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2);
}

async function buildServerInfo() {
  const addresses = getLanAddresses();
  const primaryUrl = addresses[0]?.url || `http://localhost:${port}`;
  const qrSvg = await QRCode.toString(primaryUrl, {
    type: "svg",
    margin: 1,
    width: 168,
    color: {
      dark: "#1d2528",
      light: "#fffdf8"
    }
  });
  return {
    name: "离线内网测速",
    version: "0.1.0",
    port,
    startedAt,
    primaryUrl,
    addresses,
    qrSvg
  };
}

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8"
};

async function serveStatic(req, res, url) {
  const safePath = decodeURIComponent(url.pathname).replace(/^\/+/, "");
  const requested = safePath ? join(distDir, safePath) : join(distDir, "index.html");
  const filePath = existsSync(requested) ? requested : join(distDir, "index.html");
  if (!filePath.startsWith(distDir) || !existsSync(filePath)) {
    sendText(res, 404, "Not found");
    return;
  }
  const type = mimeTypes[extname(filePath)] || "application/octet-stream";
  res.writeHead(200, {
    "Content-Type": type,
    "Cache-Control": type.startsWith("text/html") ? "no-store" : "public, max-age=31536000, immutable"
  });
  createReadStream(filePath).pipe(res);
}

async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/server-info") {
    sendJson(res, 200, await buildServerInfo());
    return true;
  }
  if (req.method === "GET" && url.pathname === "/api/ping") {
    sendJson(res, 200, {
      ok: true,
      nonce: url.searchParams.get("nonce") || "",
      serverTime: Date.now(),
      clientIp: getClientIp(req)
    });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/api/test/download") {
    await handleDownload(req, res, url);
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/test/upload") {
    await handleUpload(req, res, url);
    return true;
  }
  if (req.method === "GET" && url.pathname === "/api/history") {
    sendJson(res, 200, loadHistoryList());
    return true;
  }
  if (req.method === "GET" && url.pathname === "/api/iperf/status") {
    sendJson(res, 200, await getIperfStatus());
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/iperf/server/start") {
    const payload = await readJson(req);
    const status = await getIperfStatus();
    if (!status.available) {
      sendJson(res, 404, { error: "iperf3_not_found", status });
      return true;
    }
    sendJson(res, 200, await startIperfServer(payload.port));
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/iperf/server/stop") {
    sendJson(res, 200, stopIperfServer());
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/iperf/run") {
    const payload = await readJson(req);
    sendJson(res, 200, await runIperfClient(payload));
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/history") {
    const payload = await readJson(req);
    const id = saveSession(payload, req);
    sendJson(res, 201, { id });
    return true;
  }
  const historyMatch = url.pathname.match(/^\/api\/history\/([^/]+)$/);
  if (req.method === "GET" && historyMatch) {
    const detail = loadHistoryDetail(historyMatch[1]);
    if (!detail) sendJson(res, 404, { error: "history_not_found" });
    else sendJson(res, 200, detail);
    return true;
  }
  const exportMatch = url.pathname.match(/^\/api\/export\/([^/]+)$/);
  if (req.method === "GET" && exportMatch) {
    const detail = loadHistoryDetail(exportMatch[1]);
    if (!detail) {
      sendJson(res, 404, { error: "history_not_found" });
      return true;
    }
    const format = (url.searchParams.get("format") || "json").toLowerCase();
    const safeName = detail.session.name.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 80) || "network-test";
    if (format === "html") {
      sendText(res, 200, exportHtml(detail), "text/html; charset=utf-8", {
        "Content-Disposition": `attachment; filename="${safeName}.html"`
      });
    } else if (format === "csv") {
      sendText(res, 200, exportCsv(detail), "text/csv; charset=utf-8", {
        "Content-Disposition": `attachment; filename="${safeName}.csv"`
      });
    } else {
      sendText(res, 200, JSON.stringify(detail, null, 2), "application/json; charset=utf-8", {
        "Content-Disposition": `attachment; filename="${safeName}.json"`
      });
    }
    return true;
  }
  return false;
}

let viteServer = null;
if (!isProduction) {
  const vite = await import("vite");
  viteServer = await vite.createServer({
    root: rootDir,
    server: { middlewareMode: true, hmr: { server: null } },
    appType: "spa"
  });
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
      const handled = await handleApi(req, res, url);
      if (!handled) sendJson(res, 404, { error: "not_found" });
      return;
    }
    if (viteServer) {
      viteServer.middlewares(req, res, () => {
        sendText(res, 404, "Not found");
      });
    } else {
      await serveStatic(req, res, url);
    }
  } catch (error) {
    console.error(error);
    if (!res.headersSent) {
      sendJson(res, error.statusCode || 500, { error: "server_error", message: error.message });
    } else {
      res.end();
    }
  }
});

const wss = new WebSocketServer({ server, path: "/ws" });
const clients = new Map();

function broadcastClientCount() {
  const body = JSON.stringify({
    type: "presence",
    serverTime: Date.now(),
    clients: clients.size
  });
  for (const client of clients.values()) {
    if (client.ws.readyState === client.ws.OPEN) {
      client.ws.send(body);
    }
  }
}

wss.on("connection", (ws, req) => {
  const id = randomUUID();
  clients.set(id, {
    id,
    ws,
    ip: getClientIp(req),
    deviceName: "未命名设备",
    connectedAt: Date.now(),
    lastSample: null
  });
  ws.send(JSON.stringify({
    type: "hello",
    clientId: id,
    clientIp: getClientIp(req),
    serverTime: Date.now()
  }));
  broadcastClientCount();

  ws.on("message", (raw) => {
    try {
      const message = JSON.parse(raw.toString());
      const client = clients.get(id);
      if (!client) return;
      if (message.type === "register") {
        client.deviceName = String(message.deviceName || "未命名设备").slice(0, 120);
        ws.send(JSON.stringify({
          type: "registered",
          clientId: id,
          clientIp: client.ip,
          serverTime: Date.now()
        }));
      } else if (message.type === "sample") {
        client.lastSample = message.sample || null;
        ws.send(JSON.stringify({
          type: "sample-ack",
          sessionId: message.sessionId || null,
          serverTime: Date.now(),
          clientCount: clients.size
        }));
      } else if (message.type === "state") {
        ws.send(JSON.stringify({
          type: "state-ack",
          sessionId: message.sessionId || null,
          state: message.state || "unknown",
          serverTime: Date.now()
        }));
      }
    } catch (error) {
      ws.send(JSON.stringify({
        type: "error",
        message: error.message,
        serverTime: Date.now()
      }));
    }
  });

  ws.on("close", () => {
    clients.delete(id);
    broadcastClientCount();
  });
});

server.listen(port, host, async () => {
  const info = await buildServerInfo();
  console.log(`Offline LAN tester listening on ${info.primaryUrl}`);
  for (const address of info.addresses) {
    console.log(`  ${address.name}: ${address.url}`);
  }
  if (!info.addresses.length) {
    console.log(`  localhost: http://localhost:${port}`);
  }
});

process.on("SIGINT", async () => {
  await viteServer?.close();
  db.close();
  server.close(() => process.exit(0));
});
