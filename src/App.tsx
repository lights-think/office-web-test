import {
  Activity,
  Clock,
  Download,
  Gauge,
  History,
  MapPin,
  Play,
  Plus,
  QrCode,
  Save,
  Server,
  Square,
  Upload,
  Wifi,
  WifiOff
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { HistoryDetail, HistoryItem, IperfResult, IperfStatus, MetricSample, RoamingMarker, ServerInfo, TestSummary, TestType } from "./types";

const MB = 1024 * 1024;
const UPLOAD_CHUNK_BYTES = 64 * 1024;
const MAX_UPLOAD_BODY_BYTES = 512 * 1024;
const MAX_RETAINED_SAMPLES = 3600;
const TEST_LABELS: Record<TestType, string> = {
  speed: "链接速度",
  stress: "极限压测",
  roaming: "漫游测试"
};

type RunState = "idle" | "running" | "completed" | "stopping";
type MobileView = "test" | "metrics" | "history";

interface TestConfig {
  durationSec: number;
  downloadStreams: number;
  uploadStreams: number;
  chunkMb: number;
  maxStreams: number;
  rampEverySec: number;
}

interface IperfConfig {
  targetHost: string;
  port: number;
  durationSec: number;
  streams: number;
  direction: "download" | "upload" | "bidir";
}

interface RunningSession {
  id: string;
  type: TestType;
  deviceName: string;
  clientIp: string;
  startedAt: string;
  endedAt?: string;
  durationMs: number;
  config: TestConfig;
  summary?: TestSummary;
}

interface Counters {
  totalDownloadBytes: number;
  totalUploadBytes: number;
  intervalDownloadBytes: number;
  intervalUploadBytes: number;
  errors: number;
  attempts: number;
  disconnectCount: number;
  wasDisconnected: boolean;
  currentLatency: number | null;
  currentJitter: number | null;
  previousLatency: number | null;
  event: string | undefined;
}

const defaultConfig: Record<TestType, TestConfig> = {
  speed: {
    durationSec: 20,
    downloadStreams: 2,
    uploadStreams: 2,
    chunkMb: 1,
    maxStreams: 2,
    rampEverySec: 5
  },
  stress: {
    durationSec: 120,
    downloadStreams: 2,
    uploadStreams: 2,
    chunkMb: 0.25,
    maxStreams: 32,
    rampEverySec: 5
  },
  roaming: {
    durationSec: 300,
    downloadStreams: 1,
    uploadStreams: 1,
    chunkMb: 0.25,
    maxStreams: 1,
    rampEverySec: 10
  }
};

function App() {
  const [serverInfo, setServerInfo] = useState<ServerInfo | null>(null);
  const [iperfStatus, setIperfStatus] = useState<IperfStatus | null>(null);
  const [iperfConfig, setIperfConfig] = useState<IperfConfig>({
    targetHost: "",
    port: 5201,
    durationSec: 15,
    streams: 4,
    direction: "download"
  });
  const [iperfRunning, setIperfRunning] = useState(false);
  const [iperfResult, setIperfResult] = useState<IperfResult | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [selectedHistory, setSelectedHistory] = useState<HistoryDetail | null>(null);
  const [mode, setMode] = useState<TestType>("speed");
  const [config, setConfig] = useState<TestConfig>(defaultConfig.speed);
  const [deviceName, setDeviceName] = useState(() => localStorage.getItem("lanTesterDeviceName") || guessDeviceName());
  const [clientIp, setClientIp] = useState("未知");
  const [runState, setRunState] = useState<RunState>("idle");
  const [session, setSession] = useState<RunningSession | null>(null);
  const [samples, setSamples] = useState<MetricSample[]>([]);
  const [markers, setMarkers] = useState<RoamingMarker[]>([]);
  const [saveName, setSaveName] = useState("");
  const [markerLabel, setMarkerLabel] = useState("");
  const [markerNote, setMarkerNote] = useState("");
  const [statusLine, setStatusLine] = useState("等待开始测试");
  const [onlineClients, setOnlineClients] = useState(0);
  const [wsReady, setWsReady] = useState(false);
  const [activeStreams, setActiveStreams] = useState(0);
  const [mobileView, setMobileView] = useState<MobileView>("test");

  const wsRef = useRef<WebSocket | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);
  const countersRef = useRef<Counters | null>(null);
  const sessionRef = useRef<RunningSession | null>(null);
  const samplesRef = useRef<MetricSample[]>([]);
  const markersRef = useRef<RoamingMarker[]>([]);
  const activeStreamsRef = useRef(0);
  const sampleClockRef = useRef(0);

  useEffect(() => {
    void refreshServerInfo();
    void refreshHistory();
    void refreshIperfStatus();
  }, []);

  useEffect(() => {
    setConfig(defaultConfig[mode]);
  }, [mode]);

  useEffect(() => {
    localStorage.setItem("lanTesterDeviceName", deviceName);
    wsRef.current?.send(JSON.stringify({ type: "register", deviceName }));
  }, [deviceName]);

  useEffect(() => {
    connectWebSocket();
    return () => {
      wsRef.current?.close();
    };
  }, []);

  const latestSample = samples.at(-1);
  const liveSummary = useMemo(() => computeSummary(samples), [samples]);
  const liveAvailability = useMemo(() => computeAvailability(samples), [samples]);
  const isMobile = useMemo(() => detectMobileDevice(), []);
  const targetIsServerAddress = useMemo(() => isServerAddress(iperfConfig.targetHost, serverInfo), [iperfConfig.targetHost, serverInfo]);
  const elapsedMs = session ? Date.now() - Date.parse(session.startedAt) : 0;
  const canSave = runState === "completed" && session && samples.length > 0;

  async function refreshServerInfo() {
    const res = await fetch("/api/server-info");
    const info = (await res.json()) as ServerInfo;
    setServerInfo(info);
  }

  async function refreshHistory() {
    const res = await fetch("/api/history");
    setHistory((await res.json()) as HistoryItem[]);
  }

  async function refreshIperfStatus() {
    const res = await fetch("/api/iperf/status");
    setIperfStatus((await res.json()) as IperfStatus);
  }

  async function startLocalIperfServer() {
    const res = await fetch("/api/iperf/server/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ port: iperfConfig.port })
    });
    if (!res.ok) {
      setStatusLine("未找到 iperf3，无法启动专业压测服务");
    }
    await refreshIperfStatus();
  }

  async function stopLocalIperfServer() {
    await fetch("/api/iperf/server/stop", { method: "POST" });
    await refreshIperfStatus();
  }

  function connectWebSocket() {
    const protocol = window.location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${protocol}://${window.location.host}/ws`);
    wsRef.current = ws;
    ws.onopen = () => {
      setWsReady(true);
      ws.send(JSON.stringify({ type: "register", deviceName }));
    };
    ws.onclose = () => {
      setWsReady(false);
      setTimeout(connectWebSocket, 1800);
    };
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.clientIp) setClientIp(message.clientIp);
      if (message.clients) setOnlineClients(message.clients);
    };
  }

  function createReusableChunk(bytes = UPLOAD_CHUNK_BYTES) {
    const payload = new Uint8Array(bytes);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = i % 253;
    }
    return payload;
  }

  function createUploadBlob(totalBytes: number, chunk: Uint8Array) {
    const parts: BlobPart[] = [];
    let remaining = totalBytes;
    while (remaining > 0) {
      const nextBytes = Math.min(chunk.byteLength, remaining);
      parts.push(nextBytes === chunk.byteLength ? chunk : chunk.subarray(0, nextBytes));
      remaining -= nextBytes;
    }
    return new Blob(parts, { type: "application/octet-stream" });
  }

  function setActiveStreamCount(value: number) {
    if (activeStreamsRef.current !== value) {
      activeStreamsRef.current = value;
      setActiveStreams(value);
    }
  }

  function getTargetStreams(type: TestType, cfg: TestConfig, elapsedSeconds: number) {
    if (type === "stress") {
      const ramp = Math.floor(elapsedSeconds / Math.max(1, cfg.rampEverySec));
      return Math.min(cfg.maxStreams, cfg.downloadStreams + ramp * 2);
    }
    return type === "roaming" ? 1 : cfg.downloadStreams;
  }

  async function runIperfTest() {
    if (isMobile) {
      setStatusLine("专业压测仅允许 PC 端使用");
      return;
    }
    if (!iperfConfig.targetHost.trim()) {
      setStatusLine("请填写目标 PC 的 IP，并确认目标端已运行 iperf3 -s");
      return;
    }
    if (targetIsServerAddress) {
      setStatusLine("目标 IP 不能填服务器自己的地址；请填写另一台被测 PC 的 IP");
      return;
    }
    if (!iperfStatus?.available) {
      setStatusLine("当前服务器未安装 iperf3，无法进行专业压测");
      return;
    }

    const startedAt = new Date();
    const nextSession: RunningSession = {
      id: createClientId(),
      type: "stress",
      deviceName,
      clientIp,
      startedAt: startedAt.toISOString(),
      durationMs: 0,
      config: {
        durationSec: iperfConfig.durationSec,
        downloadStreams: iperfConfig.direction === "upload" ? 0 : iperfConfig.streams,
        uploadStreams: iperfConfig.direction === "download" ? 0 : iperfConfig.streams,
        chunkMb: 0,
        maxStreams: iperfConfig.streams,
        rampEverySec: 0
      }
    };
    sessionRef.current = nextSession;
    setSession(nextSession);
    setSamples([]);
    samplesRef.current = [];
    setMarkers([]);
    markersRef.current = [];
    setIperfResult(null);
    setIperfRunning(true);
    setRunState("running");
    setActiveStreamCount(iperfConfig.streams);
    setSaveName(`iperf3 专业压测 ${formatDateTime(startedAt)}`);
    setStatusLine("iperf3 专业压测运行中");

    try {
      const res = await fetch("/api/iperf/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(iperfConfig)
      });
      if (!res.ok) {
        const errorBody = await res.json().catch(() => null);
        throw new Error(errorBody?.message || errorBody?.error || `iperf3 返回 ${res.status}`);
      }
      const result = (await res.json()) as IperfResult;
      const resultSamples = normalizeIperfSamples(result);
      const endedAt = new Date();
      samplesRef.current = resultSamples;
      setSamples(resultSamples);
      setIperfResult(result);
      const finished = {
        ...nextSession,
        endedAt: endedAt.toISOString(),
        durationMs: endedAt.getTime() - startedAt.getTime(),
        summary: computeSummary(resultSamples)
      };
      sessionRef.current = finished;
      setSession(finished);
      setRunState("completed");
      setStatusLine("iperf3 压测完成，请命名并保存结果");
    } catch (error) {
      setRunState("idle");
      setStatusLine(error instanceof Error ? error.message : "iperf3 压测失败");
    } finally {
      setIperfRunning(false);
      setActiveStreamCount(0);
      await refreshIperfStatus();
    }
  }

  async function startTest() {
    if (runState === "running") return;

    const controller = new AbortController();
    abortRef.current = controller;
    runningRef.current = true;
    activeStreamsRef.current = 0;
    setActiveStreams(0);

    const nextSession: RunningSession = {
      id: createClientId(),
      type: mode,
      deviceName,
      clientIp,
      startedAt: new Date().toISOString(),
      durationMs: 0,
      config
    };
    sessionRef.current = nextSession;
    setSession(nextSession);
    setSaveName(`${TEST_LABELS[mode]} ${formatDateTime(new Date())}`);
    setSamples([]);
    setMarkers([]);
    samplesRef.current = [];
    markersRef.current = [];
    setRunState("running");
    setStatusLine(`${TEST_LABELS[mode]}运行中`);

    countersRef.current = {
      totalDownloadBytes: 0,
      totalUploadBytes: 0,
      intervalDownloadBytes: 0,
      intervalUploadBytes: 0,
      errors: 0,
      attempts: 0,
      disconnectCount: 0,
      wasDisconnected: false,
      currentLatency: null,
      currentJitter: null,
      previousLatency: null,
      event: undefined
    };

    wsRef.current?.send(JSON.stringify({ type: "state", sessionId: nextSession.id, state: "running" }));

    const startedAtMs = performance.now();
    sampleClockRef.current = startedAtMs;
    const maxPotentialStreams = mode === "stress" ? config.maxStreams : Math.max(config.downloadStreams, config.uploadStreams);
    const uploadChunk = createReusableChunk();
    const configuredBytes = Math.max(64 * 1024, Math.round(config.chunkMb * MB));
    const uploadBytes = Math.min(configuredBytes, MAX_UPLOAD_BODY_BYTES);
    const uploadBody = createUploadBlob(uploadBytes, uploadChunk);
    const workers: Promise<void>[] = [];

    for (let index = 0; index < maxPotentialStreams; index += 1) {
      workers.push(downloadWorker(index, startedAtMs, controller.signal));
      workers.push(uploadWorker(index, startedAtMs, uploadBody, uploadBytes, controller.signal));
    }

    const sampleTimer = window.setInterval(() => {
      emitSample(startedAtMs);
    }, 1000);
    const latencyTimer = window.setInterval(() => {
      void measureLatency(controller.signal);
    }, mode === "roaming" ? 650 : 900);
    const finishTimer = window.setTimeout(() => {
      void stopTest(false);
    }, Math.max(1, config.durationSec) * 1000);

    try {
      await Promise.race([
        Promise.allSettled(workers),
        waitUntilStopped(controller.signal)
      ]);
    } finally {
      window.clearInterval(sampleTimer);
      window.clearInterval(latencyTimer);
      window.clearTimeout(finishTimer);
      if (runningRef.current) {
        await stopTest(false);
      }
    }

    async function downloadWorker(index: number, started: number, signal: AbortSignal) {
      while (!signal.aborted && runningRef.current) {
        const elapsedSeconds = (performance.now() - started) / 1000;
        const target = getTargetStreams(mode, config, elapsedSeconds);
        setActiveStreamCount(target);
        if (index >= target) {
          await sleep(250);
          continue;
        }
        const counters = countersRef.current;
        if (!counters) return;
        counters.attempts += 1;
        try {
          const bytes = Math.max(64 * 1024, Math.round(config.chunkMb * MB));
          const res = await fetch(`/api/test/download?sessionId=${nextSession.id}&streamId=down-${index}&bytes=${bytes}&t=${Date.now()}`, {
            signal,
            cache: "no-store"
          });
          if (!res.ok || !res.body) throw new Error(`下载流失败 ${res.status}`);
          const reader = res.body.getReader();
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) {
              counters.totalDownloadBytes += value.byteLength;
              counters.intervalDownloadBytes += value.byteLength;
            }
          }
        } catch (error) {
          if (!signal.aborted) {
            counters.errors += 1;
            counters.event = error instanceof Error ? error.message : "下载流异常";
          }
        }
      }
    }

    async function uploadWorker(index: number, started: number, body: Blob, bytes: number, signal: AbortSignal) {
      while (!signal.aborted && runningRef.current) {
        const elapsedSeconds = (performance.now() - started) / 1000;
        const target = mode === "stress" ? getTargetStreams(mode, config, elapsedSeconds) : config.uploadStreams;
        if (index >= target) {
          await sleep(250);
          continue;
        }
        const counters = countersRef.current;
        if (!counters) return;
        counters.attempts += 1;
        try {
          const res = await fetch(`/api/test/upload?sessionId=${nextSession.id}&streamId=up-${index}&t=${Date.now()}`, {
            method: "POST",
            body,
            signal,
            cache: "no-store"
          });
          if (!res.ok) throw new Error(`上传流失败 ${res.status}`);
          counters.totalUploadBytes += bytes;
          counters.intervalUploadBytes += bytes;
        } catch (error) {
          if (!signal.aborted) {
            counters.errors += 1;
            counters.event = error instanceof Error ? error.message : "上传流异常";
          }
        }
      }
    }
  }

  async function waitUntilStopped(signal: AbortSignal) {
    while (!signal.aborted && runningRef.current) {
      await sleep(250);
    }
  }

  async function measureLatency(signal: AbortSignal) {
    const counters = countersRef.current;
    if (!counters || signal.aborted) return;
    const start = performance.now();
    counters.attempts += 1;
    try {
      const res = await fetch(`/api/ping?nonce=${createClientId()}`, { signal, cache: "no-store" });
      if (!res.ok) throw new Error(`心跳失败 ${res.status}`);
      const body = await res.json();
      if (body.clientIp) setClientIp(body.clientIp);
      const latency = performance.now() - start;
      const jitter = counters.previousLatency === null ? 0 : Math.abs(latency - counters.previousLatency);
      counters.previousLatency = latency;
      counters.currentLatency = latency;
      counters.currentJitter = jitter;
      if (counters.wasDisconnected) {
        counters.wasDisconnected = false;
        counters.event = "连接恢复";
      }
    } catch (error) {
      if (!signal.aborted) {
        counters.errors += 1;
        counters.currentLatency = null;
        counters.currentJitter = null;
        if (!counters.wasDisconnected) {
          counters.wasDisconnected = true;
          counters.disconnectCount += 1;
          counters.event = error instanceof Error ? `断连：${error.message}` : "断连";
        }
      }
    }
  }

  function emitSample(startedAtMs: number) {
    const counters = countersRef.current;
    const activeSession = sessionRef.current;
    if (!counters || !activeSession) return;
    const now = performance.now();
    const intervalSeconds = Math.max(0.2, (now - sampleClockRef.current) / 1000);
    sampleClockRef.current = now;
    const atMs = Math.round(now - startedAtMs);
    const sample: MetricSample = {
      atMs,
      latencyMs: counters.currentLatency === null ? null : round(counters.currentLatency),
      jitterMs: counters.currentJitter === null ? null : round(counters.currentJitter),
      downloadMbps: round((counters.intervalDownloadBytes * 8) / intervalSeconds / 1_000_000),
      uploadMbps: round((counters.intervalUploadBytes * 8) / intervalSeconds / 1_000_000),
      errorRate: counters.attempts ? round((counters.errors / counters.attempts) * 100) : 0,
      disconnected: counters.wasDisconnected,
      event: counters.event
    };
    counters.intervalDownloadBytes = 0;
    counters.intervalUploadBytes = 0;
    counters.event = undefined;
    samplesRef.current = [...samplesRef.current, sample].slice(-MAX_RETAINED_SAMPLES);
    setSamples(samplesRef.current);
    wsRef.current?.send(JSON.stringify({ type: "sample", sessionId: activeSession.id, sample }));
  }

  async function stopTest(manual = true) {
    if (!runningRef.current && runState !== "running") return;
    setRunState("stopping");
    setStatusLine(manual ? "正在停止测试" : "测试时长已结束");
    runningRef.current = false;
    abortRef.current?.abort();
    abortRef.current = null;
    if (sessionRef.current) {
      const endedAt = new Date().toISOString();
      const durationMs = Date.parse(endedAt) - Date.parse(sessionRef.current.startedAt);
      const summary = computeSummary(samplesRef.current);
      const finished = {
        ...sessionRef.current,
        endedAt,
        durationMs,
        summary
      };
      sessionRef.current = finished;
      setSession(finished);
    }
    wsRef.current?.send(JSON.stringify({ type: "state", sessionId: sessionRef.current?.id, state: "completed" }));
    activeStreamsRef.current = 0;
    setActiveStreams(0);
    setRunState("completed");
    setStatusLine("测试完成，请命名并保存结果");
  }

  async function saveHistory() {
    if (!session || !session.endedAt) return;
    const summary = computeSummary(samplesRef.current);
    const payload = {
      session: {
        ...session,
        name: saveName.trim() || `${TEST_LABELS[session.type]} ${formatDateTime(new Date(session.startedAt))}`,
        summary,
        clientIp
      },
      samples: samplesRef.current,
      markers: markersRef.current
    };
    const res = await fetch("/api/history", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      setStatusLine("保存失败，请检查服务端状态");
      return;
    }
    setStatusLine("结果已保存到历史记录");
    await refreshHistory();
  }

  function addMarker() {
    if (!session || runState !== "running") return;
    const label = markerLabel.trim() || `点位 ${markersRef.current.length + 1}`;
    const next: RoamingMarker = {
      atMs: Math.max(0, Date.now() - Date.parse(session.startedAt)),
      label,
      note: markerNote.trim() || undefined
    };
    markersRef.current = [...markersRef.current, next];
    setMarkers(markersRef.current);
    setMarkerLabel("");
    setMarkerNote("");
  }

  async function openHistory(id: string) {
    const res = await fetch(`/api/history/${id}`);
    if (res.ok) {
      setSelectedHistory((await res.json()) as HistoryDetail);
    }
  }

  return (
    <main className={`app-shell mobile-view-${mobileView}`}>
      <section className="hero-band">
        <div className="hero-copy">
          <div className="eyebrow"><Server size={16} /> 离线办公室内网评估</div>
          <h1>内网测速控制台</h1>
          <p>手机和 PC 使用同一个内网 IP 访问，分别执行链接速度、极限压测和漫游测试，所有结果保存在当前服务器。</p>
        </div>
        <div className="server-panel">
          <div className="server-row">
            <div>
              <span className="panel-label">访问地址</span>
              <strong>{serverInfo?.primaryUrl || "加载中"}</strong>
            </div>
            <span className={wsReady ? "status-pill online" : "status-pill"}>{wsReady ? "实时通道在线" : "连接中"}</span>
          </div>
          <div className="access-grid">
            <div className="qr-box" aria-label="访问二维码">
              {serverInfo?.qrSvg ? <div dangerouslySetInnerHTML={{ __html: serverInfo.qrSvg }} /> : <QrCode size={92} />}
            </div>
            <div className="address-list">
              {(serverInfo?.addresses || []).map((item) => (
                <div key={item.url} className="address-item">
                  <span>{item.name}{item.kind ? ` · ${formatAddressKind(item.kind)}` : ""}</span>
                  <strong>{item.url}</strong>
                  {item.warning && <small>{item.warning}</small>}
                </div>
              ))}
              {!serverInfo?.addresses?.length && <div className="address-item"><span>本机</span><strong>http://localhost:4173</strong></div>}
            </div>
          </div>
        </div>
      </section>

      <section className={isMobile ? "role-banner mobile" : "role-banner pc"}>
        <div>
          <span className="panel-label">{isMobile ? "移动端模式" : "PC 专业模式"}</span>
          <strong>{isMobile ? "轻量测速与漫游记录" : "iperf3 专业压测可用"}</strong>
        </div>
        <p>{isMobile ? "移动端不再执行压力测试，避免浏览器内存和电池成为瓶颈。" : "专业压测由服务器端 iperf3 执行，目标 PC 需要先运行 iperf3 server。"}</p>
      </section>

      <nav className="mobile-section-tabs" aria-label="移动端页面分区">
        <button className={mobileView === "test" ? "active" : ""} onClick={() => setMobileView("test")}>
          <Gauge size={17} /> 测试
        </button>
        <button className={mobileView === "metrics" ? "active" : ""} onClick={() => setMobileView("metrics")}>
          <Activity size={17} /> 数据
        </button>
        <button className={mobileView === "history" ? "active" : ""} onClick={() => setMobileView("history")}>
          <History size={17} /> 历史
        </button>
      </nav>

      <section className="workspace-grid">
        <div className="test-console">
          <div className="console-top">
            <div>
              <span className="panel-label">当前设备</span>
              <input
                className="device-input"
                value={deviceName}
                onChange={(event) => setDeviceName(event.target.value)}
                aria-label="设备名称"
              />
            </div>
            <div className="connection-readout">
              <span>{clientIp}</span>
              <strong>{onlineClients || 1} 台在线</strong>
            </div>
          </div>

          <div className="mode-tabs" role="tablist" aria-label="测试类型">
            {(["speed", "stress", "roaming"] as TestType[]).map((item) => (
              <button
                key={item}
                className={mode === item ? "active" : ""}
                onClick={() => setMode(item)}
                disabled={runState === "running"}
              >
                {item === "speed" && <Gauge size={18} />}
                {item === "stress" && <Activity size={18} />}
                {item === "roaming" && <Wifi size={18} />}
                {TEST_LABELS[item]}
              </button>
            ))}
          </div>

          {mode === "stress" ? (
            <div className="iperf-panel">
              <div className="iperf-status-row">
                <div>
                  <span className="panel-label">iperf3 状态</span>
                  <strong>{iperfStatus?.available ? iperfStatus.version || "已安装" : "未安装"}</strong>
                </div>
                <button className="ghost-action" onClick={() => void refreshIperfStatus()}>刷新</button>
              </div>
              {isMobile ? (
                <div className="helper-card warning">
                  <strong>移动端不执行压力测试</strong>
                  <p>浏览器压测会把手机内存、电池和浏览器调度一起压满，结果不能代表纯网络容量。</p>
                </div>
              ) : (
                <>
                  <div className="helper-card">
                    <strong>怎么填写目标 IP</strong>
                    <p>网页地址用服务器 IP，例如 {serverInfo?.primaryUrl || "http://服务器IP:4173"}。目标 PC IP 要填另一台被测电脑的 IP，那台电脑需要先运行 <code>iperf3 -s -p {iperfConfig.port}</code>。</p>
                  </div>
                  <div className="iperf-grid">
                    <label className="text-field">
                      <span>被测目标 PC IP</span>
                      <input value={iperfConfig.targetHost} onChange={(event) => setIperfConfig({ ...iperfConfig, targetHost: event.target.value })} placeholder="例如 192.168.50.88" />
                    </label>
                    <NumberField label="端口" value={iperfConfig.port} min={1024} max={65535} onChange={(value) => setIperfConfig({ ...iperfConfig, port: value })} />
                    <NumberField label="时长 秒" value={iperfConfig.durationSec} min={3} max={3600} onChange={(value) => setIperfConfig({ ...iperfConfig, durationSec: value })} />
                    <NumberField label="并发流" value={iperfConfig.streams} min={1} max={64} onChange={(value) => setIperfConfig({ ...iperfConfig, streams: value })} />
                  </div>
                  {targetIsServerAddress && (
                    <div className="helper-card warning">
                      <strong>这里填的是服务器地址</strong>
                      <p>这会变成服务器自己测自己，结果会虚高。请在另一台 PC 上运行 iperf3 server，然后填写那台 PC 的 IP。</p>
                    </div>
                  )}
                  <div className="segmented-inline" role="group" aria-label="iperf3 测试方向">
                    {(["download", "upload", "bidir"] as IperfConfig["direction"][]).map((direction) => (
                      <button
                        key={direction}
                        className={iperfConfig.direction === direction ? "active" : ""}
                        onClick={() => setIperfConfig({ ...iperfConfig, direction })}
                      >
                        {direction === "download" ? "下载 -R" : direction === "upload" ? "上传" : "双向 --bidir"}
                      </button>
                    ))}
                  </div>
                  <div className="iperf-server-box">
                    <div>
                      <span className="panel-label">本机 iperf3 server</span>
                      <strong>{iperfStatus?.serverRunning ? `${iperfStatus.serverManaged ? "本工具运行中" : "外部运行中"} :${iperfStatus.serverPort}` : "未启动"}</strong>
                    </div>
                    {iperfStatus?.serverRunning && iperfStatus.serverManaged ? (
                      <button className="ghost-action" onClick={() => void stopLocalIperfServer()}>停止</button>
                    ) : iperfStatus?.serverRunning ? (
                      <button className="ghost-action" disabled>已运行</button>
                    ) : (
                      <button className="ghost-action" onClick={() => void startLocalIperfServer()} disabled={!iperfStatus?.available}>启动</button>
                    )}
                  </div>
                  {!iperfStatus?.available && (
                    <div className="helper-card warning">
                      <strong>当前服务器未安装 iperf3</strong>
                      <p>Windows 可先安装 iperf3，或设置环境变量 IPERF3_PATH 指向 iperf3.exe。</p>
                    </div>
                  )}
                </>
              )}
            </div>
          ) : (
            <div className="config-grid">
              <NumberField label="时长 秒" value={config.durationSec} min={5} max={900} onChange={(value) => setConfig({ ...config, durationSec: value })} />
              <NumberField label="下载流" value={config.downloadStreams} min={1} max={64} onChange={(value) => setConfig({ ...config, downloadStreams: value })} />
              <NumberField label="上传流" value={config.uploadStreams} min={1} max={64} onChange={(value) => setConfig({ ...config, uploadStreams: value })} />
              <NumberField label="每块 MB" value={config.chunkMb} min={0.25} max={8} step={0.25} onChange={(value) => setConfig({ ...config, chunkMb: value })} />
            </div>
          )}

          <div className="action-row">
            {mode === "stress" ? (
              <button className="primary-action" onClick={() => void runIperfTest()} disabled={iperfRunning || isMobile || !iperfStatus?.available || targetIsServerAddress}>
                <Play size={19} /> {iperfRunning ? "iperf3 运行中" : "开始专业压测"}
              </button>
            ) : runState !== "running" && runState !== "stopping" ? (
              <button className="primary-action" onClick={() => void startTest()}>
                <Play size={19} /> 开始{TEST_LABELS[mode]}
              </button>
            ) : (
              <button className="stop-action" onClick={() => void stopTest(true)}>
                <Square size={18} /> 停止测试
              </button>
            )}
            <span className="status-text">{statusLine}</span>
          </div>

          {mode === "roaming" && (
            <div className="marker-tool">
              <input value={markerLabel} onChange={(event) => setMarkerLabel(event.target.value)} placeholder="点位，例如 前台 / 会议室 A" />
              <input value={markerNote} onChange={(event) => setMarkerNote(event.target.value)} placeholder="备注，可留空" />
              <button onClick={addMarker} disabled={runState !== "running"} title="添加漫游标记">
                <Plus size={18} /> 标记
              </button>
            </div>
          )}

          {mode === "stress" && iperfResult && (
            <div className="iperf-result-strip">
              <div>
                <span className="panel-label">iperf3 结果</span>
                <strong>下载 {formatMetric(iperfResult.summary.downloadMbps)} Mbps · 上传 {formatMetric(iperfResult.summary.uploadMbps)} Mbps</strong>
              </div>
              <small>{iperfResult.command} · retransmits {iperfResult.summary.retransmits}</small>
            </div>
          )}

          {canSave && (
            <div className="save-strip">
              <input value={saveName} onChange={(event) => setSaveName(event.target.value)} placeholder="为这次测试命名" />
              <button onClick={() => void saveHistory()}>
                <Save size={18} /> 保存
              </button>
            </div>
          )}
        </div>

        <aside className="history-panel">
          <div className="section-title">
            <History size={18} />
            <h2>历史记录</h2>
          </div>
          <div className="history-list">
            {history.map((item) => (
              <button key={item.id} className="history-item" onClick={() => void openHistory(item.id)}>
                <span>{item.name}</span>
                <strong>{TEST_LABELS[item.type]} · {formatDuration(item.durationMs)}</strong>
              </button>
            ))}
            {!history.length && <p className="empty-text">暂无保存记录</p>}
          </div>
        </aside>
      </section>

      <section className="metrics-grid">
        <MetricCard icon={<Download size={19} />} label="下载" value={`${formatMetric(latestSample?.downloadMbps ?? 0)} Mbps`} sub={`峰值 ${formatMetric(liveSummary.peakDownloadMbps)} Mbps`} />
        <MetricCard icon={<Upload size={19} />} label="上传" value={`${formatMetric(latestSample?.uploadMbps ?? 0)} Mbps`} sub={`峰值 ${formatMetric(liveSummary.peakUploadMbps)} Mbps`} />
        <MetricCard icon={<Clock size={19} />} label="延迟" value={latestSample?.latencyMs === null || latestSample?.latencyMs === undefined ? "断开" : `${formatMetric(latestSample.latencyMs)} ms`} sub={`抖动 ${formatMetric(latestSample?.jitterMs ?? 0)} ms`} />
        <MetricCard icon={latestSample?.disconnected ? <WifiOff size={19} /> : <Wifi size={19} />} label="稳定性" value={`${formatMetric(liveAvailability)}%`} sub={`错误率 ${formatMetric(liveSummary.errorRate)}% · 断连 ${liveSummary.disconnectCount} 次`} />
      </section>

      <section className="chart-panel">
        <div className="section-title">
          <Activity size={18} />
          <h2>实时曲线</h2>
          <span>并发 {activeStreams}</span>
        </div>
        <MetricChart samples={samples} />
      </section>

      <section className="detail-grid">
        <div className="sample-table">
          <div className="section-title"><Gauge size={18} /><h2>最近采样</h2></div>
          <table>
            <thead>
              <tr>
                <th>时间</th>
                <th>下载</th>
                <th>上传</th>
                <th>延迟</th>
                <th>错误率</th>
                <th>事件</th>
              </tr>
            </thead>
            <tbody>
              {samples.slice(-10).reverse().map((sample) => (
                <tr key={sample.atMs}>
                  <td>{formatDuration(sample.atMs)}</td>
                  <td>{formatMetric(sample.downloadMbps)}</td>
                  <td>{formatMetric(sample.uploadMbps)}</td>
                  <td>{sample.latencyMs === null ? "断开" : formatMetric(sample.latencyMs)}</td>
                  <td>{formatMetric(sample.errorRate)}%</td>
                  <td>{sample.event || ""}</td>
                </tr>
              ))}
              {!samples.length && <tr><td colSpan={6}>测试开始后显示实时采样</td></tr>}
            </tbody>
          </table>
        </div>

        <div className="marker-list">
          <div className="section-title"><MapPin size={18} /><h2>漫游标记</h2></div>
          {markers.map((marker) => (
            <div key={`${marker.atMs}-${marker.label}`} className="marker-item">
              <strong>{marker.label}</strong>
              <span>{formatDuration(marker.atMs)} {marker.note}</span>
            </div>
          ))}
          {!markers.length && <p className="empty-text">漫游测试时可以记录所在点位</p>}
        </div>
      </section>

      {selectedHistory && (
        <div className="drawer-backdrop" onClick={() => setSelectedHistory(null)}>
          <aside className="history-drawer" onClick={(event) => event.stopPropagation()}>
            <button className="drawer-close" onClick={() => setSelectedHistory(null)}>关闭</button>
            <span className="panel-label">历史报告</span>
            <h2>{selectedHistory.session.name}</h2>
            <p>{selectedHistory.session.deviceName} · {selectedHistory.session.clientIp} · {formatDuration(selectedHistory.session.durationMs)}</p>
            <div className="drawer-stats">
              <MetricCard icon={<Download size={18} />} label="下载峰值" value={`${formatMetric(selectedHistory.session.summary.peakDownloadMbps)} Mbps`} sub="历史摘要" />
              <MetricCard icon={<Upload size={18} />} label="上传峰值" value={`${formatMetric(selectedHistory.session.summary.peakUploadMbps)} Mbps`} sub="历史摘要" />
              <MetricCard icon={<Clock size={18} />} label="平均延迟" value={`${formatMetric(selectedHistory.session.summary.avgLatencyMs)} ms`} sub="历史摘要" />
            </div>
            <MetricChart samples={selectedHistory.samples} />
            <div className="export-row">
              <a href={`/api/export/${selectedHistory.session.id}?format=html`}><Download size={16} /> HTML</a>
              <a href={`/api/export/${selectedHistory.session.id}?format=csv`}><Download size={16} /> CSV</a>
              <a href={`/api/export/${selectedHistory.session.id}?format=json`}><Download size={16} /> JSON</a>
            </div>
          </aside>
        </div>
      )}
    </main>
  );
}

function NumberField({
  label,
  value,
  min,
  max,
  step = 1,
  onChange
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
}) {
  return (
    <label className="number-field">
      <span>{label}</span>
      <input
        type="number"
        value={value}
        min={min}
        max={max}
        step={step}
        onChange={(event) => onChange(clamp(Number(event.target.value), min, max))}
      />
    </label>
  );
}

function MetricCard({ icon, label, value, sub }: { icon: React.ReactNode; label: string; value: string; sub: string }) {
  return (
    <div className="metric-card">
      <div className="metric-label">{icon}<span>{label}</span></div>
      <strong>{value}</strong>
      <small>{sub}</small>
    </div>
  );
}

function MetricChart({ samples }: { samples: MetricSample[] }) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const visible = samples.slice(-120);
  const width = 900;
  const height = 230;
  const maxValue = Math.max(10, ...visible.map((sample) => Math.max(sample.downloadMbps, sample.uploadMbps, sample.latencyMs || 0)));
  const hovered = hoverIndex === null ? null : visible[hoverIndex] || null;

  const makePath = (getter: (sample: MetricSample) => number) => {
    if (!visible.length) return "";
    return visible.map((sample, index) => {
      const x = visible.length === 1 ? 0 : (index / (visible.length - 1)) * width;
      const y = height - (getter(sample) / maxValue) * (height - 18) - 8;
      return `${index === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`;
    }).join(" ");
  };

  const pointFor = (sample: MetricSample, index: number, getter: (sample: MetricSample) => number) => {
    const x = visible.length === 1 ? 0 : (index / (visible.length - 1)) * width;
    const y = height - (getter(sample) / maxValue) * (height - 18) - 8;
    return { x, y };
  };

  const updateHover = (event: React.PointerEvent<SVGSVGElement>) => {
    if (!visible.length) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = clamp((event.clientX - rect.left) / rect.width, 0, 1);
    setHoverIndex(Math.round(ratio * (visible.length - 1)));
  };

  const hoverPoint = hovered && hoverIndex !== null ? pointFor(hovered, hoverIndex, (sample) => Math.max(sample.downloadMbps, sample.uploadMbps, sample.latencyMs || 0)) : null;
  const tooltipLeft = hoverPoint ? `${(hoverPoint.x / width) * 100}%` : "0%";
  const tooltipPinnedRight = hoverPoint ? hoverPoint.x > width * 0.68 : false;

  return (
    <div className="chart-wrap">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="实时网络测试曲线"
        onPointerMove={updateHover}
        onPointerEnter={updateHover}
        onPointerLeave={() => setHoverIndex(null)}
      >
        <defs>
          <linearGradient id="gridFade" x1="0" x2="1" y1="0" y2="0">
            <stop offset="0%" stopColor="#d8d4c7" stopOpacity="0.8" />
            <stop offset="100%" stopColor="#d8d4c7" stopOpacity="0.2" />
          </linearGradient>
        </defs>
        {[0, 1, 2, 3].map((line) => (
          <line key={line} x1="0" x2={width} y1={(line / 3) * height} y2={(line / 3) * height} stroke="url(#gridFade)" strokeWidth="1" />
        ))}
        <path d={makePath((sample) => sample.downloadMbps)} fill="none" stroke="#176f67" strokeWidth="4" strokeLinecap="round" />
        <path d={makePath((sample) => sample.uploadMbps)} fill="none" stroke="#bf5b2c" strokeWidth="4" strokeLinecap="round" />
        <path d={makePath((sample) => sample.latencyMs || 0)} fill="none" stroke="#293241" strokeWidth="2.5" strokeDasharray="8 8" strokeLinecap="round" />
        {hovered && hoverPoint && (
          <g className="chart-hover-layer">
            <line x1={hoverPoint.x} x2={hoverPoint.x} y1="0" y2={height} stroke="#1d2528" strokeOpacity="0.32" strokeWidth="1.5" />
            {[
              { key: "download", color: "#176f67", point: pointFor(hovered, hoverIndex ?? 0, (sample) => sample.downloadMbps) },
              { key: "upload", color: "#bf5b2c", point: pointFor(hovered, hoverIndex ?? 0, (sample) => sample.uploadMbps) },
              { key: "latency", color: "#293241", point: pointFor(hovered, hoverIndex ?? 0, (sample) => sample.latencyMs || 0) }
            ].map((item) => (
              <circle key={item.key} cx={item.point.x} cy={item.point.y} r="6" fill="#fffdf8" stroke={item.color} strokeWidth="3" />
            ))}
          </g>
        )}
      </svg>
      {hovered && (
        <div className={`chart-tooltip ${tooltipPinnedRight ? "pin-right" : ""}`} style={{ left: tooltipLeft }}>
          <strong>{formatDuration(hovered.atMs)}</strong>
          <span><b className="download-text">下载</b>{formatMetric(hovered.downloadMbps)} Mbps</span>
          <span><b className="upload-text">上传</b>{formatMetric(hovered.uploadMbps)} Mbps</span>
          <span><b>延迟</b>{hovered.latencyMs === null ? "断开" : `${formatMetric(hovered.latencyMs)} ms`}</span>
          <span><b>错误</b>{formatMetric(hovered.errorRate)}%{hovered.disconnected ? " · 断连" : ""}</span>
        </div>
      )}
      <div className="chart-legend">
        <span className="download-dot">下载</span>
        <span className="upload-dot">上传</span>
        <span className="latency-dot">延迟</span>
      </div>
    </div>
  );
}

function computeSummary(samples: MetricSample[]): TestSummary {
  const count = samples.length || 1;
  const validLatency = samples.map((sample) => sample.latencyMs).filter((value): value is number => typeof value === "number");
  const validJitter = samples.map((sample) => sample.jitterMs).filter((value): value is number => typeof value === "number");
  return {
    avgDownloadMbps: round(samples.reduce((sum, item) => sum + item.downloadMbps, 0) / count),
    peakDownloadMbps: round(Math.max(0, ...samples.map((item) => item.downloadMbps))),
    avgUploadMbps: round(samples.reduce((sum, item) => sum + item.uploadMbps, 0) / count),
    peakUploadMbps: round(Math.max(0, ...samples.map((item) => item.uploadMbps))),
    avgLatencyMs: round(validLatency.reduce((sum, item) => sum + item, 0) / (validLatency.length || 1)),
    maxLatencyMs: round(Math.max(0, ...validLatency)),
    avgJitterMs: round(validJitter.reduce((sum, item) => sum + item, 0) / (validJitter.length || 1)),
    errorRate: round(samples.reduce((sum, item) => sum + item.errorRate, 0) / count),
    disconnectCount: samples.filter((sample, index) => sample.disconnected && !samples[index - 1]?.disconnected).length,
    totalDownloadBytes: 0,
    totalUploadBytes: 0,
    sampleCount: samples.length
  };
}

function computeAvailability(samples: MetricSample[]) {
  if (!samples.length) return 100;
  const disconnectedSamples = samples.filter((sample) => sample.disconnected).length;
  return round(((samples.length - disconnectedSamples) / samples.length) * 100);
}

function normalizeIperfSamples(result: IperfResult) {
  if (result.samples?.length) {
    return result.samples;
  }
  return [{
    atMs: result.durationSec * 1000,
    latencyMs: null,
    jitterMs: null,
    downloadMbps: result.summary.downloadMbps,
    uploadMbps: result.summary.uploadMbps,
    errorRate: 0,
    disconnected: false,
    event: "iperf3 summary"
  }];
}

function detectMobileDevice() {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}

function sleep(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function round(value: number) {
  return Math.round(value * 100) / 100;
}

function clamp(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function formatMetric(value: number | null | undefined) {
  const n = Number(value ?? 0);
  if (n >= 100) return n.toFixed(0);
  if (n >= 10) return n.toFixed(1);
  return n.toFixed(2);
}

function formatDuration(ms: number) {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function formatDateTime(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function formatAddressKind(kind: string) {
  if (kind === "wired") return "有线";
  if (kind === "wifi") return "无线";
  if (kind === "virtual") return "虚拟";
  return "内网";
}

function isServerAddress(value: string, serverInfo: ServerInfo | null) {
  const target = value.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!target) return false;
  if (["localhost", "127.0.0.1", "::1", "0.0.0.0"].includes(target)) return true;
  return Boolean(serverInfo?.addresses.some((item) => item.address.toLowerCase() === target));
}

function guessDeviceName() {
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return "Android 手机";
  if (/iPhone|iPad/i.test(ua)) return "iOS 设备";
  if (/Windows/i.test(ua)) return "Windows PC";
  if (/Mac/i.test(ua)) return "Mac";
  return "测试设备";
}

function createClientId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  const randomPart = Math.random().toString(16).slice(2);
  const timePart = Date.now().toString(16);
  return `${timePart}-${randomPart}`;
}

export default App;
