import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer } from "ws";
import { IncidentCommandStore } from "./incidents.ts";
import { buildConversationRelayTwiml, parseInboundMessage } from "./protocol.ts";
import { verifyTwilioSignature } from "./twilioSignature.ts";
import { ConversationRelaySession } from "./voiceAgent.ts";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".mp4": "video/mp4",
  ".ico": "image/x-icon"
};

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type"
  });
  res.end(JSON.stringify(body));
}

export interface RelayOpsServerHandle {
  server: http.Server;
  wss: WebSocketServer;
  store: IncidentCommandStore;
  port: number;
  close: () => Promise<void>;
}

export async function startRelayOpsServer(options?: {
  port?: number;
  host?: string;
  tokenDelayMs?: number;
  staticDir?: string;
}): Promise<RelayOpsServerHandle> {
  const host = options?.host ?? "127.0.0.1";
  const requestedPort = options?.port ?? Number(process.env.PORT || 8787);
  const tokenDelayMs = options?.tokenDelayMs ?? 28;
  const staticDir =
    options?.staticDir ?? path.resolve(import.meta.dirname, "..", "dist");

  const store = new IncidentCommandStore();

  const server = http.createServer(async (req, res) => {
    const method = req.method || "GET";
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || `${host}:${requestedPort}`}`);
    const pathname = reqUrl.pathname;

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type"
      });
      res.end();
      return;
    }

    if (method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        service: "relayops-twilio-voice-ai",
        twilioConfigured: Boolean(
          process.env.TWILIO_ACCOUNT_SID &&
            process.env.TWILIO_AUTH_TOKEN &&
            process.env.TWILIO_PHONE_NUMBER
        ),
        llmProvider: process.env.OPENAI_API_KEY
          ? "openai"
          : process.env.ANTHROPIC_API_KEY
            ? "anthropic"
            : process.env.GEMINI_API_KEY
              ? "gemini"
              : "local-deterministic"
      });
      return;
    }

    if (method === "GET" && pathname === "/api/state") {
      sendJson(res, 200, store.getSnapshot());
      return;
    }

    if (method === "POST" && pathname === "/api/incidents/reset") {
      store.reset();
      sendJson(res, 200, { ok: true, state: store.getSnapshot() });
      return;
    }

    // Twilio Voice Webhook -> Returns exact <Connect><ConversationRelay ... /></Connect> TwiML
    if ((method === "POST" || method === "GET") && pathname === "/twiml/voice") {
      const rawBody = method === "POST" ? await readBody(req) : "";
      const formParams = Object.fromEntries(new URLSearchParams(rawBody).entries());

      const authToken = process.env.TWILIO_AUTH_TOKEN;
      if (authToken && method === "POST" && process.env.SKIP_TWILIO_SIG !== "true") {
        const proto = (req.headers["x-forwarded-proto"] as string) || "https";
        const fullUrl = `${proto}://${req.headers.host}${req.url}`;
        const sig = req.headers["x-twilio-signature"] as string | undefined;
        if (!verifyTwilioSignature(authToken, sig, fullUrl, formParams)) {
          res.writeHead(403, { "content-type": "text/plain" });
          res.end("Invalid X-Twilio-Signature");
          return;
        }
      }

      const publicHost =
        process.env.PUBLIC_HOST ||
        (req.headers["x-forwarded-host"] as string) ||
        req.headers.host ||
        `${host}:${requestedPort}`;
      const wsProto =
        publicHost.startsWith("127.0.0.1") || publicHost.startsWith("localhost")
          ? "ws"
          : "wss";
      const wsUrl = `${wsProto}://${publicHost}/ws/conversation-relay`;

      const active = store.getActiveIncidents();
      const top = active[0];
      const welcomeGreeting = top
        ? `RelayOps incident command online. ${top.id}, ${top.severity} on ${top.service} is firing at ${top.errorRatePct} percent errors. Ask for diagnostics, stage a rollback, or interrupt me anytime.`
        : "RelayOps incident command online. All monitored services are healthy. How can I help?";

      const xml = buildConversationRelayTwiml({
        wsUrl,
        welcomeGreeting,
        customParameters: {
          caller: formParams.From || "direct",
          activeIncident: top?.id || "none"
        }
      });

      res.writeHead(200, {
        "content-type": "text/xml; charset=utf-8",
        "access-control-allow-origin": "*"
      });
      res.end(xml);
      return;
    }

    // Judge Outbound Call Trigger (live Twilio REST API when credentials set, or clean dry-run preview)
    if (method === "POST" && pathname === "/api/calls/outbound") {
      const rawBody = await readBody(req);
      let payload: { to?: string; incidentId?: string } = {};
      try {
        payload = JSON.parse(rawBody || "{}");
      } catch {
        sendJson(res, 400, { ok: false, error: "Invalid JSON body." });
        return;
      }

      const toNumber = (payload.to || "").trim();
      if (!/^\+[1-9]\d{6,14}$/.test(toNumber)) {
        sendJson(res, 400, {
          ok: false,
          error: "Enter a valid E.164 phone number (for example +14155550199)."
        });
        return;
      }

      const sid = process.env.TWILIO_ACCOUNT_SID;
      const token = process.env.TWILIO_AUTH_TOKEN;
      const fromNumber = process.env.TWILIO_PHONE_NUMBER;
      const publicBase =
        process.env.PUBLIC_URL ||
        (process.env.PUBLIC_HOST ? `https://${process.env.PUBLIC_HOST}` : "");

      if (!sid || !token || !fromNumber || !publicBase) {
        store.addTimeline(
          "system",
          "outbound_call_preview",
          `Prepared outbound ConversationRelay trigger to ${toNumber} (set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER, PUBLIC_URL for live PSTN dial).`
        );
        sendJson(res, 200, {
          ok: true,
          mode: "dry-run",
          to: toNumber,
          twimlWebhook: `${publicBase || "https://<your-public-host>"}/twiml/voice`,
          message:
            "Outbound call payload validated. Configure Twilio env vars to place a live PSTN call, or use the live WebSocket simulator right now."
        });
        return;
      }

      const form = new URLSearchParams({
        To: toNumber,
        From: fromNumber,
        Url: `${publicBase.replace(/\/$/, "")}/twiml/voice`
      });
      const auth = Buffer.from(`${sid}:${token}`).toString("base64");
      const twilioRes = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`,
        {
          method: "POST",
          headers: {
            authorization: `Basic ${auth}`,
            "content-type": "application/x-www-form-urlencoded"
          },
          body: form.toString()
        }
      );

      const twilioJson = (await twilioRes.json()) as Record<string, unknown>;
      if (!twilioRes.ok) {
        sendJson(res, twilioRes.status, {
          ok: false,
          error: (twilioJson.message as string) || "Twilio REST API rejected outbound call."
        });
        return;
      }

      store.addTimeline(
        "system",
        "outbound_call_dialed",
        `Placed live Twilio PSTN call ${String(twilioJson.sid)} to ${toNumber}.`
      );
      sendJson(res, 200, {
        ok: true,
        mode: "live-pstn",
        callSid: twilioJson.sid,
        status: twilioJson.status,
        to: toNumber
      });
      return;
    }

    // Serve built frontend static files in production
    if (method === "GET" && fs.existsSync(staticDir)) {
      const safePath = pathname === "/" ? "/index.html" : pathname;
      const candidate = path.join(staticDir, safePath);
      if (candidate.startsWith(staticDir) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const ext = path.extname(candidate);
        res.writeHead(200, { "content-type": MIME_TYPES[ext] || "application/octet-stream" });
        fs.createReadStream(candidate).pipe(res);
        return;
      }
      const indexFile = path.join(staticDir, "index.html");
      if (fs.existsSync(indexFile)) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        fs.createReadStream(indexFile).pipe(res);
        return;
      }
    }

    sendJson(res, 404, { error: "Not found" });
  });

  const wss = new WebSocketServer({ server, path: "/ws/conversation-relay" });

  wss.on("connection", (ws) => {
    const session = new ConversationRelaySession(
      store,
      (msg) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(msg));
        }
      },
      { tokenDelayMs }
    );

    ws.on("message", async (raw) => {
      const parsed = parseInboundMessage(raw.toString("utf8"));
      if (!parsed) return;

      switch (parsed.type) {
        case "setup":
          session.handleSetup(parsed);
          break;
        case "prompt":
          await session.handlePrompt(parsed);
          break;
        case "interrupt":
          session.handleInterrupt(parsed);
          break;
        case "dtmf":
          await session.handleDtmf(parsed);
          break;
        case "error":
          store.addTimeline("system", "twilio_error", parsed.description);
          break;
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(requestedPort, host, () => resolve());
  });

  const address = server.address();
  const actualPort =
    typeof address === "object" && address ? address.port : requestedPort;

  return {
    server,
    wss,
    store,
    port: actualPort,
    close: async () => {
      for (const client of wss.clients) {
        client.close();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

// Run directly when invoked as entry point (`bun server/index.ts`)
const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isDirectRun) {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || "127.0.0.1";
  startRelayOpsServer({ port, host }).then(({ port: bound }) => {
    console.log(`RelayOps Twilio ConversationRelay server listening on http://${host}:${bound}`);
    console.log(`- TwiML Webhook:      POST http://${host}:${bound}/twiml/voice`);
    console.log(`- ConversationRelay:  WS   ws://${host}:${bound}/ws/conversation-relay`);
  });
}
