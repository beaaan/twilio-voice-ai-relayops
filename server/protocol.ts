/**
 * Twilio ConversationRelay TwiML & WebSocket JSON Protocol Types
 * Reference: https://www.twilio.com/docs/voice/twiml/connect/conversationrelay
 */

export interface SetupMessage {
  type: "setup";
  sessionId: string;
  accountSid: string;
  callSid: string;
  parentCallSid?: string;
  from: string;
  to: string;
  forwardedFrom?: string;
  callerName?: string;
  direction?: "inbound" | "outbound-api";
  callType?: string;
  callStatus?: string;
  customParameters?: Record<string, string>;
}

export interface PromptMessage {
  type: "prompt";
  voicePrompt: string;
  lang?: string;
  last?: boolean;
}

export interface InterruptMessage {
  type: "interrupt";
  utteranceUntilInterrupt: string;
  durationUntilInterruptMs: number;
}

export interface DtmfMessage {
  type: "dtmf";
  digit: string;
}

export interface ErrorMessage {
  type: "error";
  description: string;
}

export type InboundRelayMessage =
  | SetupMessage
  | PromptMessage
  | InterruptMessage
  | DtmfMessage
  | ErrorMessage;

export interface OutboundTextMessage {
  type: "text";
  token: string;
  last: boolean;
  interruptible?: boolean;
  preemptible?: boolean;
}

export interface OutboundEndMessage {
  type: "end";
  handoffData?: string;
}

export interface OutboundSendDigitsMessage {
  type: "sendDigits";
  digits: string;
}

export interface OutboundLanguageMessage {
  type: "language";
  ttsLanguage?: string;
  transcriptionLanguage?: string;
}

export interface OutboundTelemetryMessage {
  type: "relayops_telemetry";
  event: "tool_call" | "state_sync" | "turn_metrics" | "interrupt_ack";
  payload: Record<string, unknown>;
}

export type OutboundRelayMessage =
  | OutboundTextMessage
  | OutboundEndMessage
  | OutboundSendDigitsMessage
  | OutboundLanguageMessage
  | OutboundTelemetryMessage;

export interface TwiMLOptions {
  wsUrl: string;
  welcomeGreeting?: string;
  voice?: string;
  ttsProvider?: string;
  transcriptionProvider?: string;
  language?: string;
  interruptible?: boolean;
  dtmfDetection?: boolean;
  customParameters?: Record<string, string>;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function buildConversationRelayTwiml(options: TwiMLOptions): string {
  const greeting =
    options.welcomeGreeting ??
    "RelayOps incident command online. Checkout API error rate is elevated. Ask for diagnostics, or interrupt me anytime.";
  const voice = options.voice ?? "Google.en-US-Chirp3-HD-Aoede";
  const ttsProvider = options.ttsProvider ?? "Google";
  const transcriptionProvider = options.transcriptionProvider ?? "Deepgram";
  const language = options.language ?? "en-US";
  const interruptible = options.interruptible ?? true;
  const dtmfDetection = options.dtmfDetection ?? true;

  const paramsXml = Object.entries(options.customParameters ?? {})
    .map(
      ([name, val]) =>
        `      <Parameter name="${escapeXml(name)}" value="${escapeXml(val)}" />`
    )
    .join("\n");

  const innerParams = paramsXml ? `\n${paramsXml}\n    ` : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay
      url="${escapeXml(options.wsUrl)}"
      welcomeGreeting="${escapeXml(greeting)}"
      ttsProvider="${escapeXml(ttsProvider)}"
      voice="${escapeXml(voice)}"
      transcriptionProvider="${escapeXml(transcriptionProvider)}"
      language="${escapeXml(language)}"
      dtmfDetection="${dtmfDetection ? "true" : "false"}"
      interruptible="${interruptible ? "true" : "false"}"
    >${innerParams}</ConversationRelay>
  </Connect>
</Response>`;
}

export function parseInboundMessage(raw: string): InboundRelayMessage | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed.type !== "string") return null;
    switch (parsed.type) {
      case "setup":
      case "prompt":
      case "interrupt":
      case "dtmf":
      case "error":
        return parsed as unknown as InboundRelayMessage;
      default:
        return null;
    }
  } catch {
    return null;
  }
}
