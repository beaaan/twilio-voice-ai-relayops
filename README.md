# RelayOps — Real-Time Voice AI Incident Commander for Twilio ConversationRelay

Built for the **Twilio Voice AI Hackathon** (**Track 1: The Voice AI Agent**, Dec 2026 – Jan 2027).

**RelayOps** is a real-time, hands-free on-call SRE Incident Commander powered by **Twilio ConversationRelay**. Instead of squinting at dashboards or fighting IVR menus during a 3 AM outage, engineers answer or dial a Twilio voice line, diagnose live production incidents by voice, interrupt the agent mid-sentence (**barge-in**), execute guarded runbooks with **Voice + DTMF two-factor confirmation**, or trigger a **structured warm human handoff**.

![RelayOps Live Voice Command Console](demo/desktop-console.png)

Watch the live end-to-end walkthrough video: [`demo/relayops-demo.mp4`](demo/relayops-demo.mp4) (`1280×720`, H.264).

---

## Core Capabilities

- **Native Twilio ConversationRelay Stack:**
  - `POST /twiml/voice` returns exact `<Connect><ConversationRelay url="wss://..." ttsProvider="Google" voice="Google.en-US-Chirp3-HD-Aoede" transcriptionProvider="Deepgram" dtmfDetection="true" interruptible="true" /></Connect>` TwiML XML.
  - `WS /ws/conversation-relay` implements the full Twilio JSON wire protocol (`setup`, `prompt`, `interrupt`, `dtmf`, `error` inbound; streaming `text` tokens with `last: false/true` and `end` with `handoffData` outbound).
- **Sub-10ms Barge-In Interruption Fidelity:**
  - Every response turn runs under an isolated `AbortController`. Receiving a Twilio `interrupt` frame immediately cancels streaming generation and truncates the assistant's conversation history to `utteranceUntilInterrupt` so the agent only remembers what the caller actually heard.
- **Voice + DTMF Two-Factor Runbook Guardrails:**
  - Read-only tools (`get_active_incidents`, `diagnose_service_health`) execute immediately.
  - Production-mutating runbooks (`rollback_deployment`, `scale_replicas`, `flush_edge_cache`, `enable_circuit_breaker`) stage safely and require explicit **DTMF key `1`** or spoken **`confirm`** before mutating state (`0` cancels, `9` warm-transfers to the secondary SRE with full JSON `handoffData`).
- **Twilio Security & Multi-LLM Ready:**
  - Constant-time HMAC-SHA1 `X-Twilio-Signature` validation on `/twiml/voice` (`server/twilioSignature.ts`).
  - Plug-and-play support for **OpenAI** (`OPENAI_API_KEY`), **Anthropic** (`ANTHROPIC_API_KEY`), **Google Gemini** (`GEMINI_API_KEY`), plus a zero-key deterministic local voice engine so judges and tests work out of the box.
- **Judge Outbound Call Trigger (`POST /api/calls/outbound`):**
  - Dial any E.164 phone number directly into a live RelayOps ConversationRelay call when Twilio credentials are configured, or test live via the built-in browser WebSocket call console.

---

## Quick Start (Zero API Keys Required)

```bash
# 1. Install dependencies
bun install

# 2. Run unit + live WebSocket ConversationRelay protocol tests
bun run test

# 3. Build frontend and start unified HTTP + WebSocket server
bun run build
bun run start
```

Open `http://127.0.0.1:8787` and click **Start live call** to run a live ConversationRelay session over `/ws/conversation-relay`.

---

## Connecting a Real Twilio Phone Number

Set the following environment variables in `.env.local` (never committed):

```env
PORT=8787
PUBLIC_URL=https://your-public-host.example.com
TWILIO_ACCOUNT_SID=ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
TWILIO_AUTH_TOKEN=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
TWILIO_PHONE_NUMBER=+1XXXXXXXXXX
# Optional LLM key (falls back to built-in voice engine when omitted):
OPENAI_API_KEY=sk-...
```

In the **Twilio Console** → **Phone Numbers** → **Manage** → **Active numbers** → select your number → **Voice Configuration** → **A call comes in** → set Webhook to:
`POST https://your-public-host.example.com/twiml/voice`

---

## Architecture

```
Caller Phone / Browser Simulator
        │  PSTN / WebRTC
        ▼
Twilio Programmable Voice ──(POST /twiml/voice, HMAC-SHA1 verified)──► RelayOps HTTP Server
        │                                                                      │
        │  <Connect><ConversationRelay url="wss://.../ws/conversation-relay" />│
        ▼                                                                      ▼
Twilio ConversationRelay ◄═══(JSON: setup/prompt/interrupt/dtmf/text/end)═══► VoiceAgent Engine
  (Deepgram STT + Google Chirp3 TTS)                                           │
                                                                               ▼
                                                                    Guarded SRE Tool Store
                                                                 (2FA Rollback / Scale / Handoff)
```

## License

[MIT](LICENSE)
