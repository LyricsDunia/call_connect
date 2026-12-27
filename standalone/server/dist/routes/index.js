import crypto from "crypto";
import { Router } from "express";
import healthRouter from "./health.js";
import usersRouter from "./users.js";
const router = Router();
router.use(healthRouter);
router.use("/users", usersRouter);
const DEFAULT_STUN_SERVERS = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun2.l.google.com:19302" },
    { urls: "stun:stun.cloudflare.com:3478" },
    { urls: "stun:stun.services.mozilla.com" },
];
router.get("/ice-servers", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    // 1. Direct JSON configuration via env var
    const rawIceJson = process.env["ICE_SERVERS_JSON"] || process.env["VITE_ICE_SERVERS"];
    if (rawIceJson) {
        try {
            const parsed = JSON.parse(rawIceJson);
            console.log("[ICE] Using ICE_SERVERS_JSON from environment variables.");
            return res.json({
                provider: "custom-json",
                ttlSeconds: 3600,
                expiresAt: Date.now() + 3600 * 1000,
                ...parsed,
            });
        }
        catch (e) {
            console.warn("[ICE] Failed to parse ICE_SERVERS_JSON:", e);
        }
    }
    // 2. Self-hosted CoTURN ephemeral HMAC-SHA1 credentials (use-auth-secret / RFC 5766)
    const coturnUrls = (process.env["COTURN_URLS"] || process.env["TURN_URLS"] || process.env["TURN_URL"] || "")
        .split(",")
        .map((u) => u.trim())
        .filter(Boolean);
    const coturnSecret = process.env["COTURN_SECRET"] || process.env["TURN_STATIC_AUTH_SECRET"];
    if (coturnUrls.length > 0 && coturnSecret) {
        const rawTtl = Number(process.env["COTURN_TTL_SECONDS"] ?? 3600);
        const ttlSeconds = Number.isFinite(rawTtl) && rawTtl >= 300 ? Math.floor(rawTtl) : 3600;
        const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
        const username = `${expiry}:${crypto.randomBytes(8).toString("hex")}`;
        const credential = crypto.createHmac("sha1", coturnSecret).update(username).digest("base64");
        console.log("[ICE] Issued ephemeral CoTURN HMAC credentials for:", coturnUrls);
        return res.json({
            provider: "coturn-hmac",
            ttlSeconds,
            expiresAt: expiry * 1000,
            iceServers: [
                { urls: "stun:stun.l.google.com:19302" },
                { urls: "stun:stun.cloudflare.com:3478" },
                {
                    urls: coturnUrls,
                    username,
                    credential,
                },
            ],
            iceCandidatePoolSize: 10,
            bundlePolicy: "max-bundle",
            rtcpMuxPolicy: "require",
        });
    }
    // 3. Direct static TURN credentials via standard env vars
    const turnUrls = coturnUrls;
    const turnUsername = process.env["TURN_USERNAME"];
    const turnCredential = process.env["TURN_CREDENTIAL"] || process.env["TURN_PASSWORD"];
    if (turnUrls.length > 0 && turnUsername && turnCredential) {
        console.log("[ICE] Using custom direct TURN server:", turnUrls);
        return res.json({
            provider: "custom-turn",
            ttlSeconds: 3600,
            expiresAt: Date.now() + 3600 * 1000,
            iceServers: [
                { urls: "stun:stun.l.google.com:19302" },
                { urls: "stun:stun.cloudflare.com:3478" },
                { urls: "stun:stun.services.mozilla.com" },
                {
                    urls: turnUrls,
                    username: turnUsername,
                    credential: turnCredential,
                },
            ],
            iceCandidatePoolSize: 10,
            bundlePolicy: "max-bundle",
            rtcpMuxPolicy: "require",
        });
    }
    // 4. Xirsys dynamic TURN integration
    const ident = process.env["XIRSYS_IDENT"];
    const secret = process.env["XIRSYS_SECRET"];
    const channel = (process.env["XIRSYS_CHANNEL"] || "default").replace(/^\/+/, "");
    const baseUrl = (process.env["XIRSYS_URL"] || "https://global.xirsys.net").replace(/\/+$/, "");
    let xirsysError = null;
    if (ident && secret) {
        try {
            console.log(`[Xirsys] Fetching TURN credentials from ${baseUrl}/_turn/${channel}`);
            const auth = Buffer.from(`${ident}:${secret}`).toString("base64");
            const response = await fetch(`${baseUrl}/_turn/${channel}`, {
                method: "PUT",
                headers: {
                    "Authorization": `Basic ${auth}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ format: "urls" }),
                signal: AbortSignal.timeout(5000),
            });
            const data = (await response.json());
            if (data && data.s === "ok" && data.v && data.v.iceServers) {
                console.log("[Xirsys] Successfully fetched dynamic TURN credentials.");
                const rawServers = data.v.iceServers;
                const xirsysServers = Array.isArray(rawServers) ? rawServers : [rawServers];
                const ttlSeconds = 3000;
                return res.json({
                    provider: "xirsys",
                    ttlSeconds,
                    expiresAt: Date.now() + ttlSeconds * 1000,
                    iceServers: [
                        { urls: "stun:stun.l.google.com:19302" },
                        { urls: "stun:stun.cloudflare.com:3478" },
                        ...xirsysServers,
                    ],
                    iceCandidatePoolSize: 10,
                    bundlePolicy: "max-bundle",
                    rtcpMuxPolicy: "require",
                });
            }
            else {
                const errorDetail = data ? (data.v || data.s) : `HTTP ${response.status}`;
                console.warn(`[Xirsys] API returned failure:`, errorDetail);
                xirsysError = `Xirsys error: ${JSON.stringify(errorDetail)}`;
            }
        }
        catch (e) {
            console.error("[Xirsys] Error fetching credentials:", e);
            xirsysError = e?.message || "Network error querying Xirsys";
        }
    }
    // 5. Metered Private API integration
    const meteredKey = process.env["METERED_API_KEY"];
    const meteredApp = process.env["METERED_APP_NAME"] || process.env["METERED_DOMAIN"];
    if (meteredKey) {
        try {
            const url = meteredApp
                ? `https://${meteredApp}.metered.ca/api/v1/turn/credentials?apiKey=${meteredKey}`
                : `https://metered.ca/api/v1/turn/credentials?apiKey=${meteredKey}`;
            const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
            if (response.ok) {
                const meteredIce = await response.json();
                if (Array.isArray(meteredIce) && meteredIce.length > 0) {
                    console.log("[Metered] Successfully fetched dynamic TURN credentials.");
                    const ttlSeconds = 3000;
                    return res.json({
                        provider: "metered",
                        ttlSeconds,
                        expiresAt: Date.now() + ttlSeconds * 1000,
                        iceServers: meteredIce,
                        iceCandidatePoolSize: 10,
                        bundlePolicy: "max-bundle",
                        rtcpMuxPolicy: "require",
                    });
                }
            }
        }
        catch (e) {
            console.error("[Metered] Error querying API:", e);
        }
    }
    // 6. Clean STUN-only fallback (no broken demo credentials)
    console.log("[ICE] Returning high-reliability STUN servers (no active TURN relay configured).");
    res.json({
        provider: "stun-only",
        ttlSeconds: 60,
        expiresAt: Date.now() + 60 * 1000,
        diagnostic: {
            coturnConfigured: Boolean(coturnUrls.length > 0 && coturnSecret),
            xirsysConfigured: Boolean(ident && secret),
            xirsysError,
            message: "No active TURN relay configured. Devices on separate networks (e.g. mobile 4G/5G to Wi-Fi) require a TURN relay server to bypass firewalls and symmetric NAT.",
        },
        iceServers: DEFAULT_STUN_SERVERS,
        iceCandidatePoolSize: 10,
        bundlePolicy: "max-bundle",
        rtcpMuxPolicy: "require",
    });
});
export default router;
//# sourceMappingURL=index.js.map