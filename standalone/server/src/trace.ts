import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = path.resolve(__dirname, "../logs");
export const TRACE_FILE = path.join(LOG_DIR, "call-trace.jsonl");
const MAX_TRACE_BYTES = 2 * 1024 * 1024; // 2 MB cap before rotating to .old

export interface TraceRecord {
  serverTs: string;
  source: "server" | "client";
  event: string;
  session?: string;
  username?: string;
  callId?: string;
  clientTs?: string;
  data?: Record<string, unknown>;
}

function ensureLogDir(): void {
  if (!fs.existsSync(LOG_DIR)) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
  }
}

function rotateIfNeeded(): void {
  try {
    if (fs.existsSync(TRACE_FILE) && fs.statSync(TRACE_FILE).size >= MAX_TRACE_BYTES) {
      fs.renameSync(TRACE_FILE, `${TRACE_FILE}.old`);
    }
  } catch {
    // Ignore rotation errors to avoid impacting live calls
  }
}

export function writeTraceRecords(records: TraceRecord[]): void {
  if (process.env["TRACE_ENABLED"] === "0" || records.length === 0) return;
  try {
    ensureLogDir();
    rotateIfNeeded();
    const lines = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
    fs.appendFileSync(TRACE_FILE, lines, "utf8");
  } catch (e) {
    console.warn("[Trace] Failed to write trace file:", e);
  }
}

export function logServerTrace(event: string, data?: Record<string, unknown>): void {
  writeTraceRecords([
    {
      serverTs: new Date().toISOString(),
      source: "server",
      event,
      ...(data ? { data } : {}),
    },
  ]);
}

export function summarizeSdp(sdpObj: unknown): Record<string, unknown> {
  if (!sdpObj || typeof sdpObj !== "object") return { valid: false };
  const s = (sdpObj as { type?: unknown; sdp?: unknown }).sdp;
  const type = (sdpObj as { type?: unknown }).type;
  if (typeof s !== "string") return { type, length: 0 };
  const lines = s.split(/\r?\n/);
  const media = lines.filter((l) => l.startsWith("m="));
  const directions = lines.filter((l) => /^a=(sendrecv|sendonly|recvonly|inactive)$/.test(l));
  const candidateLines = lines.filter((l) => l.startsWith("a=candidate:")).length;
  return {
    type,
    length: s.length,
    media,
    directions,
    candidateLines,
  };
}
