import { useEffect, useRef, useState } from "react";
import {
  Activity,
  Hand,
  Hash,
  PhoneCall,
  PhoneOff,
  Radio,
  RefreshCw,
  Send,
  Volume2,
  VolumeX
} from "lucide-react";

interface IncidentRecord {
  id: string;
  service: string;
  title: string;
  severity: "SEV-1" | "SEV-2" | "SEV-3";
  status: "firing" | "mitigating" | "resolved" | "escalated";
  errorRatePct: number;
  p99LatencyMs: number;
  replicas: number;
  currentVersion: string;
  previousStableVersion: string;
  rootCauseHint: string;
  updatedAt: string;
}

interface PendingConfirmation {
  callSid: string;
  incidentId: string;
  action: string;
  summary: string;
  dtmfKey: string;
}

interface TimelineEntry {
  id: string;
  timestamp: string;
  actor: string;
  action: string;
  detail: string;
}

interface ServerState {
  incidents: IncidentRecord[];
  timeline: TimelineEntry[];
  pendingConfirmations: PendingConfirmation[];
}

interface TranscriptLine {
  id: string;
  speaker: "Caller" | "RelayOps" | "Twilio Relay";
  text: string;
  meta: string;
  streaming?: boolean;
}

interface WireFrame {
  id: string;
  dir: "TX" | "RX";
  time: string;
  json: string;
}

type ActiveTab = "console" | "wire" | "outbound";

function nowStamp(): string {
  return new Date().toISOString().slice(11, 23);
}

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>("console");
  const [state, setState] = useState<ServerState>({
    incidents: [],
    timeline: [],
    pendingConfirmations: []
  });
  const [health, setHealth] = useState<{
    twilioConfigured: boolean;
    llmProvider: string;
  } | null>(null);
  const [twimlXml, setTwimlXml] = useState<string>("");

  // Live WebSocket call state
  const wsRef = useRef<WebSocket | null>(null);
  const [callConnected, setCallConnected] = useState(false);
  const [callSid, setCallSid] = useState<string>("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [speechEnabled, setSpeechEnabled] = useState(false);
  const [promptInput, setPromptInput] = useState("");
  const [transcript, setTranscript] = useState<TranscriptLine[]>([]);
  const [wireFrames, setWireFrames] = useState<WireFrame[]>([]);
  const [lastTtftMs, setLastTtftMs] = useState<number | null>(null);
  const [interruptCount, setInterruptCount] = useState(0);
  const [handoffNotice, setHandoffNotice] = useState<string | null>(null);

  // Outbound judge call trigger state
  const [outboundPhone, setOutboundPhone] = useState("+14155550199");
  const [outboundResult, setOutboundResult] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [outboundBusy, setOutboundBusy] = useState(false);

  const activeBufferRef = useRef<string>("");
  const streamStartMsRef = useRef<number>(0);
  const transcriptBoxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (transcriptBoxRef.current) {
      transcriptBoxRef.current.scrollTop = transcriptBoxRef.current.scrollHeight;
    }
  }, [transcript]);

  async function refreshServerState() {
    try {
      const [stateRes, healthRes, twimlRes] = await Promise.all([
        fetch("/api/state"),
        fetch("/api/health"),
        fetch("/twiml/voice")
      ]);
      if (stateRes.ok) {
        setState((await stateRes.json()) as ServerState);
      }
      if (healthRes.ok) {
        setHealth((await healthRes.json()) as { twilioConfigured: boolean; llmProvider: string });
      }
      if (twimlRes.ok) {
        setTwimlXml(await twimlRes.text());
      }
    } catch {
      // Server may be starting
    }
  }

  useEffect(() => {
    void refreshServerState();
    return () => {
      wsRef.current?.close();
    };
  }, []);

  function appendWire(dir: "TX" | "RX", payload: unknown) {
    setWireFrames((prev) => [
      ...prev.slice(-39),
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        dir,
        time: nowStamp(),
        json: JSON.stringify(payload)
      }
    ]);
  }

  function speakText(text: string) {
    if (!speechEnabled || typeof window === "undefined" || !("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.rate = 1.04;
    window.speechSynthesis.speak(utterance);
  }

  function startLiveCall() {
    if (wsRef.current) {
      wsRef.current.close();
    }
    setHandoffNotice(null);
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${window.location.host}/ws/conversation-relay`;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    const newCallSid = `CA${Date.now().toString(16).toUpperCase()}`;
    setCallSid(newCallSid);

    ws.onopen = () => {
      setCallConnected(true);
      const setupFrame = {
        type: "setup",
        sessionId: `VX${Date.now().toString(16).toUpperCase()}`,
        accountSid: "AC_RELAYOPS_DEMO",
        callSid: newCallSid,
        from: "+14155550101",
        to: "+18005550199",
        direction: "inbound",
        customParameters: { channel: "browser-conversation-relay" }
      };
      ws.send(JSON.stringify(setupFrame));
      appendWire("TX", setupFrame);

      setTranscript([
        {
          id: `setup-${Date.now()}`,
          speaker: "Twilio Relay",
          text: "Connected to /ws/conversation-relay. Welcome greeting delivered: RelayOps incident command online. Checkout API is firing at 14.8% errors.",
          meta: `setup · ${newCallSid}`
        }
      ]);
    };

    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      appendWire("RX", msg);

      if (msg.type === "text") {
        const token = String(msg.token ?? "");
        const isLast = Boolean(msg.last);
        if (!activeBufferRef.current) {
          streamStartMsRef.current = performance.now();
        }
        activeBufferRef.current += token;
        setIsStreaming(!isLast);

        const snapshotText = activeBufferRef.current;
        setTranscript((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.speaker === "RelayOps" && last.streaming) {
            return [
              ...prev.slice(0, -1),
              {
                ...last,
                text: snapshotText,
                streaming: !isLast,
                meta: isLast ? `streamed complete · ${nowStamp()}` : "streaming tokens..."
              }
            ];
          }
          return [
            ...prev,
            {
              id: `agent-${Date.now()}`,
              speaker: "RelayOps",
              text: snapshotText,
              streaming: !isLast,
              meta: isLast ? `streamed complete · ${nowStamp()}` : "streaming tokens..."
            }
          ];
        });

        if (isLast) {
          speakText(snapshotText);
          activeBufferRef.current = "";
        }
      } else if (msg.type === "end") {
        setIsStreaming(false);
        activeBufferRef.current = "";
        const handoff = String(msg.handoffData ?? "{}");
        setHandoffNotice(`Warm transfer triggered (ConversationRelay end frame): ${handoff}`);
        setTranscript((prev) => [
          ...prev,
          {
            id: `end-${Date.now()}`,
            speaker: "Twilio Relay",
            text: `Call handed off cleanly with structured context: ${handoff}`,
            meta: `end · handoffData`
          }
        ]);
        ws.close();
      } else if (msg.type === "relayops_telemetry") {
        const evt = String(msg.event);
        const payload = (msg.payload ?? {}) as Record<string, unknown>;
        if (evt === "state_sync") {
          setState(payload as unknown as ServerState);
        } else if (evt === "turn_metrics" && typeof payload.ttftMs === "number") {
          setLastTtftMs(payload.ttftMs);
        } else if (evt === "interrupt_ack") {
          setInterruptCount((c) => c + 1);
          setTranscript((prev) => [
            ...prev,
            {
              id: `int-${Date.now()}`,
              speaker: "Twilio Relay",
              text: `Barge-in interrupt handled in ${String(payload.abortLatencyMs)}ms. Context truncated to spoken utterance only.`,
              meta: `interrupt · ${String(payload.durationUntilInterruptMs)}ms`
            }
          ]);
        }
      }
    };

    ws.onclose = () => {
      setCallConnected(false);
      setIsStreaming(false);
      activeBufferRef.current = "";
      wsRef.current = null;
    };
  }

  function hangUpCall() {
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
    wsRef.current?.close();
    wsRef.current = null;
    setCallConnected(false);
    setIsStreaming(false);
  }

  function sendVoicePrompt(text: string) {
    const clean = text.trim();
    if (!clean || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    activeBufferRef.current = "";
    setTranscript((prev) => [
      ...prev,
      {
        id: `caller-${Date.now()}`,
        speaker: "Caller",
        text: clean,
        meta: `prompt · ${nowStamp()}`
      }
    ]);
    const frame = { type: "prompt", voicePrompt: clean, lang: "en-US", last: true };
    wsRef.current.send(JSON.stringify(frame));
    appendWire("TX", frame);
    setPromptInput("");
  }

  function sendBargeInInterrupt() {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
    const elapsed = Math.max(
      180,
      Math.round(performance.now() - (streamStartMsRef.current || performance.now()))
    );
    const spokenSoFar = activeBufferRef.current || "I have diagnosed checkout API";
    const frame = {
      type: "interrupt",
      utteranceUntilInterrupt: spokenSoFar,
      durationUntilInterruptMs: elapsed
    };
    wsRef.current.send(JSON.stringify(frame));
    appendWire("TX", frame);
    setIsStreaming(false);
    activeBufferRef.current = "";
  }

  function sendDtmfDigit(digit: string) {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    activeBufferRef.current = "";
    setTranscript((prev) => [
      ...prev,
      {
        id: `dtmf-${Date.now()}`,
        speaker: "Caller",
        text: `Pressed keypad digit ${digit}`,
        meta: `dtmf · ${nowStamp()}`
      }
    ]);
    const frame = { type: "dtmf", digit };
    wsRef.current.send(JSON.stringify(frame));
    appendWire("TX", frame);
  }

  async function resetDemoIncidents() {
    await fetch("/api/incidents/reset", { method: "POST" });
    setHandoffNotice(null);
    await refreshServerState();
  }

  async function triggerOutboundCall() {
    setOutboundBusy(true);
    setOutboundResult(null);
    try {
      const res = await fetch("/api/calls/outbound", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: outboundPhone })
      });
      const json = (await res.json()) as { ok?: boolean; message?: string; error?: string; callSid?: string; mode?: string };
      if (res.ok && json.ok) {
        setOutboundResult({
          ok: true,
          text:
            json.mode === "live-pstn"
              ? `Live Twilio PSTN call placed (${json.callSid}) to ${outboundPhone}.`
              : `${json.message}`
        });
        await refreshServerState();
      } else {
        setOutboundResult({ ok: false, text: json.error || "Outbound call request failed." });
      }
    } catch (err) {
      setOutboundResult({
        ok: false,
        text: err instanceof Error ? err.message : "Network error."
      });
    } finally {
      setOutboundBusy(false);
    }
  }

  const pendingForCall = state.pendingConfirmations.find((p) => p.callSid === callSid);
  const firingCount = state.incidents.filter((i) => i.status === "firing").length;

  return (
    <div>
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              <Radio size={16} strokeWidth={2.4} />
            </span>
            <span className="brand-wordmark">RelayOps</span>
          </div>

          <nav className="nav-tabs" role="tablist" aria-label="Console views">
            <button
              type="button"
              role="tab"
              className="nav-tab"
              aria-selected={activeTab === "console"}
              onClick={() => setActiveTab("console")}
            >
              Voice command
            </button>
            <button
              type="button"
              role="tab"
              className="nav-tab"
              aria-selected={activeTab === "wire"}
              onClick={() => setActiveTab("wire")}
            >
              TwiML &amp; wire log
            </button>
            <button
              type="button"
              role="tab"
              className="nav-tab"
              aria-selected={activeTab === "outbound"}
              onClick={() => setActiveTab("outbound")}
            >
              Outbound call
            </button>
          </nav>

          <div className="topbar-right">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setSpeechEnabled((v) => !v)}
              title="Toggle browser TTS playback"
            >
              {speechEnabled ? <Volume2 size={15} /> : <VolumeX size={15} />}
              {speechEnabled ? "Voice on" : "Voice muted"}
            </button>

            {callConnected ? (
              <button type="button" className="btn-secondary" onClick={hangUpCall}>
                <PhoneOff size={15} />
                End call
              </button>
            ) : (
              <button type="button" className="btn-primary" onClick={startLiveCall}>
                <PhoneCall size={15} />
                Start live call
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="workspace">
        <section className="workspace-header">
          <div>
            <h1>Hands-free incident command over Twilio ConversationRelay</h1>
            <p className="workspace-subtitle">
              Real-time voice AI agent with sub-10ms barge-in interruption handling, voice plus
              DTMF two-factor confirmation for production runbooks, and structured warm handoff.
            </p>
          </div>

          <div className="telemetry-strip tabular">
            <div className="telemetry-metric">
              <span className="telemetry-label">Active alerts</span>
              <span className="telemetry-value">{firingCount} firing</span>
            </div>
            <div className="telemetry-metric">
              <span className="telemetry-label">Last TTFT</span>
              <span className="telemetry-value">
                {lastTtftMs !== null ? `${lastTtftMs} ms` : "Ready"}
              </span>
            </div>
            <div className="telemetry-metric">
              <span className="telemetry-label">Barge-ins handled</span>
              <span className="telemetry-value">{interruptCount}</span>
            </div>
            <div className="telemetry-metric">
              <span className="telemetry-label">Voice engine</span>
              <span className="telemetry-value">{health?.llmProvider ?? "..."}</span>
            </div>
          </div>
        </section>

        {handoffNotice && <div className="notice-bar notice-ok">{handoffNotice}</div>}

        {activeTab === "console" && (
          <div className="grid-main">
            <section className="panel">
              <div className="panel-head">
                <div>
                  <h2>Live ConversationRelay call stream</h2>
                  <p>
                    Connects directly to /ws/conversation-relay using exact Twilio setup, prompt,
                    interrupt, dtmf, text, and end JSON frames.
                  </p>
                </div>
                <span className={`status-cell ${callConnected ? "status-ok" : "status-warn"}`}>
                  {callConnected ? (isStreaming ? "Streaming TTS" : "Call active") : "Standby"}
                </span>
              </div>

              {pendingForCall && (
                <div className="notice-bar notice-warn">
                  <strong>2FA Guardrail armed:</strong> {pendingForCall.summary}. Press{" "}
                  <strong>DTMF 1</strong> or say <strong>confirm</strong> to execute, or press{" "}
                  <strong>DTMF 0</strong> to cancel.
                </div>
              )}

              <div className="transcript-box" ref={transcriptBoxRef} aria-live="polite">
                {transcript.length === 0 ? (
                  <p className="field-hint" style={{ margin: 0 }}>
                    Click <strong>Start live call</strong> to open a live Twilio ConversationRelay
                    WebSocket session, then speak or run a realistic on-call command below.
                  </p>
                ) : (
                  transcript.map((line) => (
                    <div key={line.id} className="turn">
                      <div className="turn-meta">
                        <span
                          className={`turn-speaker ${
                            line.speaker === "RelayOps" ? "turn-speaker-agent" : ""
                          }`}
                        >
                          {line.speaker}
                        </span>
                        <span className="tabular">{line.meta}</span>
                      </div>
                      <p className="turn-text">{line.text}</p>
                    </div>
                  ))
                )}
              </div>

              <form
                className="prompt-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  sendVoicePrompt(promptInput);
                }}
              >
                <input
                  type="text"
                  className="input"
                  aria-label="Simulated caller speech prompt"
                  placeholder={
                    callConnected
                      ? "Speak or type caller prompt (for example: Diagnose checkout API)..."
                      : "Start a live call first to send voice prompts..."
                  }
                  disabled={!callConnected}
                  value={promptInput}
                  onChange={(e) => setPromptInput(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={!callConnected || !promptInput.trim()}
                >
                  <Send size={14} />
                  Send prompt
                </button>
              </form>

              <div className="quick-prompts">
                <span>Caller scripts:</span>
                {[
                  "What is firing right now?",
                  "Diagnose checkout API",
                  "Roll back checkout API",
                  "Scale webhook worker replicas",
                  "Escalate to human"
                ].map((sample) => (
                  <button
                    key={sample}
                    type="button"
                    className="inline-link-btn"
                    disabled={!callConnected}
                    onClick={() => sendVoicePrompt(sample)}
                  >
                    {sample}
                  </button>
                ))}
              </div>

              <div className="controls-bar">
                <button
                  type="button"
                  className="btn-warn"
                  disabled={!callConnected}
                  onClick={sendBargeInInterrupt}
                >
                  <Hand size={14} />
                  Trigger barge-in interrupt
                </button>

                <div className="dtmf-group">
                  <span className="field-hint">DTMF keypad:</span>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={!callConnected}
                    onClick={() => sendDtmfDigit("1")}
                  >
                    <Hash size={13} />1 Confirm
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={!callConnected}
                    onClick={() => sendDtmfDigit("0")}
                  >
                    <Hash size={13} />0 Cancel
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={!callConnected}
                    onClick={() => sendDtmfDigit("9")}
                  >
                    <Hash size={13} />9 Escalate
                  </button>
                </div>
              </div>
            </section>

            <div>
              <section className="panel">
                <div className="panel-head">
                  <div>
                    <h2>Production incident deck</h2>
                    <p>Live state mutated directly by voice tools and DTMF confirmations.</p>
                  </div>
                  <button type="button" className="btn-secondary" onClick={resetDemoIncidents}>
                    <RefreshCw size={14} />
                    Reset alerts
                  </button>
                </div>

                <table className="data-table tabular">
                  <thead>
                    <tr>
                      <th>Incident</th>
                      <th>Status</th>
                      <th>Telemetry</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.incidents.map((inc) => (
                      <tr key={inc.id}>
                        <td>
                          <strong>
                            {inc.id} · {inc.service}
                          </strong>
                          <div className="field-hint">
                            {inc.severity} · {inc.currentVersion} ({inc.replicas} pods)
                          </div>
                        </td>
                        <td>
                          <span
                            className={`status-cell ${
                              inc.status === "resolved"
                                ? "status-ok"
                                : inc.status === "firing"
                                  ? "status-fire"
                                  : "status-warn"
                            }`}
                          >
                            {inc.status}
                          </span>
                        </td>
                        <td>
                          <div>{inc.errorRatePct}% 5xx</div>
                          <div className="field-hint">{inc.p99LatencyMs} ms p99</div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>

              <section className="panel">
                <div className="panel-head">
                  <div>
                    <h2>Live audit timeline</h2>
                    <p>Every voice tool invocation, barge-in abort, and DTMF confirmation.</p>
                  </div>
                  <Activity size={17} />
                </div>

                <table className="data-table tabular">
                  <tbody>
                    {[...state.timeline]
                      .reverse()
                      .slice(0, 7)
                      .map((evt) => (
                        <tr key={evt.id}>
                          <td style={{ whiteSpace: "nowrap" }} className="field-hint">
                            {evt.timestamp.slice(11, 19)}
                          </td>
                          <td>
                            <strong>{evt.action}</strong>
                            <div className="field-hint">{evt.detail}</div>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </section>
            </div>
          </div>
        )}

        {activeTab === "wire" && (
          <div className="grid-equal">
            <section className="panel">
              <div className="panel-head">
                <div>
                  <h2>Live TwiML webhook output (/twiml/voice)</h2>
                  <p>
                    Exact XML returned to Twilio Programmable Voice with ConversationRelay,
                    Deepgram STT, Google Chirp3 HD voice, DTMF detection, and barge-in enabled.
                  </p>
                </div>
                <button type="button" className="btn-secondary" onClick={refreshServerState}>
                  <RefreshCw size={14} />
                  Reload
                </button>
              </div>
              <pre className="code-block">{twimlXml || "Loading TwiML..."}</pre>
            </section>

            <section className="panel">
              <div className="panel-head">
                <div>
                  <h2>ConversationRelay JSON wire log</h2>
                  <p>
                    Real-time TX/RX frames exchanged over /ws/conversation-relay ({wireFrames.length}{" "}
                    frames captured).
                  </p>
                </div>
              </div>
              <div className="wire-log">
                {wireFrames.length === 0 ? (
                  <div>Start a live call on the Voice command tab to inspect live frames.</div>
                ) : (
                  wireFrames.map((f) => (
                    <div key={f.id} className="wire-line">
                      <span className={f.dir === "TX" ? "wire-tx" : "wire-rx"}>
                        [{f.time} {f.dir}]
                      </span>{" "}
                      {f.json}
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>
        )}

        {activeTab === "outbound" && (
          <div className="grid-equal">
            <section className="panel">
              <div className="panel-head">
                <div>
                  <h2>Judge outbound call trigger</h2>
                  <p>
                    Places a real Twilio Programmable Voice outbound call into RelayOps
                    ConversationRelay when Twilio credentials are configured, or validates dry-run
                    locally.
                  </p>
                </div>
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void triggerOutboundCall();
                }}
              >
                <label
                  htmlFor="judge-phone"
                  style={{ display: "block", fontSize: "var(--text-sm)", fontWeight: 600, marginBottom: "0.35rem" }}
                >
                  Destination phone number (E.164 format)
                </label>
                <div className="prompt-form">
                  <input
                    id="judge-phone"
                    type="tel"
                    className="input tabular"
                    value={outboundPhone}
                    onChange={(e) => setOutboundPhone(e.target.value)}
                    placeholder="+14155550199"
                  />
                  <button type="submit" className="btn-primary" disabled={outboundBusy}>
                    <PhoneCall size={14} />
                    {outboundBusy ? "Dialing..." : "Trigger outbound call"}
                  </button>
                </div>
              </form>

              {outboundResult && (
                <div className={`notice-bar ${outboundResult.ok ? "notice-ok" : "notice-err"}`}>
                  {outboundResult.text}
                </div>
              )}

              <p className="field-hint">
                Twilio PSTN mode:{" "}
                <strong>{health?.twilioConfigured ? "Live credentials configured" : "Local dry-run mode"}</strong>.
                Webhook signature validation uses constant-time HMAC-SHA1 against{" "}
                <code>X-Twilio-Signature</code>.
              </p>
            </section>

            <section className="panel">
              <div className="panel-head">
                <div>
                  <h2>Twilio setup &amp; security checklist</h2>
                  <p>Point any upgraded Twilio phone number webhook directly at /twiml/voice.</p>
                </div>
              </div>

              <table className="data-table">
                <tbody>
                  <tr>
                    <th>Voice webhook</th>
                    <td>
                      <code>POST https://&lt;your-host&gt;/twiml/voice</code>
                    </td>
                  </tr>
                  <tr>
                    <th>WebSocket URL</th>
                    <td>
                      <code>wss://&lt;your-host&gt;/ws/conversation-relay</code>
                    </td>
                  </tr>
                  <tr>
                    <th>Barge-in protocol</th>
                    <td>
                      Aborts active token stream on Twilio <code>interrupt</code> frame and
                      reconciles history to <code>utteranceUntilInterrupt</code>.
                    </td>
                  </tr>
                  <tr>
                    <th>LLM providers</th>
                    <td>
                      Auto-detects <code>OPENAI_API_KEY</code>, <code>ANTHROPIC_API_KEY</code>,{" "}
                      <code>GEMINI_API_KEY</code>, or falls back to zero-key local deterministic
                      voice engine.
                    </td>
                  </tr>
                </tbody>
              </table>
            </section>
          </div>
        )}
      </main>

      <footer className="footer">
        <div>
          RelayOps · Built for the Twilio Voice AI Hackathon (Track 1: The Voice AI Agent) · MIT
          License
        </div>
        <div>Twilio ConversationRelay · Real-time WebSocket streaming &amp; DTMF 2FA guardrails</div>
      </footer>
    </div>
  );
}
