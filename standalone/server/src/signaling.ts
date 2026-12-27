import { Server as HttpServer } from "http";
import { Server as SocketIOServer, Socket } from "socket.io";
import { logServerTrace, summarizeSdp } from "./trace.js";

interface OnlineUser {
  username: string;
  socketId: string;
  joinedAt: Date;
}

interface SessionState {
  username: string;
  socketId: string;
  peerSessionToken: string | null;
  disconnectedAt: number | null;
}

const SESSION_TTL_MS = 120_000;
const onlineUsers = new Map<string, OnlineUser>();
const activeSessions = new Map<string, SessionState>();
const socketToSession = new Map<string, string>();

// Rate-limit control events (join, call, answer, etc.) but NOT ice-candidate.
// ICE negotiation generates 20-30 candidates/sec — rate limiting them kills calls.
interface RateLimitState {
  tokens: number;
  lastRefill: number;
}
const rateLimits = new Map<string, RateLimitState>();
function isControlRateLimited(socketId: string): boolean {
  const now = Date.now();
  let state = rateLimits.get(socketId);
  if (!state) {
    state = { tokens: 5, lastRefill: now };
    rateLimits.set(socketId, state);
  }

  // Refill tokens: 1 token per 200ms (5 tokens/sec max sustained) up to max 5 tokens
  const elapsed = now - state.lastRefill;
  if (elapsed > 200) {
    const refill = Math.floor(elapsed / 200);
    state.tokens = Math.min(5, state.tokens + refill);
    state.lastRefill = now - (elapsed % 200);
  }

  if (state.tokens < 1) {
    return true; // rate limited
  }

  state.tokens -= 1;
  return false;
}

function sanitizeUsername(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_\-. ]/g, "")
    .slice(0, 20);
  return cleaned.length >= 2 ? cleaned : null;
}

function sanitizeSessionToken(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim();
  if (cleaned.length < 16 || cleaned.length > 64) return null;
  return /^[a-zA-Z0-9_-]+$/.test(cleaned) ? cleaned : null;
}

// Socket.io v4 IDs are ~20-char base64url strings
function isValidSocketId(id: unknown): id is string {
  return typeof id === "string" && id.length >= 10 && id.length <= 30;
}

function pruneExpiredSessions(): void {
  const now = Date.now();
  for (const [token, session] of activeSessions.entries()) {
    if (session.disconnectedAt !== null && now - session.disconnectedAt > SESSION_TTL_MS) {
      if (session.peerSessionToken) {
        const peer = activeSessions.get(session.peerSessionToken);
        if (peer && peer.peerSessionToken === token) {
          peer.peerSessionToken = null;
        }
      }
      activeSessions.delete(token);
    }
  }
}

function clearCallPairing(socketId: string, targetSocketId: string): void {
  const senderToken = socketToSession.get(socketId);
  const targetToken = socketToSession.get(targetSocketId);
  if (senderToken) {
    const s = activeSessions.get(senderToken);
    if (s && s.peerSessionToken === targetToken) s.peerSessionToken = null;
  }
  if (targetToken) {
    const t = activeSessions.get(targetToken);
    if (t && t.peerSessionToken === senderToken) t.peerSessionToken = null;
  }
}

function isAuthorizedPeer(senderSocketId: string, targetSocketId: string): boolean {
  const senderToken = socketToSession.get(senderSocketId);
  const targetToken = socketToSession.get(targetSocketId);
  if (!senderToken || !targetToken) return true; // backwards compatibility with tokenless clients
  const senderSession = activeSessions.get(senderToken);
  if (!senderSession) return false;
  return senderSession.peerSessionToken === targetToken;
}

export function getOnlineUsers(): OnlineUser[] {
  return Array.from(onlineUsers.values());
}

export function setupSignaling(httpServer: HttpServer): SocketIOServer {
  const io = new SocketIOServer(httpServer, {
    cors: { origin: "*", methods: ["GET", "POST"] },
    path: "/api/socket.io",
    maxHttpBufferSize: 1e6, // 1 MB — enough for ICE candidates + SDP
    pingTimeout: 30000,
    pingInterval: 25000,
  });

  io.on("connection", (socket: Socket) => {
    console.log(`Socket connected: ${socket.id}`);
    let joined = false;

    socket.on("join", (rawUsername: unknown, rawSessionToken?: unknown) => {
      if (joined || isControlRateLimited(socket.id)) return;
      pruneExpiredSessions();
      const username = sanitizeUsername(rawUsername);
      if (!username) return;

      const sessionToken = sanitizeSessionToken(rawSessionToken);
      const existingSession = sessionToken ? activeSessions.get(sessionToken) : undefined;

      // Evict any existing socket mapping for this username (e.g. from a crashed session)
      for (const [sid, user] of onlineUsers.entries()) {
        if (sid !== socket.id && user.username.toLowerCase() === username.toLowerCase()) {
          onlineUsers.delete(sid);
          socketToSession.delete(sid);
          console.log(`Evicted duplicate/zombie session for user: ${username} (${sid})`);
        }
      }

      joined = true;
      onlineUsers.set(socket.id, {
        username,
        socketId: socket.id,
        joinedAt: new Date(),
      });

      if (sessionToken) {
        if (existingSession) {
          existingSession.username = username;
          existingSession.socketId = socket.id;
          existingSession.disconnectedAt = null;
          socketToSession.set(socket.id, sessionToken);

          if (existingSession.peerSessionToken) {
            const peer = activeSessions.get(existingSession.peerSessionToken);
            if (peer && onlineUsers.has(peer.socketId)) {
              console.log(
                `[WS Server] Rebound reconnected session for ${username} -> ${socket.id} (peer: ${peer.username} / ${peer.socketId})`,
              );
              io.to(peer.socketId).emit("peer-reconnected", {
                username,
                newSocketId: socket.id,
              });
              socket.emit("peer-reconnected", {
                username: peer.username,
                newSocketId: peer.socketId,
              });
            }
          }
        } else {
          activeSessions.set(sessionToken, {
            username,
            socketId: socket.id,
            peerSessionToken: null,
            disconnectedAt: null,
          });
          socketToSession.set(socket.id, sessionToken);
        }
      }

      socket.broadcast.emit("user-joined", {
        username,
        socketId: socket.id,
      });
      console.log(`User joined: ${username} (${socket.id})`);
    });

    socket.on("call-user", (payload: unknown) => {
      console.log(`[WS Server] call-user received from socket: ${socket.id}`);
      if (!joined) {
        console.warn(`[WS Server] call-user rejected: socket not joined`);
        return;
      }
      if (isControlRateLimited(socket.id)) {
        console.warn(`[WS Server] call-user rejected: rate limited`);
        return;
      }
      const p = payload as Record<string, unknown>;
      if (!isValidSocketId(p?.to) || typeof p?.offer !== "object") {
        console.warn(`[WS Server] call-user rejected: invalid payload fields. to: ${p?.to}, offer type: ${typeof p?.offer}`);
        return;
      }
      const caller = onlineUsers.get(socket.id);
      if (!caller) {
        console.warn(`[WS Server] call-user rejected: caller not found in onlineUsers`);
        return;
      }
      if (!onlineUsers.has(p.to as string)) {
        console.warn(`[WS Server] call-user rejected: target socket ID ${p.to} not online`);
        return;
      }

      const callerToken = socketToSession.get(socket.id);
      const calleeToken = socketToSession.get(p.to as string);
      if (callerToken && calleeToken) {
        const callerSession = activeSessions.get(callerToken);
        const calleeSession = activeSessions.get(calleeToken);
        if (callerSession && calleeSession) {
          callerSession.peerSessionToken = calleeToken;
          calleeSession.peerSessionToken = callerToken;
        }
      }

      const callType = p?.callType === "audio" ? "audio" : "video";
      console.log(`[WS Server] call-user: forwarding incoming-call from ${caller.username} (${socket.id}) to target socket: ${p.to}`);
      logServerTrace("ws_call_user", {
        fromSocket: socket.id,
        fromUser: caller.username,
        toSocket: p.to as string,
        callType,
        offer: summarizeSdp(p.offer),
      });
      io.to(p.to as string).emit("incoming-call", {
        from: socket.id,
        fromUsername: caller.username,
        offer: p.offer,
        callType,
      });
    });

    socket.on("answer-call", (payload: unknown) => {
      console.log(`[WS Server] answer-call received from socket: ${socket.id}`);
      if (!joined) return;
      if (isControlRateLimited(socket.id)) return;
      const p = payload as Record<string, unknown>;
      if (!isValidSocketId(p?.to) || typeof p?.answer !== "object") return;
      if (!onlineUsers.has(p.to as string)) return;

      const calleeToken = socketToSession.get(socket.id);
      const callerToken = socketToSession.get(p.to as string);
      if (calleeToken && callerToken) {
        const calleeSession = activeSessions.get(calleeToken);
        const callerSession = activeSessions.get(callerToken);
        if (calleeSession && callerSession) {
          calleeSession.peerSessionToken = callerToken;
          callerSession.peerSessionToken = calleeToken;
        }
      }

      console.log(`[WS Server] answer-call: forwarding call-answered to target socket: ${p.to}`);
      logServerTrace("ws_answer_call", {
        fromSocket: socket.id,
        toSocket: p.to as string,
        answer: summarizeSdp(p.answer),
      });
      io.to(p.to as string).emit("call-answered", { answer: p.answer });
    });

    // Mid-call renegotiation (used for ICE restart across network changes)
    socket.on("renegotiate-offer", (payload: unknown) => {
      if (!joined || isControlRateLimited(socket.id)) return;
      const p = payload as Record<string, unknown>;
      if (!isValidSocketId(p?.to) || typeof p?.offer !== "object") return;
      if (!onlineUsers.has(p.to as string)) return;
      if (!isAuthorizedPeer(socket.id, p.to as string)) {
        console.warn(`[WS Server] renegotiate-offer blocked: unauthorized peer ${socket.id} -> ${p.to}`);
        return;
      }
      console.log(`[WS Server] renegotiate-offer: ${socket.id} -> ${p.to}`);
      logServerTrace("ws_renegotiate_offer", {
        fromSocket: socket.id,
        toSocket: p.to as string,
        offer: summarizeSdp(p.offer),
      });
      io.to(p.to as string).emit("renegotiate-offer", {
        from: socket.id,
        offer: p.offer,
      });
    });

    socket.on("renegotiate-answer", (payload: unknown) => {
      if (!joined || isControlRateLimited(socket.id)) return;
      const p = payload as Record<string, unknown>;
      if (!isValidSocketId(p?.to) || typeof p?.answer !== "object") return;
      if (!onlineUsers.has(p.to as string)) return;
      if (!isAuthorizedPeer(socket.id, p.to as string)) {
        console.warn(`[WS Server] renegotiate-answer blocked: unauthorized peer ${socket.id} -> ${p.to}`);
        return;
      }
      console.log(`[WS Server] renegotiate-answer: ${socket.id} -> ${p.to}`);
      logServerTrace("ws_renegotiate_answer", {
        fromSocket: socket.id,
        toSocket: p.to as string,
        answer: summarizeSdp(p.answer),
      });
      io.to(p.to as string).emit("renegotiate-answer", {
        from: socket.id,
        answer: p.answer,
      });
    });

    // ICE candidates — NOT rate-limited (fire in rapid bursts during negotiation)
    socket.on("ice-candidate", (payload: unknown) => {
      if (!joined) return;
      const p = payload as Record<string, unknown>;
      if (!isValidSocketId(p?.to) || !p?.candidate) return;
      io.to(p.to as string).emit("ice-candidate", {
        candidate: p.candidate,
      });
    });

    socket.on("end-call", (payload: unknown) => {
      if (!joined) return;
      const p = payload as Record<string, unknown>;
      if (!isValidSocketId(p?.to)) return;
      clearCallPairing(socket.id, p.to as string);
      io.to(p.to as string).emit("call-ended");
    });

    socket.on("reject-call", (payload: unknown) => {
      if (!joined) return;
      const p = payload as Record<string, unknown>;
      if (!isValidSocketId(p?.to)) return;
      clearCallPairing(socket.id, p.to as string);
      io.to(p.to as string).emit("call-rejected");
    });

    socket.on("disconnect", () => {
      const user = onlineUsers.get(socket.id);
      if (user) {
        socket.broadcast.emit("user-left", {
          username: user.username,
          socketId: socket.id,
        });
        onlineUsers.delete(socket.id);
        console.log(`User left: ${user.username} (${socket.id})`);
      }
      const token = socketToSession.get(socket.id);
      if (token) {
        const session = activeSessions.get(token);
        if (session && session.socketId === socket.id) {
          session.disconnectedAt = Date.now();
        }
        socketToSession.delete(socket.id);
      }
      rateLimits.delete(socket.id);
      pruneExpiredSessions();
    });
  });

  return io;
}
