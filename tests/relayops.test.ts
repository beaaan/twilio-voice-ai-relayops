import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import WebSocket from "ws";
import { startRelayOpsServer, type RelayOpsServerHandle } from "../server/index.ts";
import { buildConversationRelayTwiml } from "../server/protocol.ts";
import { computeTwilioSignature, verifyTwilioSignature } from "../server/twilioSignature.ts";

function collectUntil(
  ws: WebSocket,
  predicate: (frames: Record<string, unknown>[]) => boolean,
  timeoutMs = 5000
): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const frames: Record<string, unknown>[] = [];
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error(`Timed out waiting for WS predicate. Received: ${JSON.stringify(frames)}`));
    }, timeoutMs);

    const onMsg = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      frames.push(parsed);
      if (predicate(frames)) {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolve(frames);
      }
    };
    ws.on("message", onMsg);
  });
}

describe("RelayOps Twilio ConversationRelay unit & live WebSocket suite", () => {
  let handle: RelayOpsServerHandle;
  let baseUrl: string;
  let wsUrl: string;

  beforeAll(async () => {
    handle = await startRelayOpsServer({ port: 0, host: "127.0.0.1", tokenDelayMs: 6 });
    baseUrl = `http://127.0.0.1:${handle.port}`;
    wsUrl = `ws://127.0.0.1:${handle.port}/ws/conversation-relay`;
  });

  afterAll(async () => {
    await handle.close();
  });

  test("validates Twilio X-Twilio-Signature HMAC-SHA1 per webhook security spec", () => {
    const authToken = "test_twilio_auth_token_12345";
    const url = "https://relayops.example.com/twiml/voice";
    const params = {
      CallSid: "CA1234567890abcdef",
      From: "+14155550100",
      To: "+18005550199"
    };

    const sig = computeTwilioSignature(authToken, url, params);
    expect(verifyTwilioSignature(authToken, sig, url, params)).toBe(true);
    expect(
      verifyTwilioSignature(authToken, sig, url, { ...params, From: "+14155559999" })
    ).toBe(false);
    expect(verifyTwilioSignature("wrong_token", sig, url, params)).toBe(false);
    expect(verifyTwilioSignature(authToken, undefined, url, params)).toBe(false);
  });

  test("generates valid escaped <Connect><ConversationRelay> TwiML XML", () => {
    const xml = buildConversationRelayTwiml({
      wsUrl: "wss://relayops.example.com/ws/conversation-relay",
      welcomeGreeting: "Hello & welcome <caller>",
      customParameters: { incident: "INC-402" }
    });
    expect(xml).toContain("<Connect>");
    expect(xml).toContain("<ConversationRelay");
    expect(xml).toContain('url="wss://relayops.example.com/ws/conversation-relay"');
    expect(xml).toContain("Hello &amp; welcome &lt;caller&gt;");
    expect(xml).toContain('dtmfDetection="true"');
    expect(xml).toContain('interruptible="true"');
    expect(xml).toContain('<Parameter name="incident" value="INC-402" />');
  });

  test("POST /twiml/voice returns valid TwiML XML and /api/calls/outbound validates E.164", async () => {
    const twimlRes = await fetch(`${baseUrl}/twiml/voice`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "From=%2B14155550101&CallSid=CA_TEST_1"
    });
    expect(twimlRes.status).toBe(200);
    expect(twimlRes.headers.get("content-type")).toContain("text/xml");
    const xml = await twimlRes.text();
    expect(xml).toContain("<ConversationRelay");
    expect(xml).toContain("/ws/conversation-relay");

    const badOutbound = await fetch(`${baseUrl}/api/calls/outbound`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: "555-bad" })
    });
    expect(badOutbound.status).toBe(400);

    const goodOutbound = await fetch(`${baseUrl}/api/calls/outbound`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: "+14155550199" })
    });
    expect(goodOutbound.status).toBe(200);
    const json = (await goodOutbound.json()) as { ok: boolean; mode: string };
    expect(json.ok).toBe(true);
    expect(json.mode).toBe("dry-run");
  });

  test("executes full live WebSocket ConversationRelay call: setup -> diagnose -> stage rollback -> DTMF 1 confirm", async () => {
    handle.store.reset();
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    // 1. Setup handshake
    const setupP = collectUntil(ws, (f) =>
      f.some((m) => m.type === "relayops_telemetry" && m.event === "state_sync")
    );
    ws.send(
      JSON.stringify({
        type: "setup",
        sessionId: "VX_TEST_1",
        accountSid: "AC_TEST",
        callSid: "CA_TEST_FLOW",
        from: "+14155550101",
        to: "+18005550199"
      })
    );
    await setupP;

    // 2. Diagnose checkout API (streams text tokens ending with last: true)
    const diagP = collectUntil(ws, (f) =>
      f.some((m) => m.type === "text" && m.last === true)
    );
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Diagnose checkout API", lang: "en-US" }));
    const diagFrames = await diagP;
    const diagText = diagFrames
      .filter((m) => m.type === "text")
      .map((m) => String(m.token))
      .join("");
    expect(diagText).toContain("INC-402");
    expect(diagText).toContain("14.8%");

    // 3. Stage rollback (2FA guardrail prevents immediate mutation)
    const stageP = collectUntil(ws, (f) =>
      f.some((m) => m.type === "text" && m.last === true)
    );
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Roll back checkout API", lang: "en-US" }));
    const stageFrames = await stageP;
    const stageText = stageFrames
      .filter((m) => m.type === "text")
      .map((m) => String(m.token))
      .join("");
    expect(stageText.toLowerCase()).toContain("press 1");
    expect(handle.store.findIncident("checkout-api")?.status).toBe("firing");

    // 4. Confirm via DTMF digit "1" -> resolves INC-402 to v4.18.1!
    const confirmP = collectUntil(ws, (f) =>
      f.some((m) => m.type === "text" && m.last === true)
    );
    ws.send(JSON.stringify({ type: "dtmf", digit: "1" }));
    const confirmFrames = await confirmP;
    const confirmText = confirmFrames
      .filter((m) => m.type === "text")
      .map((m) => String(m.token))
      .join("");
    expect(confirmText).toContain("v4.18.1");

    const updated = handle.store.findIncident("checkout-api");
    expect(updated?.status).toBe("resolved");
    expect(updated?.currentVersion).toBe("v4.18.1");
    expect(updated?.errorRatePct).toBe(0.2);

    ws.close();
  });

  test("handles mid-stream barge-in interrupt and DTMF 9 warm human handoff", async () => {
    handle.store.reset();
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    const setupP = collectUntil(ws, (f) =>
      f.some((m) => m.type === "relayops_telemetry" && m.event === "state_sync")
    );
    ws.send(
      JSON.stringify({
        type: "setup",
        sessionId: "VX_TEST_2",
        accountSid: "AC_TEST",
        callSid: "CA_TEST_INT",
        from: "+14155550102",
        to: "+18005550199"
      })
    );
    await setupP;

    // Trigger a long response, wait for first token, then immediately send barge-in interrupt
    const firstTokenP = collectUntil(ws, (f) => f.some((m) => m.type === "text"));
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "What is firing right now?", lang: "en-US" }));
    await firstTokenP;

    const interruptAckP = collectUntil(ws, (f) =>
      f.some((m) => m.type === "relayops_telemetry" && m.event === "interrupt_ack")
    );
    ws.send(
      JSON.stringify({
        type: "interrupt",
        utteranceUntilInterrupt: "There are 2 active incidents",
        durationUntilInterruptMs: 640
      })
    );
    const ackFrames = await interruptAckP;
    const ack = ackFrames.find(
      (m) => m.type === "relayops_telemetry" && m.event === "interrupt_ack"
    ) as { payload: { abortLatencyMs: number; durationUntilInterruptMs: number } };
    expect(ack.payload.durationUntilInterruptMs).toBe(640);
    expect(ack.payload.abortLatencyMs).toBeGreaterThanOrEqual(0);
    expect(ack.payload.abortLatencyMs).toBeLessThan(500);

    // Trigger warm handoff via DTMF 9 -> emits ConversationRelay "end" frame with handoffData JSON
    const endP = collectUntil(ws, (f) => f.some((m) => m.type === "end"));
    ws.send(JSON.stringify({ type: "dtmf", digit: "9" }));
    const endFrames = await endP;
    const endFrame = endFrames.find((m) => m.type === "end") as { handoffData: string };
    const handoff = JSON.parse(endFrame.handoffData) as {
      incidentId: string;
      targetRotation: string;
    };
    expect(handoff.incidentId).toBe("INC-402");
    expect(handoff.targetRotation).toBe("secondary-sre-oncall");

    ws.close();
  });
});
