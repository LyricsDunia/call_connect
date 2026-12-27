interface ClientTraceEvent {
  ts: string;
  event: string;
  callId?: string;
  data?: Record<string, unknown>;
}

const SESSION_KEY = 'calling_app_session_token';
const USER_KEY = 'calling_app_username';
const FLUSH_INTERVAL_MS = 1500;
const MAX_BUFFER = 50;

let queue: ClientTraceEvent[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let currentCallId: string | undefined;

function getEndpoint(): string {
  const serverUrl = import.meta.env.VITE_SERVER_URL || window.location.origin;
  return `${serverUrl}/api/trace`;
}

function getPayload(events: ClientTraceEvent[]): string {
  return JSON.stringify({
    session: sessionStorage.getItem(SESSION_KEY) || undefined,
    username: localStorage.getItem(USER_KEY) || undefined,
    events,
  });
}

export function setTraceCallId(id: string | undefined): void {
  currentCallId = id;
}

export function flushTrace(useBeacon = false): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (queue.length === 0) return;

  const batch = queue.splice(0, MAX_BUFFER);
  const body = getPayload(batch);
  const url = getEndpoint();

  try {
    if (useBeacon && typeof navigator !== 'undefined' && navigator.sendBeacon) {
      const blob = new Blob([body], { type: 'application/json' });
      navigator.sendBeacon(url, blob);
    } else {
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: true,
      }).catch(() => {});
    }
  } catch {
    // Never break calling logic if trace upload fails
  }

  if (queue.length > 0) {
    scheduleFlush();
  }
}

function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => flushTrace(false), FLUSH_INTERVAL_MS);
}

export function traceEvent(event: string, data?: Record<string, unknown>, urgent = false): void {
  const entry: ClientTraceEvent = {
    ts: new Date().toISOString(),
    event,
    ...(currentCallId ? { callId: currentCallId } : {}),
    ...(data ? { data } : {}),
  };

  // Also keep in memory on window for quick inspection in DevTools
  try {
    const w = window as unknown as { __callTrace?: ClientTraceEvent[] };
    if (!w.__callTrace) w.__callTrace = [];
    w.__callTrace.push(entry);
    if (w.__callTrace.length > 500) w.__callTrace.shift();
  } catch {
    // ignore
  }

  queue.push(entry);
  if (urgent || queue.length >= MAX_BUFFER) {
    flushTrace(false);
  } else {
    scheduleFlush();
  }
}

export function summarizeCandidate(candidate: RTCIceCandidate | RTCIceCandidateInit): Record<string, unknown> {
  if ('type' in candidate && typeof candidate.type === 'string') {
    const c = candidate as RTCIceCandidate;
    return {
      type: c.type,
      protocol: c.protocol,
      port: c.port,
      addressKind: classifyAddress(c.address),
      sdpMid: c.sdpMid,
      component: c.component,
    };
  }
  const raw = typeof candidate.candidate === 'string' ? candidate.candidate : '';
  const parts = raw.split(/\s+/);
  // candidate:<foundation> <component> <proto> <priority> <ip> <port> typ <type> ...
  const typIdx = parts.indexOf('typ');
  return {
    protocol: parts[2] || null,
    port: parts[5] ? Number(parts[5]) : null,
    addressKind: classifyAddress(parts[4] || null),
    type: typIdx !== -1 ? parts[typIdx + 1] : null,
    sdpMid: candidate.sdpMid ?? null,
  };
}

function classifyAddress(addr: string | null | undefined): string {
  if (!addr) return 'empty';
  if (addr.endsWith('.local')) return 'mdns-local';
  if (addr.includes(':')) return 'ipv6';
  if (
    addr.startsWith('10.') ||
    addr.startsWith('192.168.') ||
    addr.startsWith('127.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(addr)
  ) {
    return 'ipv4-private';
  }
  return 'ipv4-public';
}

export function summarizeTrack(t: MediaStreamTrack): Record<string, unknown> {
  let settings: Record<string, unknown> | undefined;
  try {
    const s = t.getSettings();
    settings = {
      ...(s.width !== undefined ? { width: s.width } : {}),
      ...(s.height !== undefined ? { height: s.height } : {}),
      ...(s.frameRate !== undefined ? { frameRate: s.frameRate } : {}),
      ...(s.sampleRate !== undefined ? { sampleRate: s.sampleRate } : {}),
      ...(s.channelCount !== undefined ? { channelCount: s.channelCount } : {}),
      ...(s.facingMode !== undefined ? { facingMode: s.facingMode } : {}),
    };
  } catch {
    settings = undefined;
  }
  return {
    id: t.id.slice(0, 8),
    kind: t.kind,
    label: t.label?.slice(0, 40) || '',
    enabled: t.enabled,
    muted: t.muted,
    readyState: t.readyState,
    ...(settings ? { settings } : {}),
  };
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => flushTrace(true));
  window.addEventListener('pagehide', () => flushTrace(true));
}
