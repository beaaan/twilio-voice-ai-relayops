# Twilio Voice AI Hackathon — Verified Technical Specification

**Audit Date:** 2026-12-02 (Verified live against `https://twilio.devpost.com/`, `https://twilio.devpost.com/rules`, and `https://twilio.devpost.com/resources`)  
**Target Track:** **Track 1: The Voice AI Agent** (`$7,500` 1st / `$3,000` 2nd + **`6 × $1,500`** Honorable Mentions; `$30,000 USD` total cash pool across 10 slots).

---

## 1. Gate Check Summary (10-Min Live Rules Audit)

| Gate | Verified Live Status | Evidence |
|---|---|---|
| **Submission Window** | **OPEN** (Dec 1, 2026 9:00 AM PT → Jan 25, 2027 5:00 PM PT; **270 participants**) | Verified directly on `twilio.devpost.com` on `2026-12-02`. Target build & submit `<= Dec 8`. |
| **Vietnam (`VN`) Eligibility** | **ELIGIBLE** | Raw `/rules` exclusions are only standard US embargo/sanctioned territories, Brazil, Quebec, Russia, Crimea, Cuba, Iran, North Korea. |
| **Entry Cost** | **`$0` upfront** | Free Twilio account (no credit card required) + **$25 free Twilio Hackathon Promo Code** via official credit request form (allow 3 business days; unlocks ConversationRelay & voice minutes). |
| **Required Twilio Product** | **Twilio ConversationRelay** (recommended) / Agent Connect / Media Streams / Elastic SIP | Built natively on **Twilio ConversationRelay** (`<Connect><ConversationRelay ... />` TwiML + real-time JSON WebSocket server + Outbound Call REST trigger). |
| **Mandatory Deliverables** | Public open-source GitHub repo with visible root `LICENSE` (MIT), `< 3 min` public YouTube demo video (showing live call in first 10–15s), dial-in number OR outbound call trigger for judges, text description. | All engineered in this repo + step-by-step zero-friction `HANDOFF.md`. |

---

## 2. Judging Rubric Alignment

1. **Technological Implementation:**
   - Full **Twilio ConversationRelay** WebSocket server (`/ws/conversation-relay`) implementing exact Twilio JSON wire messages:
     - Inbound: `setup`, `prompt`, `interrupt`, `dtmf`, `error`.
     - Outbound: streaming `text` tokens (`{"type":"text","token":"...","last":false|true}`), `sendDigits`, `language`, and warm-transfer `end` (`handoffData`).
   - **Sub-10ms Barge-In Interruption Handling:** Active `AbortController` per turn immediately cancels streaming generation upon `interrupt` and reconciles assistant history to `utteranceUntilInterrupt` (zero hallucinated context).
   - **Twilio `X-Twilio-Signature` HMAC-SHA1 Verification:** RFC-exact webhook validation on `/twiml/voice` when `TWILIO_AUTH_TOKEN` is configured.
   - **Multi-LLM Streaming Adapter:** Supports live **OpenAI**, **Anthropic**, **Google Gemini**, plus a zero-API-key **deterministic real-time tool-calling voice engine** so judges, CI tests, and the browser simulator work immediately with zero paid keys.
2. **Design:**
   - Purpose-built voice cadence (short spoken sentences, no markdown/bullets read aloud, explicit numeric confirmation, DTMF fallback `#1` / `#9`, warm human handoff with structured JSON summary).
3. **Potential Impact ("Big work, not small talk"):**
   - **RelayOps** is a real-time **On-Call Incident Commander & Hands-Free SRE Dispatcher**: on-call engineers answer or dial in at 3 AM, diagnose production outages by voice, execute two-factor voice+DTMF guarded runbooks (`rollback_deployment`, `scale_replicas`, `flush_edge_cache`, `enable_circuit_breaker`), send status updates, or trigger a warm handoff to a secondary engineer.
4. **Innovation/Idea:**
   - Dual-mode **Voice + DTMF Two-Factor Runbook Guardrail**: read-only diagnostics run immediately on voice command, while destructive production mutations require explicit DTMF keypad confirmation (`Press 1 to confirm rollback`) OR spoken confirmation code before executing — preventing voice hallucination accidents!
5. **Presentation:**
   - Interactive live **RelayOps Command Console** connected directly over the real `/ws/conversation-relay` WebSocket, showing live incident telemetry updating in real time, live barge-in interruption visualization, raw Twilio TwiML + JSON wire frame inspector, and a one-click Outbound Call Trigger panel for judges.

---

## 3. Architecture Overview

- `server/index.ts` — HTTP + WebSocket server (`POST /twiml/voice`, `GET /api/state`, `POST /api/calls/outbound`, `POST /api/incidents/reset`, `WS /ws/conversation-relay`, plus static `dist/` serving in production).
- `server/protocol.ts` — Exact Twilio ConversationRelay TwiML XML generator & typed JSON message schemas (`setup`, `prompt`, `interrupt`, `dtmf`, `text`, `end`, `language`).
- `server/twilioSignature.ts` — Standard Twilio HMAC-SHA1 `X-Twilio-Signature` validator.
- `server/incidents.ts` — Live stateful SRE Incident Store & 5 guarded operational tools (`get_active_incidents`, `diagnose_service_health`, `request_runbook_action`, `confirm_runbook_action`, `escalate_to_human`).
- `server/voiceAgent.ts` — Streaming turn orchestrator with `AbortController` barge-in cancellation, `utteranceUntilInterrupt` history reconciliation, DTMF confirmation handler, and pluggable OpenAI / Anthropic / Gemini / Local-Deterministic streaming engines.
- `web/` — React 19 + TypeScript + Vite live Command Console & Browser ConversationRelay Call Simulator (with optional Web Speech API voice playback, live DTMF pad, mid-stream barge-in interrupt trigger, latency telemetry, and Twilio wire frame monitor).
