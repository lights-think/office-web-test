export type TestType = "speed" | "stress" | "roaming";

export interface ServerInfo {
  name: string;
  version: string;
  port: number;
  startedAt: string;
  primaryUrl: string;
  addresses: Array<{ name: string; address: string; url: string; kind?: string; warning?: string; score?: number }>;
  qrSvg: string;
}

export interface MetricSample {
  atMs: number;
  latencyMs: number | null;
  jitterMs: number | null;
  downloadMbps: number;
  uploadMbps: number;
  errorRate: number;
  disconnected: boolean;
  event?: string;
}

export interface RoamingMarker {
  atMs: number;
  label: string;
  note?: string;
}

export interface TestSummary {
  avgDownloadMbps: number;
  peakDownloadMbps: number;
  avgUploadMbps: number;
  peakUploadMbps: number;
  avgLatencyMs: number;
  maxLatencyMs: number;
  avgJitterMs: number;
  errorRate: number;
  disconnectCount: number;
  totalDownloadBytes: number;
  totalUploadBytes: number;
  sampleCount: number;
}

export interface HistoryItem {
  id: string;
  name: string;
  type: TestType;
  deviceName: string;
  clientIp: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  summary: TestSummary;
  createdAt: string;
}

export interface HistoryDetail {
  session: HistoryItem & { config: Record<string, unknown> };
  samples: MetricSample[];
  markers: RoamingMarker[];
}

export interface IperfStatus {
  available: boolean;
  path: string;
  version: string;
  serverRunning: boolean;
  serverManaged?: boolean;
  serverPort: number;
  addresses: ServerInfo["addresses"];
  error?: string;
}

export interface IperfResult {
  id: string;
  command: string;
  targetHost: string;
  port: number;
  durationSec: number;
  streams: number;
  direction: "upload" | "download" | "bidir";
  summary: {
    uploadMbps: number;
    downloadMbps: number;
    sentMbps: number;
    receivedMbps: number;
    retransmits: number;
    bytesSent: number;
    bytesReceived: number;
  };
  samples: MetricSample[];
  raw: unknown;
}
