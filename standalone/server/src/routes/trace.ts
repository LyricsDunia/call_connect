import fs from "fs";
import { Router, type IRouter } from "express";
import { TRACE_FILE, writeTraceRecords, type TraceRecord } from "../trace.js";

const router: IRouter = Router();

function asSafeString(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== "string") return undefined;
  return val.slice(0, maxLen);
}

router.post("/trace", (req, res) => {
  if (process.env["TRACE_ENABLED"] === "0") {
    return res.status(204).end();
  }

  const body = req.body as Record<string, unknown> | undefined;
  const rawEvents = Array.isArray(body?.events) ? body.events : [];
  if (rawEvents.length === 0) {
    return res.status(400).json({ error: "No trace events provided" });
  }

  const session = asSafeString(body?.session, 64);
  const username = asSafeString(body?.username, 32);
  const serverTs = new Date().toISOString();

  const records: TraceRecord[] = rawEvents.slice(0, 60).map((item) => {
    const ev = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    return {
      serverTs,
      source: "client",
      event: asSafeString(ev.event, 80) || "unknown",
      ...(session ? { session } : {}),
      ...(username ? { username } : {}),
      ...(asSafeString(ev.callId, 64) ? { callId: asSafeString(ev.callId, 64) } : {}),
      ...(asSafeString(ev.ts, 40) ? { clientTs: asSafeString(ev.ts, 40) } : {}),
      ...(ev.data && typeof ev.data === "object"
        ? { data: ev.data as Record<string, unknown> }
        : {}),
    };
  });

  writeTraceRecords(records);
  return res.status(204).end();
});

router.get("/trace", (_req, res) => {
  if (process.env["NODE_ENV"] === "production" && process.env["TRACE_DEBUG"] !== "1") {
    return res.status(404).json({ error: "Not available" });
  }
  if (!fs.existsSync(TRACE_FILE)) {
    return res.json({ file: TRACE_FILE, count: 0, events: [] });
  }
  const lines = fs
    .readFileSync(TRACE_FILE, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-300);
  const events = lines.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return { raw: line };
    }
  });
  return res.json({ file: TRACE_FILE, count: events.length, events });
});

export default router;
