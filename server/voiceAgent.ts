import { IncidentCommandStore, type RunbookActionType } from "./incidents.ts";
import type {
  DtmfMessage,
  InterruptMessage,
  OutboundRelayMessage,
  PromptMessage,
  SetupMessage
} from "./protocol.ts";

export interface ConversationTurn {
  role: "user" | "assistant" | "system";
  content: string;
  interrupted?: boolean;
  timestamp: string;
}

export interface AgentSessionMetrics {
  callSid: string;
  from: string;
  startedAt: string;
  turns: number;
  interruptsHandled: number;
  ttftSamplesMs: number[];
  toolsExecuted: string[];
  activeProvider: "openai" | "anthropic" | "gemini" | "local-deterministic";
}

export type SendFrameFn = (msg: OutboundRelayMessage) => void;

const SYSTEM_VOICE_PROMPT = `You are RelayOps, a calm, concise real-time Voice AI Incident Commander on a live phone call powered by Twilio ConversationRelay.
Rules for spoken voice:
- Keep every answer to 1-3 short, clear sentences suitable for TTS playback.
- Never output markdown, asterisks, bullet lists, or code blocks.
- When the caller asks for status or diagnostics, speak the exact numbers clearly.
- Before executing destructive runbooks (rollback, scale), explicitly require DTMF key 1 or the spoken word "confirm".`;

function detectConfiguredProvider(): AgentSessionMetrics["activeProvider"] {
  if (process.env.OPENAI_API_KEY) return "openai";
  if (process.env.ANTHROPIC_API_KEY) return "anthropic";
  if (process.env.GEMINI_API_KEY) return "gemini";
  return "local-deterministic";
}

function chunkIntoSpeechTokens(text: string): string[] {
  const words = text.trim().split(/\s+/);
  const chunks: string[] = [];
  for (let i = 0; i < words.length; i += 2) {
    const slice = words.slice(i, i + 2).join(" ");
    chunks.push(i + 2 < words.length ? `${slice} ` : slice);
  }
  return chunks.length > 0 ? chunks : [""];
}

export class ConversationRelaySession {
  readonly store: IncidentCommandStore;
  private readonly send: SendFrameFn;
  private readonly tokenDelayMs: number;

  setupInfo: SetupMessage | null = null;
  history: ConversationTurn[] = [];
  metrics: AgentSessionMetrics;

  private activeAbortController: AbortController | null = null;
  private currentSpokenBuffer = "";
  private activeTurnId = 0;

  constructor(
    store: IncidentCommandStore,
    send: SendFrameFn,
    options?: { tokenDelayMs?: number }
  ) {
    this.store = store;
    this.send = send;
    this.tokenDelayMs = options?.tokenDelayMs ?? 28;
    this.metrics = {
      callSid: "CA_PENDING",
      from: "unknown",
      startedAt: new Date().toISOString(),
      turns: 0,
      interruptsHandled: 0,
      ttftSamplesMs: [],
      toolsExecuted: [],
      activeProvider: detectConfiguredProvider()
    };
  }

  handleSetup(msg: SetupMessage): void {
    this.setupInfo = msg;
    this.metrics.callSid = msg.callSid || `CA_${Date.now()}`;
    this.metrics.from = msg.from || "unknown";
    this.metrics.startedAt = new Date().toISOString();

    this.history.push({
      role: "system",
      content: SYSTEM_VOICE_PROMPT,
      timestamp: this.metrics.startedAt
    });

    this.store.addTimeline(
      "system",
      "call_connected",
      `ConversationRelay session ${msg.sessionId} connected from ${msg.from} (provider: ${this.metrics.activeProvider}).`
    );

    this.emitStateSync();
  }

  /**
   * Handles real-time caller barge-in interruption from Twilio ConversationRelay.
   * Immediately cancels any in-flight LLM/token stream and reconciles history
   * to `utteranceUntilInterrupt` so the model knows exactly what the caller heard.
   */
  handleInterrupt(msg: InterruptMessage): void {
    const startedAt = performance.now();
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }

    this.metrics.interruptsHandled += 1;

    const spoken = (msg.utteranceUntilInterrupt || this.currentSpokenBuffer).trim();
    const lastAssistant = [...this.history]
      .reverse()
      .find((turn) => turn.role === "assistant");

    if (lastAssistant) {
      lastAssistant.content = spoken
        ? `${spoken} [interrupted by caller at ${msg.durationUntilInterruptMs}ms]`
        : `[interrupted by caller at ${msg.durationUntilInterruptMs}ms]`;
      lastAssistant.interrupted = true;
    } else if (spoken) {
      this.history.push({
        role: "assistant",
        content: `${spoken} [interrupted by caller at ${msg.durationUntilInterruptMs}ms]`,
        interrupted: true,
        timestamp: new Date().toISOString()
      });
    }

    const abortLatencyMs = Number((performance.now() - startedAt).toFixed(2));
    this.store.addTimeline(
      "caller-voice",
      "barge_in_interrupt",
      `Caller interrupted at ${msg.durationUntilInterruptMs}ms; stream aborted in ${abortLatencyMs}ms.`
    );

    this.send({
      type: "relayops_telemetry",
      event: "interrupt_ack",
      payload: {
        durationUntilInterruptMs: msg.durationUntilInterruptMs,
        utteranceUntilInterrupt: spoken,
        abortLatencyMs
      }
    });
    this.emitStateSync();
  }

  async handleDtmf(msg: DtmfMessage): Promise<void> {
    const digit = (msg.digit || "").trim();
    if (!digit) return;

    this.cancelInFlight();

    if (digit === "1") {
      const result = this.store.executePendingConfirmation(
        this.metrics.callSid,
        "caller-dtmf"
      );
      if (result.ok) {
        this.metrics.toolsExecuted.push(`confirm:${result.action}`);
        await this.streamResponse(
          `Confirmed by keypad. ${result.message} Anything else you want me to check before we close?`
        );
      } else {
        await this.streamResponse(
          "No action is currently staged for keypad confirmation. Ask me to diagnose or roll back an incident first."
        );
      }
      this.emitStateSync();
      return;
    }

    if (digit === "0") {
      this.store.clearPendingConfirmation(this.metrics.callSid);
      this.store.addTimeline(
        "caller-dtmf",
        "cancel_staged_action",
        "Caller pressed 0 to cancel staged production runbook."
      );
      await this.streamResponse(
        "Understood. Staged production action canceled. No changes were applied."
      );
      this.emitStateSync();
      return;
    }

    if (digit === "9") {
      await this.triggerHumanEscalation("Caller pressed DTMF 9 for immediate human escalation.");
      return;
    }

    await this.streamResponse(
      `Received keypad digit ${digit}. Press 1 to confirm a staged action, 0 to cancel, or 9 to transfer to the secondary on-call engineer.`
    );
  }

  async handlePrompt(msg: PromptMessage): Promise<void> {
    const prompt = (msg.voicePrompt || "").trim();
    if (!prompt) return;

    this.cancelInFlight();
    this.metrics.turns += 1;

    this.history.push({
      role: "user",
      content: prompt,
      timestamp: new Date().toISOString()
    });

    const turnStartedAt = performance.now();
    const { spokenReply, shouldEndWithHandoff, toolName } =
      await this.planAndExecuteTurn(prompt);

    if (toolName) {
      this.metrics.toolsExecuted.push(toolName);
      this.send({
        type: "relayops_telemetry",
        event: "tool_call",
        payload: { toolName, prompt }
      });
    }

    const ttftMs = await this.streamResponse(spokenReply, turnStartedAt);
    if (ttftMs !== null) {
      this.metrics.ttftSamplesMs.push(ttftMs);
    }

    this.persistAudit();
    this.emitStateSync();

    if (shouldEndWithHandoff) {
      this.send({
        type: "end",
        handoffData: JSON.stringify(shouldEndWithHandoff)
      });
    }
  }

  private async planAndExecuteTurn(prompt: string): Promise<{
    spokenReply: string;
    toolName?: string;
    shouldEndWithHandoff?: Record<string, unknown>;
  }> {
    const lower = prompt.toLowerCase();
    const pending = this.store.getPendingConfirmation(this.metrics.callSid);

    // 1. Voice 2FA confirmation or cancellation of a staged destructive action
    if (pending) {
      if (/\b(confirm|approve|yes|do it|proceed|execute|go ahead)\b/.test(lower)) {
        const res = this.store.executePendingConfirmation(
          this.metrics.callSid,
          "caller-voice"
        );
        return {
          toolName: `confirm_runbook_action(${pending.action})`,
          spokenReply: res.ok
            ? `Confirmed. ${res.message} Would you like me to check webhook worker next, or wrap up the call?`
            : res.message
        };
      }
      if (/\b(cancel|abort|stop|no|never mind|hold off)\b/.test(lower)) {
        this.store.clearPendingConfirmation(this.metrics.callSid);
        return {
          toolName: "cancel_runbook_action",
          spokenReply:
            "Canceled. The staged production change was discarded and nothing was modified."
        };
      }
    }

    // 2. Escalation / warm human handoff
    if (/\b(escalate|human|transfer|secondary|page someone|hand off|handoff)\b/.test(lower)) {
      const { incident, handoffPayload } = this.store.escalateIncident(
        this.metrics.callSid,
        lower,
        prompt
      );
      return {
        toolName: `escalate_to_human(${incident.id})`,
        spokenReply: `Transferring you to the secondary SRE on call now with full telemetry for ${incident.id} on ${incident.service}. Hold one moment.`,
        shouldEndWithHandoff: handoffPayload
      };
    }

    // 3. Guarded production runbook staging (rollback / scale / cache / circuit breaker)
    let requestedAction: RunbookActionType | null = null;
    if (/\b(roll\s*back|rollback|revert|previous version)\b/.test(lower)) {
      requestedAction = "rollback_deployment";
    } else if (/\b(scale|replicas|add pods|double capacity)\b/.test(lower)) {
      requestedAction = "scale_replicas";
    } else if (/\b(flush|clear cache|purge cache|cdn)\b/.test(lower)) {
      requestedAction = "flush_edge_cache";
    } else if (/\b(circuit breaker|shed load|throttle)\b/.test(lower)) {
      requestedAction = "enable_circuit_breaker";
    }

    if (requestedAction) {
      const staged = this.store.requestRunbookAction(
        this.metrics.callSid,
        lower,
        requestedAction
      );
      return {
        toolName: `request_runbook_action(${staged.action})`,
        spokenReply: `I have staged ${staged.summary} for ${staged.incidentId}. Because this modifies production, press 1 on your keypad or say confirm to execute, or press 0 to cancel.`
      };
    }

    // 4. Diagnostics & root-cause check
    if (
      /\b(diagnos|why|root cause|what happened|commit|health|metrics|latency|error|checkout|webhook)\b/.test(
        lower
      )
    ) {
      const diag = this.store.diagnoseService(lower);
      const nextStep =
        diag.recommendedAction === "rollback_deployment"
          ? `I recommend rolling back to ${diag.incident.previousStableVersion}. Want me to stage that rollback?`
          : `I recommend doubling replicas to ${diag.incident.replicas * 2}. Want me to stage that scale-up?`;
      return {
        toolName: `diagnose_service_health(${diag.incident.service})`,
        spokenReply: `${diag.diagnosis} ${nextStep}`
      };
    }

    // 5. Incident overview / status
    if (/\b(status|incident|alert|firing|active|summary|what's on fire|report)\b/.test(lower)) {
      const active = this.store.getActiveIncidents();
      if (active.length === 0) {
        return {
          toolName: "get_active_incidents",
          spokenReply:
            "All incidents are currently resolved. Checkout API and webhook worker are green with nominal latency."
        };
      }
      const brief = active
        .map(
          (i) =>
            `${i.id}, ${i.severity} on ${i.service}, ${i.errorRatePct} percent errors`
        )
        .join("; and ");
      return {
        toolName: "get_active_incidents",
        spokenReply: `There are ${active.length} active incidents: ${brief}. Which service should we diagnose first?`
      };
    }

    // 6. Optional live external LLM fallback when API key is configured
    const externalReply = await this.tryExternalLlm(prompt);
    if (externalReply) {
      return { spokenReply: externalReply };
    }

    // 7. Helpful concise voice fallback
    const active = this.store.getActiveIncidents();
    return {
      spokenReply:
        active.length > 0
          ? `RelayOps is tracking ${active[0].id} on ${active[0].service}. Ask me to diagnose ${active[0].service}, roll back a deploy, scale replicas, or press 9 to escalate to a human engineer.`
          : "All tracked services are healthy. You can ask for incident status, diagnostics, or press 9 to transfer to on-call."
    };
  }

  private async tryExternalLlm(prompt: string): Promise<string | null> {
    try {
      const context = JSON.stringify(this.store.getActiveIncidents());
      if (process.env.OPENAI_API_KEY) {
        const res = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${process.env.OPENAI_API_KEY}`
          },
          body: JSON.stringify({
            model: process.env.OPENAI_MODEL || "gpt-4o-mini",
            max_tokens: 120,
            messages: [
              { role: "system", content: `${SYSTEM_VOICE_PROMPT}\nLive incidents: ${context}` },
              { role: "user", content: prompt }
            ]
          })
        });
        if (res.ok) {
          const json = (await res.json()) as {
            choices?: { message?: { content?: string } }[];
          };
          return json.choices?.[0]?.message?.content?.trim() ?? null;
        }
      }

      if (process.env.GEMINI_API_KEY) {
        const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    {
                      text: `${SYSTEM_VOICE_PROMPT}\nLive incidents: ${context}\nCaller: ${prompt}`
                    }
                  ]
                }
              ]
            })
          }
        );
        if (res.ok) {
          const json = (await res.json()) as {
            candidates?: { content?: { parts?: { text?: string }[] } }[];
          };
          return json.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? null;
        }
      }
    } catch {
      // Fall back gracefully to deterministic local voice engine on network failure
    }
    return null;
  }

  private async triggerHumanEscalation(reason: string): Promise<void> {
    const { incident, handoffPayload } = this.store.escalateIncident(
      this.metrics.callSid,
      "",
      reason
    );
    this.metrics.toolsExecuted.push(`escalate_to_human(${incident.id})`);
    await this.streamResponse(
      `Escalating ${incident.id} on ${incident.service} to the secondary SRE on call now. Passing full voice context.`
    );
    this.send({
      type: "end",
      handoffData: JSON.stringify(handoffPayload)
    });
    this.persistAudit(reason);
    this.emitStateSync();
  }

  private cancelInFlight(): void {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
  }

  private async streamResponse(
    fullText: string,
    turnStartedAt = performance.now()
  ): Promise<number | null> {
    const controller = new AbortController();
    this.activeAbortController = controller;
    const myTurnId = ++this.activeTurnId;
    this.currentSpokenBuffer = "";

    const assistantTurn: ConversationTurn = {
      role: "assistant",
      content: fullText,
      timestamp: new Date().toISOString()
    };
    this.history.push(assistantTurn);

    const tokens = chunkIntoSpeechTokens(fullText);
    let firstTokenMs: number | null = null;

    for (let i = 0; i < tokens.length; i++) {
      if (controller.signal.aborted || myTurnId !== this.activeTurnId) {
        return firstTokenMs;
      }

      const token = tokens[i];
      const isLast = i === tokens.length - 1;
      if (firstTokenMs === null) {
        firstTokenMs = Math.max(1, Math.round(performance.now() - turnStartedAt));
      }

      this.currentSpokenBuffer += token;
      this.send({
        type: "text",
        token,
        last: isLast,
        interruptible: true
      });

      if (!isLast && this.tokenDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.tokenDelayMs));
      }
    }

    if (this.activeAbortController === controller) {
      this.activeAbortController = null;
    }

    this.send({
      type: "relayops_telemetry",
      event: "turn_metrics",
      payload: {
        ttftMs: firstTokenMs ?? 1,
        tokenCount: tokens.length,
        provider: this.metrics.activeProvider
      }
    });

    return firstTokenMs;
  }

  private persistAudit(handoffReason?: string): void {
    const samples = this.metrics.ttftSamplesMs;
    const avgTtftMs =
      samples.length > 0
        ? Math.round(samples.reduce((a, b) => a + b, 0) / samples.length)
        : 0;
    this.store.recordCallSummary({
      callSid: this.metrics.callSid,
      from: this.metrics.from,
      startedAt: this.metrics.startedAt,
      turns: this.metrics.turns,
      interruptsHandled: this.metrics.interruptsHandled,
      avgTtftMs,
      toolsExecuted: [...this.metrics.toolsExecuted],
      handoffReason
    });
  }

  private emitStateSync(): void {
    this.send({
      type: "relayops_telemetry",
      event: "state_sync",
      payload: this.store.getSnapshot()
    });
  }
}
