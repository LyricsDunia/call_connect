import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useCallback,
  ReactNode,
} from 'react';
import { socket } from '@/lib/socket';
import {
  flushTrace,
  setTraceCallId,
  summarizeCandidate,
  summarizeTrack,
  traceEvent,
} from '@/lib/trace';

export type CallType = 'video' | 'audio';
type CallState = 'idle' | 'calling' | 'receiving' | 'active';

interface RemoteUser {
  username: string;
  socketId: string;
}

interface CallContextType {
  currentUser: string | null;
  joinAsUser: (name: string) => void;
  leaveSession: () => void;
  callState: CallState;
  callType: CallType;
  remoteUser: RemoteUser | null;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  isPeerConnected: boolean;
  isMicMuted: boolean;
  isCameraOff: boolean;
  initiateCall: (user: RemoteUser, type: CallType) => void;
  acceptCall: () => void;
  rejectCall: () => void;
  endCall: () => void;
  toggleMic: () => void;
  toggleCamera: () => void;
}

const CallContext = createContext<CallContextType | null>(null);

// ── ICE / Connection config ────────────────────────────────────────────────
const getIceServers = (): RTCConfiguration => {
  const customIce = import.meta.env.VITE_ICE_SERVERS;
  if (customIce) {
    try {
      console.log('[WebRTC] Using custom ICE servers configuration.');
      return JSON.parse(customIce);
    } catch (e) {
      console.warn('[WebRTC] Failed to parse VITE_ICE_SERVERS environment variable', e);
    }
  }

  return {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ],
    iceCandidatePoolSize: 10,
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  };
};

const ICE_SERVERS = getIceServers();

// ── High-quality media constraints ─────────────────────────────────────────
const AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: 1,
};

const VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  width: { ideal: 1280, max: 1920 },
  height: { ideal: 720, max: 1080 },
  frameRate: { ideal: 30, max: 60 },
  facingMode: 'user',
};

const STORAGE_KEY = 'calling_app_username';
const SESSION_TOKEN_KEY = 'calling_app_session_token';
const ICE_FETCH_TIMEOUT_MS = 4500;
const CONNECTION_TIMEOUT_MS = 30000;
const DISCONNECT_GRACE_MS = 4000;
const MAX_ICE_RESTARTS = 3;

function getSessionToken(): string {
  let token = sessionStorage.getItem(SESSION_TOKEN_KEY);
  if (!token) {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      token = crypto.randomUUID();
    } else {
      token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
    }
    sessionStorage.setItem(SESSION_TOKEN_KEY, token);
  }
  return token;
}

function sanitizeRtcConfig(raw: unknown): RTCConfiguration {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const config: RTCConfiguration = {
    iceServers: Array.isArray(obj.iceServers) ? (obj.iceServers as RTCIceServer[]) : ICE_SERVERS.iceServers,
    iceCandidatePoolSize:
      typeof obj.iceCandidatePoolSize === 'number' ? obj.iceCandidatePoolSize : 10,
  };
  if (obj.bundlePolicy === 'balanced' || obj.bundlePolicy === 'max-compat' || obj.bundlePolicy === 'max-bundle') {
    config.bundlePolicy = obj.bundlePolicy;
  }
  if (obj.rtcpMuxPolicy === 'require') {
    config.rtcpMuxPolicy = obj.rtcpMuxPolicy;
  }
  return config;
}

// ── Ringtone via Web Audio API ─────────────────────────────────────────────
function playBeep(ctx: AudioContext, freq: number, dur: number, vol = 0.15) {
  if (ctx.state === 'closed') return;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.type = 'sine';
  osc.frequency.setValueAtTime(freq, ctx.currentTime);
  gain.gain.setValueAtTime(vol, ctx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + dur);
  osc.start(ctx.currentTime);
  osc.stop(ctx.currentTime + dur);
}

// ── Provider ───────────────────────────────────────────────────────────────
export const CallProvider = ({ children }: { children: ReactNode }) => {
  const [currentUser, setCurrentUser] = useState<string | null>(
    () => localStorage.getItem(STORAGE_KEY) || null,
  );

  const [callState, setCallState] = useState<CallState>('idle');
  const [callType, setCallType] = useState<CallType>('video');
  const [remoteUser, setRemoteUser] = useState<RemoteUser | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [isPeerConnected, setIsPeerConnected] = useState(false);
  const [isMicMuted, setIsMicMuted] = useState(false);
  const [isCameraOff, setIsCameraOff] = useState(false);

  // Mutable ref — read by single-registered socket handlers (no stale closures)
  const r = useRef({
    callState: 'idle' as CallState,
    callType: 'video' as CallType,
    pc: null as RTCPeerConnection | null,
    remoteSocketId: null as string | null,
    remoteUsername: null as string | null,
    localStream: null as MediaStream | null,
    pendingOffer: null as RTCSessionDescriptionInit | null,
    remoteDescSet: false,
    iceCandidateQueue: [] as RTCIceCandidateInit[],
    iceConfigCache: null as {
      config: RTCConfiguration;
      provider: string;
      expiresAt: number;
    } | null,
    iceConfigPromise: null as Promise<RTCConfiguration> | null,
    isPolite: false,
    makingOffer: false,
    isRestartingIce: false,
    iceRestartCount: 0,
  });

  const syncCallState = useCallback((s: CallState) => {
    r.current.callState = s;
    setCallState(s);
  }, []);

  const syncCallType = useCallback((t: CallType) => {
    r.current.callType = t;
    setCallType(t);
  }, []);

  // ── Ringtone ───────────────────────────────────────────────────────────
  const audioCtxRef = useRef<AudioContext | null>(null);
  const ringtoneRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const connectionTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disconnectGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statsIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopStatsPolling = useCallback(() => {
    if (statsIntervalRef.current) {
      clearInterval(statsIntervalRef.current);
      statsIntervalRef.current = null;
    }
  }, []);

  const startStatsPolling = useCallback(
    (pc: RTCPeerConnection) => {
      stopStatsPolling();
      const poll = async () => {
        if (r.current.pc !== pc || (pc.signalingState as RTCSignalingState) === 'closed') {
          stopStatsPolling();
          return;
        }
        try {
          const stats = await pc.getStats();
          let activePair: Record<string, unknown> | null = null;
          const inbound: Record<string, unknown>[] = [];
          const outbound: Record<string, unknown>[] = [];
          const candidates = new Map<string, Record<string, unknown>>();

          stats.forEach((report) => {
            if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
              candidates.set(report.id, {
                candidateType: report.candidateType,
                protocol: report.protocol,
                networkType: report.networkType,
              });
            }
          });

          stats.forEach((report) => {
            if (
              report.type === 'candidate-pair' &&
              (report.nominated || report.state === 'succeeded')
            ) {
              const local = candidates.get(report.localCandidateId) || {};
              const remote = candidates.get(report.remoteCandidateId) || {};
              activePair = {
                state: report.state,
                nominated: report.nominated,
                bytesSent: report.bytesSent,
                bytesReceived: report.bytesReceived,
                rttMs:
                  typeof report.currentRoundTripTime === 'number'
                    ? Math.round(report.currentRoundTripTime * 1000)
                    : null,
                local,
                remote,
              };
            } else if (report.type === 'inbound-rtp' && (report.kind === 'audio' || report.kind === 'video')) {
              inbound.push({
                kind: report.kind,
                packetsReceived: report.packetsReceived,
                bytesReceived: report.bytesReceived,
                packetsLost: report.packetsLost,
                ...(report.kind === 'video'
                  ? {
                      framesDecoded: report.framesDecoded,
                      framesDropped: report.framesDropped,
                      frameWidth: report.frameWidth,
                      frameHeight: report.frameHeight,
                    }
                  : {
                      audioLevel: report.audioLevel,
                    }),
              });
            } else if (report.type === 'outbound-rtp' && (report.kind === 'audio' || report.kind === 'video')) {
              outbound.push({
                kind: report.kind,
                packetsSent: report.packetsSent,
                bytesSent: report.bytesSent,
                ...(report.kind === 'video'
                  ? {
                      framesEncoded: report.framesEncoded,
                      frameWidth: report.frameWidth,
                      frameHeight: report.frameHeight,
                    }
                  : {}),
              });
            }
          });

          traceEvent('rtc_stats', {
            iceState: pc.iceConnectionState,
            connState: pc.connectionState,
            sigState: pc.signalingState,
            activePair,
            inbound,
            outbound,
          });
        } catch (e) {
          traceEvent('rtc_stats_error', { error: String(e) });
        }
      };

      statsIntervalRef.current = setInterval(() => {
        void poll();
      }, 2000);
      void poll();
    },
    [stopStatsPolling],
  );

  const stopRingtone = useCallback(() => {
    if (ringtoneRef.current) {
      clearInterval(ringtoneRef.current);
      ringtoneRef.current = null;
    }
    if (audioCtxRef.current) {
      const ctx = audioCtxRef.current;
      audioCtxRef.current = null;
      if (ctx.state !== 'closed') {
        void ctx.close().catch(() => {});
      }
    }
  }, []);

  const startRingtone = useCallback(
    (type: 'outgoing' | 'incoming') => {
      stopRingtone();
      const getCtx = () => {
        if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
          audioCtxRef.current = new AudioContext();
        }
        if (audioCtxRef.current.state === 'suspended')
          audioCtxRef.current.resume();
        return audioCtxRef.current;
      };
      const play = () => {
        const ctx = getCtx();
        if (type === 'incoming') {
          playBeep(ctx, 440, 0.4, 0.2);
          setTimeout(() => playBeep(ctx, 480, 0.4, 0.2), 200);
        } else {
          playBeep(ctx, 480, 1.2, 0.12);
        }
      };
      play();
      ringtoneRef.current = setInterval(
        play,
        type === 'incoming' ? 2500 : 4000,
      );
    },
    [stopRingtone],
  );

  // ── Cleanup helpers ────────────────────────────────────────────────────
  const closePeerConnection = useCallback(() => {
    stopStatsPolling();
    if (r.current.pc) {
      r.current.pc.close();
      r.current.pc = null;
    }
    r.current.remoteDescSet = false;
    r.current.iceCandidateQueue = [];
  }, [stopStatsPolling]);

  const stopLocalTracks = useCallback(() => {
    r.current.localStream?.getTracks().forEach((t) => t.stop());
    r.current.localStream = null;
    setLocalStream(null);
    setRemoteStream(null);
    setIsMicMuted(false);
    setIsCameraOff(false);
  }, []);

  const clearDisconnectGrace = useCallback(() => {
    if (disconnectGraceTimerRef.current) {
      clearTimeout(disconnectGraceTimerRef.current);
      disconnectGraceTimerRef.current = null;
    }
  }, []);

  const clearConnectionTimeout = useCallback(() => {
    clearDisconnectGrace();
    if (connectionTimeoutRef.current) {
      clearTimeout(connectionTimeoutRef.current);
      connectionTimeoutRef.current = null;
    }
  }, [clearDisconnectGrace]);

  const reset = useCallback(() => {
    if (r.current.callState === 'idle' && !r.current.pc && !r.current.remoteSocketId) {
      return;
    }
    traceEvent('call_reset', { prevState: r.current.callState }, true);
    clearConnectionTimeout();
    stopRingtone();
    closePeerConnection();
    stopLocalTracks();
    r.current.remoteSocketId = null;
    r.current.remoteUsername = null;
    r.current.pendingOffer = null;
    r.current.isPolite = false;
    r.current.makingOffer = false;
    r.current.isRestartingIce = false;
    r.current.iceRestartCount = 0;
    setTraceCallId(undefined);
    flushTrace(false);
    setIsPeerConnected(false);
    setRemoteUser(null);
    syncCallState('idle');
    syncCallType('video');
  }, [
    clearConnectionTimeout,
    stopRingtone,
    closePeerConnection,
    stopLocalTracks,
    syncCallState,
    syncCallType,
  ]);

  const ensureIceConfig = useCallback(async (forceRefresh = false): Promise<RTCConfiguration> => {
    const cache = r.current.iceConfigCache;
    if (!forceRefresh && cache && Date.now() < cache.expiresAt) {
      return cache.config;
    }
    if (r.current.iceConfigPromise) {
      return r.current.iceConfigPromise;
    }

    const fetchPromise = (async () => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), ICE_FETCH_TIMEOUT_MS);
      try {
        const serverUrl = import.meta.env.VITE_SERVER_URL || window.location.origin;
        console.log('[WebRTC] Fetching ICE/TURN configuration from backend:', `${serverUrl}/api/ice-servers`);
        const response = await fetch(`${serverUrl}/api/ice-servers`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const data = (await response.json()) as Record<string, unknown>;
        const provider = typeof data.provider === 'string' ? data.provider : 'unknown';
        const config = sanitizeRtcConfig(data);
        const rawTtl = typeof data.ttlSeconds === 'number' ? data.ttlSeconds : 3000;
        const ttlMs =
          provider === 'stun-only'
            ? 60_000
            : Math.min(Math.max(rawTtl - 60, 30), 3600) * 1000;
        r.current.iceConfigCache = {
          config,
          provider,
          expiresAt: Date.now() + ttlMs,
        };
        console.log(`[WebRTC] Loaded ICE config (provider=${provider}, refreshIn=${Math.round(ttlMs / 1000)}s).`);
        traceEvent('ice_config_loaded', {
          provider,
          serverCount: Array.isArray(config.iceServers) ? config.iceServers.length : 0,
          hasTurn: Array.isArray(config.iceServers)
            ? config.iceServers.some((s) => {
                const u = Array.isArray(s.urls) ? s.urls : [s.urls];
                return u.some((url) => typeof url === 'string' && /^turns?:/i.test(url));
              })
            : false,
          diagnostic: data.diagnostic ?? null,
        }, true);
        return config;
      } catch (e) {
        console.error('[WebRTC] Failed to load ICE servers from backend, using fallback:', e);
        traceEvent('ice_config_failed', { error: String(e) }, true);
        return r.current.iceConfigCache?.config || ICE_SERVERS;
      } finally {
        clearTimeout(timeoutId);
        r.current.iceConfigPromise = null;
      }
    })();

    r.current.iceConfigPromise = fetchPromise;
    return fetchPromise;
  }, []);

  const startConnectionTimeout = useCallback(() => {
    if (connectionTimeoutRef.current) {
      clearTimeout(connectionTimeoutRef.current);
    }
    connectionTimeoutRef.current = setTimeout(() => {
      const pc = r.current.pc;
      if (
        pc &&
        pc.connectionState !== 'connected' &&
        pc.iceConnectionState !== 'connected' &&
        pc.iceConnectionState !== 'completed'
      ) {
        console.warn('[WebRTC] Connection timeout reached (30s). Resetting call.');
        const provider = r.current.iceConfigCache?.provider;
        alert(
          provider === 'stun-only'
            ? 'Could not establish call connection across networks. No active TURN relay server is configured on the backend.'
            : 'Could not establish call connection across networks. Please check your connection and TURN server status, then try again.',
        );
        reset();
      }
    }, CONNECTION_TIMEOUT_MS);
  }, [reset]);

  // ── ICE candidate queue helper ─────────────────────────────────────────
  const flushQueue = useCallback(async (pc: RTCPeerConnection) => {
    const queue = r.current.iceCandidateQueue;
    r.current.iceCandidateQueue = [];
    for (const c of queue) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(c));
      } catch (e) {
        console.warn('[ICE] flush error', e);
      }
    }
  }, []);

  const attemptIceRestart = useCallback(async () => {
    const pc = r.current.pc;
    const targetSocketId = r.current.remoteSocketId;
    if (
      !pc ||
      pc.signalingState === 'closed' ||
      !targetSocketId ||
      (r.current.callState !== 'active' && r.current.callState !== 'calling') ||
      r.current.isRestartingIce ||
      r.current.makingOffer
    ) {
      return;
    }

    if (r.current.iceRestartCount >= MAX_ICE_RESTARTS) {
      console.warn(`[ICE] Exhausted ${MAX_ICE_RESTARTS} ICE restart attempts. Resetting call.`);
      alert('Call connection was lost and could not be recovered.');
      reset();
      return;
    }

    r.current.iceRestartCount += 1;
    r.current.isRestartingIce = true;
    r.current.makingOffer = true;
    console.warn(`[ICE] Starting ICE restart attempt ${r.current.iceRestartCount}/${MAX_ICE_RESTARTS}...`);
    startConnectionTimeout();

    try {
      const cache = r.current.iceConfigCache;
      const needsRefresh = !cache || Date.now() >= cache.expiresAt - 60_000;
      const freshConfig = await ensureIceConfig(needsRefresh);
      if (r.current.pc !== pc || (pc.signalingState as RTCSignalingState) === 'closed') return;
      try {
        pc.setConfiguration(freshConfig);
      } catch (cfgErr) {
        console.warn('[ICE] setConfiguration skipped during restart:', cfgErr);
      }

      if (pc.signalingState !== 'stable') {
        console.log(`[ICE] Deferring restart — signalingState is ${pc.signalingState}`);
        return;
      }

      const offer = await pc.createOffer({ iceRestart: true });
      if (r.current.pc !== pc || pc.signalingState !== 'stable') return;
      await pc.setLocalDescription(offer);

      if (r.current.remoteSocketId) {
        socket.emit('renegotiate-offer', {
          to: r.current.remoteSocketId,
          offer: pc.localDescription,
        });
      }
    } catch (e) {
      console.error('[ICE] Restart error:', e);
    } finally {
      r.current.makingOffer = false;
      r.current.isRestartingIce = false;
    }
  }, [ensureIceConfig, reset, startConnectionTimeout]);

  const createPC = useCallback((iceConfig?: RTCConfiguration): RTCPeerConnection => {
    const savedQueue = [...r.current.iceCandidateQueue];
    closePeerConnection();
    const config = iceConfig || r.current.iceConfigCache?.config || ICE_SERVERS;
    console.log('[WebRTC] Initializing RTCPeerConnection with config:', config);
    const pc = new RTCPeerConnection(config);
    r.current.pc = pc;
    r.current.remoteDescSet = false;
    r.current.iceCandidateQueue = savedQueue;
    r.current.iceRestartCount = 0;
    r.current.isRestartingIce = false;
    r.current.makingOffer = false;

    traceEvent('pc_created', {
      provider: r.current.iceConfigCache?.provider || 'static-fallback',
      isPolite: r.current.isPolite,
      savedQueueLen: savedQueue.length,
    }, true);

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        const c = event.candidate;
        console.log(`[ICE Candidate] type=${c.type} proto=${c.protocol} addr=${c.address}`);
        if (c.type === 'relay') {
          console.log('[ICE] TURN relay candidate discovered! Cross-network traversal available.');
        }
        traceEvent('ice_local_candidate', summarizeCandidate(c));
        if (r.current.remoteSocketId) {
          socket.emit('ice-candidate', {
            to: r.current.remoteSocketId,
            candidate: c.toJSON(),
          });
        }
      } else {
        console.log('[ICE] Candidate gathering complete.');
        traceEvent('ice_gathering_complete');
      }
    };

    pc.onicecandidateerror = (event) => {
      const e = event as RTCPeerConnectionIceErrorEvent;
      traceEvent('ice_candidate_error', {
        errorCode: e.errorCode,
        errorText: e.errorText,
        url: e.url,
      });
    };

    pc.onicegatheringstatechange = () => {
      traceEvent('ice_gathering_state', { state: pc.iceGatheringState });
    };

    pc.onsignalingstatechange = () => {
      traceEvent('signaling_state', { state: pc.signalingState });
    };

    pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState;
      console.log('[ICE]', state);
      traceEvent('ice_connection_state', { state }, state === 'failed' || state === 'connected');
      if (state === 'connected' || state === 'completed') {
        clearConnectionTimeout();
        r.current.iceRestartCount = 0;
        r.current.isRestartingIce = false;
        setIsPeerConnected(true);
      } else if (state === 'disconnected') {
        setIsPeerConnected(false);
        if (!disconnectGraceTimerRef.current) {
          disconnectGraceTimerRef.current = setTimeout(() => {
            disconnectGraceTimerRef.current = null;
            if (
              r.current.pc === pc &&
              (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed')
            ) {
              void attemptIceRestart();
            }
          }, DISCONNECT_GRACE_MS);
        }
      } else if (state === 'failed') {
        setIsPeerConnected(false);
        clearDisconnectGrace();
        void attemptIceRestart();
      } else if (state === 'closed') {
        setIsPeerConnected(false);
      }
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      console.log('[Peer]', state);
      traceEvent('peer_connection_state', { state }, state === 'failed' || state === 'connected' || state === 'closed');
      if (state === 'connected') {
        clearConnectionTimeout();
        r.current.iceRestartCount = 0;
        r.current.isRestartingIce = false;
        setIsPeerConnected(true);
      } else if (state === 'failed') {
        setIsPeerConnected(false);
        console.warn('[Peer] Connection failed — attempting ICE restart recovery.');
        clearDisconnectGrace();
        void attemptIceRestart();
      } else if (state === 'disconnected') {
        setIsPeerConnected(false);
      } else if (state === 'closed') {
        setIsPeerConnected(false);
        console.warn('[Peer] Connection closed. Resetting call state.');
        clearConnectionTimeout();
        reset();
      }
    };

    // Always create a new MediaStream on every ontrack so React's Object.is
    // comparison detects the change and triggers a re-render.
    const inbound = new MediaStream();
    pc.ontrack = (event) => {
      console.log('[ontrack]', event.track.kind, 'streams:', event.streams.length);
      let nextStream: MediaStream;
      if (event.streams[0]) {
        nextStream = new MediaStream(event.streams[0].getTracks());
      } else {
        inbound.addTrack(event.track);
        nextStream = new MediaStream(inbound.getTracks());
      }
      traceEvent('pc_ontrack', {
        track: summarizeTrack(event.track),
        streamsCount: event.streams.length,
        remoteTracks: nextStream.getTracks().map(summarizeTrack),
      }, true);
      event.track.onmute = () => traceEvent('remote_track_muted', { kind: event.track.kind });
      event.track.onunmute = () => traceEvent('remote_track_unmuted', { kind: event.track.kind });
      event.track.onended = () => traceEvent('remote_track_ended', { kind: event.track.kind });
      setRemoteStream(nextStream);
    };

    startStatsPolling(pc);
    return pc;
  }, [attemptIceRestart, closePeerConnection, clearConnectionTimeout, clearDisconnectGrace, reset, startStatsPolling]);

  // ── Media acquisition ──────────────────────────────────────────────────
  const getMedia = useCallback(
    async (type: CallType): Promise<MediaStream | null> => {
      console.log('[getMedia] Starting media acquisition, requested type:', type);
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        console.error('[getMedia] mediaDevices.getUserMedia is NOT supported in this context!');
        traceEvent('media_unsupported', {
          isSecureContext: window.isSecureContext,
          protocol: window.location.protocol,
          hasMediaDevices: Boolean(navigator.mediaDevices),
        }, true);
        return null;
      }
      if (type === 'audio') {
        const attempts: MediaStreamConstraints[] = [
          { audio: AUDIO_CONSTRAINTS, video: false },
          { audio: true, video: false },
        ];
        for (const c of attempts) {
          try {
            console.log('[getMedia] Attempting audio constraint:', c);
            const stream = await navigator.mediaDevices.getUserMedia(c);
            console.log('[getMedia] Audio acquisition succeeded!');
            traceEvent('media_acquired', {
              requested: 'audio',
              tracks: stream.getTracks().map(summarizeTrack),
            }, true);
            r.current.localStream = stream;
            setLocalStream(stream);
            return stream;
          } catch (e) {
            console.warn('[Media] audio attempt failed', c, e);
            traceEvent('media_attempt_failed', {
              requested: 'audio',
              errorName: (e as Error)?.name,
              errorMessage: (e as Error)?.message,
            });
          }
        }
      } else {
        // Video + audio — fall back to audio-only if no camera
        const attempts: MediaStreamConstraints[] = [
          { audio: AUDIO_CONSTRAINTS, video: VIDEO_CONSTRAINTS },
          { audio: AUDIO_CONSTRAINTS, video: true },
          { audio: true, video: true },
          { audio: true, video: false },
        ];
        for (const c of attempts) {
          try {
            console.log('[getMedia] Attempting video/audio constraint:', c);
            const stream = await navigator.mediaDevices.getUserMedia(c);
            console.log('[getMedia] Video/audio acquisition succeeded! Has video tracks:', stream.getVideoTracks().length > 0);
            traceEvent('media_acquired', {
              requested: 'video',
              fallbackAudioOnly: !c.video,
              tracks: stream.getTracks().map(summarizeTrack),
            }, true);
            r.current.localStream = stream;
            setLocalStream(stream);
            return stream;
          } catch (e) {
            console.warn('[Media] video attempt failed', c, e);
            traceEvent('media_attempt_failed', {
              requested: 'video',
              hadVideoConstraint: Boolean(c.video),
              errorName: (e as Error)?.name,
              errorMessage: (e as Error)?.message,
            });
          }
        }
      }
      console.error('[Media] Could not get any media stream');
      traceEvent('media_failed_all', { requested: type }, true);
      return null;
    },
    [],
  );

  // ── Socket connection ──────────────────────────────────────────────────
  const connectSocket = useCallback((username: string) => {
    if (socket.connected) {
      socket.emit('join', username, getSessionToken());
    } else {
      socket.connect();
    }
  }, []);

  const joinAsUser = useCallback(
    (name: string) => {
      localStorage.setItem(STORAGE_KEY, name);
      setCurrentUser(name);
      connectSocket(name);
    },
    [connectSocket],
  );

  const leaveSession = useCallback(() => {
    localStorage.removeItem(STORAGE_KEY);
    sessionStorage.removeItem(SESSION_TOKEN_KEY);
    setCurrentUser(null);
    reset();
    socket.disconnect();
  }, [reset]);

  // Restore session and warm dynamic ICE configuration cache on mount
  useEffect(() => {
    if (currentUser) connectSocket(currentUser);
    void ensureIceConfig();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Socket event listeners — registered ONCE ──────────────────────────
  useEffect(() => {
    const onConnect = () => {
      const username = localStorage.getItem(STORAGE_KEY);
      if (username) {
        socket.emit('join', username, getSessionToken());
      }
    };

    const onIncomingCall = ({
      from,
      fromUsername,
      offer,
      callType: incomingType,
    }: {
      from: string;
      fromUsername: string;
      offer: RTCSessionDescriptionInit;
      callType: CallType;
    }) => {
      console.log('[onIncomingCall] Received incoming-call event! from:', fromUsername, 'fromSocket:', from, 'type:', incomingType, 'current state:', r.current.callState);
      if (r.current.callState !== 'idle') {
        console.warn('[onIncomingCall] Rejecting call: client is not in idle state. State:', r.current.callState);
        socket.emit('reject-call', { to: from });
        return;
      }
      r.current.remoteSocketId = from;
      r.current.remoteUsername = fromUsername;
      r.current.pendingOffer = offer;
      r.current.isPolite = true;
      setTraceCallId(`${fromUsername}-${Date.now()}`);
      traceEvent('incoming_call', { fromSocket: from, fromUsername, callType: incomingType }, true);
      syncCallType(incomingType ?? 'video');
      setRemoteUser({ socketId: from, username: fromUsername });
      console.log('[onIncomingCall] transitioning state to receiving...');
      syncCallState('receiving');
      console.log('[onIncomingCall] starting incoming ringtone...');
      startRingtone('incoming');
    };

    const onCallAnswered = async ({
      answer,
    }: {
      answer: RTCSessionDescriptionInit;
    }) => {
      const pc = r.current.pc;
      if (!pc) return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(answer));
        r.current.remoteDescSet = true;
        await flushQueue(pc);
        stopRingtone();
        syncCallState('active');
        startConnectionTimeout();
      } catch (e) {
        console.error('[WS] call-answered error', e);
        reset();
      }
    };

    const onRenegotiateOffer = async ({
      from,
      offer,
    }: {
      from: string;
      offer: RTCSessionDescriptionInit;
    }) => {
      const pc = r.current.pc;
      if (!pc || pc.signalingState === 'closed') return;
      if (r.current.callState !== 'active' && r.current.callState !== 'calling') return;

      try {
        r.current.remoteSocketId = from;
        const offerCollision = r.current.makingOffer || pc.signalingState !== 'stable';
        if (offerCollision && !r.current.isPolite) {
          console.log('[ICE] Ignoring colliding renegotiation offer (impolite peer).');
          return;
        }
        if (offerCollision) {
          console.log('[ICE] Rolling back local offer to accept renegotiation offer (polite peer).');
          await pc.setLocalDescription({ type: 'rollback' });
        }
        await pc.setRemoteDescription(new RTCSessionDescription(offer));
        r.current.remoteDescSet = true;
        await flushQueue(pc);

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (r.current.remoteSocketId) {
          socket.emit('renegotiate-answer', {
            to: r.current.remoteSocketId,
            answer: pc.localDescription,
          });
        }
        if (pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed') {
          startConnectionTimeout();
        }
      } catch (e) {
        console.error('[ICE] renegotiate-offer error:', e);
      }
    };

    const onRenegotiateAnswer = async ({
      answer,
    }: {
      answer: RTCSessionDescriptionInit;
    }) => {
      const pc = r.current.pc;
      if (!pc || pc.signalingState !== 'have-local-offer') return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(answer));
        r.current.remoteDescSet = true;
        await flushQueue(pc);
      } catch (e) {
        console.error('[ICE] renegotiate-answer error:', e);
      }
    };

    const onPeerReconnected = ({
      username,
      newSocketId,
    }: {
      username: string;
      newSocketId: string;
    }) => {
      if (
        r.current.callState === 'idle' ||
        !r.current.remoteUsername ||
        r.current.remoteUsername.toLowerCase() !== username.toLowerCase()
      ) {
        return;
      }
      console.log(`[WS] Peer ${username} reconnected with new socketId: ${newSocketId}`);
      r.current.remoteSocketId = newSocketId;
      setRemoteUser((prev) =>
        prev ? { ...prev, socketId: newSocketId } : { username, socketId: newSocketId },
      );

      const pc = r.current.pc;
      if (
        pc &&
        (pc.iceConnectionState === 'disconnected' ||
          pc.iceConnectionState === 'failed' ||
          pc.connectionState === 'failed')
      ) {
        void attemptIceRestart();
      }
    };

    const onIceCandidate = async ({
      candidate,
    }: {
      candidate: RTCIceCandidateInit;
    }) => {
      if (!candidate) return;
      const pc = r.current.pc;
      if (!pc || !r.current.remoteDescSet) {
        r.current.iceCandidateQueue.push(candidate);
        traceEvent('ice_remote_candidate_queued', {
          ...summarizeCandidate(candidate),
          queueLen: r.current.iceCandidateQueue.length,
        });
        return;
      }
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
        traceEvent('ice_remote_candidate_added', summarizeCandidate(candidate));
      } catch (e) {
        console.warn('[ICE] addIceCandidate error', e);
        traceEvent('ice_remote_candidate_error', { error: String(e) });
      }
    };

    const onCallEnded = () => reset();
    const onCallRejected = () => {
      stopRingtone();
      reset();
    };

    socket.on('connect', onConnect);
    socket.on('incoming-call', onIncomingCall);
    socket.on('call-answered', onCallAnswered);
    socket.on('renegotiate-offer', onRenegotiateOffer);
    socket.on('renegotiate-answer', onRenegotiateAnswer);
    socket.on('peer-reconnected', onPeerReconnected);
    socket.on('ice-candidate', onIceCandidate);
    socket.on('call-ended', onCallEnded);
    socket.on('call-rejected', onCallRejected);

    if (socket.connected) {
      onConnect();
    }

    return () => {
      socket.off('connect', onConnect);
      socket.off('incoming-call', onIncomingCall);
      socket.off('call-answered', onCallAnswered);
      socket.off('renegotiate-offer', onRenegotiateOffer);
      socket.off('renegotiate-answer', onRenegotiateAnswer);
      socket.off('peer-reconnected', onPeerReconnected);
      socket.off('ice-candidate', onIceCandidate);
      socket.off('call-ended', onCallEnded);
      socket.off('call-rejected', onCallRejected);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Call actions ───────────────────────────────────────────────────────
  const initiateCall = useCallback(
    async (user: RemoteUser, type: CallType) => {
      if (r.current.callState !== 'idle') {
        console.warn('[initiateCall] Already in a call, ignoring.');
        return;
      }
      console.log('[initiateCall] user:', user, 'type:', type);
      r.current.remoteSocketId = user.socketId;
      r.current.remoteUsername = user.username;
      r.current.isPolite = false;
      setTraceCallId(`${user.username}-${Date.now()}`);
      traceEvent('initiate_call', { toSocket: user.socketId, toUser: user.username, callType: type }, true);
      syncCallType(type);
      setRemoteUser(user);
      syncCallState('calling');
      startRingtone('outgoing');

      // Always await ICE config before creating RTCPeerConnection so TURN credentials are ready
      const [stream, iceConfig] = await Promise.all([
        getMedia(type),
        ensureIceConfig(),
      ]);

      if (!stream) {
        console.error('[initiateCall] failed to get local stream');
        reset();
        return;
      }
      if ((r.current.callState as CallState) !== 'calling' || !r.current.remoteSocketId) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      console.log('[initiateCall] local stream & ICE config acquired, setting up peer connection...');
      const pc = createPC(iceConfig);
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));

      try {
        r.current.makingOffer = true;
        console.log('[initiateCall] creating offer...');
        const offer = await pc.createOffer();
        if (r.current.pc !== pc || (r.current.callState as CallState) !== 'calling') return;
        await pc.setLocalDescription(offer);

        console.log('[initiateCall] sending offer to server for socketId:', r.current.remoteSocketId);
        socket.emit('call-user', {
          to: r.current.remoteSocketId,
          offer: pc.localDescription,
          callType: type,
        });
      } catch (e) {
        console.error('[initiateCall] offer creation failed:', e);
        reset();
      } finally {
        r.current.makingOffer = false;
      }
    },
    [startRingtone, getMedia, ensureIceConfig, createPC, reset, syncCallState, syncCallType],
  );

  const acceptCall = useCallback(async () => {
    console.log('[acceptCall] accepting call, remoteSocketId:', r.current.remoteSocketId);
    stopRingtone();
    const offer = r.current.pendingOffer;
    const type = r.current.callType;
    if (!offer || r.current.callState !== 'receiving') {
      console.error('[acceptCall] no pending offer found!');
      return;
    }

    r.current.isPolite = true;

    // Always await ICE config before creating RTCPeerConnection so TURN credentials are ready
    const [stream, iceConfig] = await Promise.all([
      getMedia(type),
      ensureIceConfig(),
    ]);

    if (!stream) {
      console.error('[acceptCall] failed to get local stream');
      if (r.current.remoteSocketId)
        socket.emit('reject-call', { to: r.current.remoteSocketId });
      reset();
      return;
    }
    if (r.current.callState !== 'receiving' || !r.current.remoteSocketId) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    console.log('[acceptCall] local stream & ICE config acquired, setting up peer connection...');
    const pc = createPC(iceConfig);
    stream.getTracks().forEach((track) => pc.addTrack(track, stream));

    try {
      await pc.setRemoteDescription(new RTCSessionDescription(offer));
      r.current.remoteDescSet = true;
      await flushQueue(pc);

      console.log('[acceptCall] creating answer...');
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      if (!r.current.remoteSocketId) return;
      console.log('[acceptCall] sending answer to server for socketId:', r.current.remoteSocketId);
      socket.emit('answer-call', {
        to: r.current.remoteSocketId,
        answer: pc.localDescription,
      });
      syncCallState('active');
      startConnectionTimeout();
    } catch (e) {
      console.error('[acceptCall] answer creation failed:', e);
      reset();
    }
  }, [stopRingtone, getMedia, ensureIceConfig, createPC, flushQueue, reset, syncCallState, startConnectionTimeout]);

  const rejectCall = useCallback(() => {
    if (r.current.remoteSocketId)
      socket.emit('reject-call', { to: r.current.remoteSocketId });
    reset();
  }, [reset]);

  const endCall = useCallback(() => {
    if (r.current.remoteSocketId)
      socket.emit('end-call', { to: r.current.remoteSocketId });
    reset();
  }, [reset]);

  const toggleMic = useCallback(() => {
    const stream = r.current.localStream;
    if (!stream) return;
    const track = stream.getAudioTracks()[0];
    if (track) {
      track.enabled = !track.enabled;
      setIsMicMuted(!track.enabled);
    }
  }, []);

  const toggleCamera = useCallback(() => {
    const stream = r.current.localStream;
    if (!stream) return;
    const track = stream.getVideoTracks()[0];
    if (track) {
      track.enabled = !track.enabled;
      setIsCameraOff(!track.enabled);
    }
  }, []);

  return (
    <CallContext.Provider
      value={{
        currentUser,
        joinAsUser,
        leaveSession,
        callState,
        callType,
        remoteUser,
        localStream,
        remoteStream,
        isPeerConnected,
        isMicMuted,
        isCameraOff,
        initiateCall,
        acceptCall,
        rejectCall,
        endCall,
        toggleMic,
        toggleCamera,
      }}
    >
      {children}
    </CallContext.Provider>
  );
};

export const useCallContext = () => {
  const ctx = useContext(CallContext);
  if (!ctx) throw new Error('useCallContext must be used within CallProvider');
  return ctx;
};
