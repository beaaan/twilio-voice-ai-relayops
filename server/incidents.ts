export type IncidentSeverity = "SEV-1" | "SEV-2" | "SEV-3";
export type IncidentStatus = "firing" | "mitigating" | "resolved" | "escalated";

export type RunbookActionType =
  | "rollback_deployment"
  | "scale_replicas"
  | "flush_edge_cache"
  | "enable_circuit_breaker";

export interface IncidentRecord {
  id: string;
  service: string;
  title: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  errorRatePct: number;
  p99LatencyMs: number;
  replicas: number;
  currentVersion: string;
  previousStableVersion: string;
  suspectCommit: string;
  rootCauseHint: string;
  updatedAt: string;
}

export interface PendingConfirmation {
  incidentId: string;
  action: RunbookActionType;
  summary: string;
  dtmfKey: string;
  spokenCode: string;
  createdAt: string;
}

export interface TimelineEntry {
  id: string;
  timestamp: string;
  actor: "voice-agent" | "caller-dtmf" | "caller-voice" | "system";
  action: string;
  detail: string;
}

export interface CallAuditSummary {
  callSid: string;
  from: string;
  startedAt: string;
  turns: number;
  interruptsHandled: number;
  avgTtftMs: number;
  toolsExecuted: string[];
  handoffReason?: string;
}

function createInitialIncidents(): IncidentRecord[] {
  const now = new Date().toISOString();
  return [
    {
      id: "INC-402",
      service: "checkout-api",
      title: "Checkout API 503 spike after v4.18.2 deploy",
      severity: "SEV-1",
      status: "firing",
      errorRatePct: 14.8,
      p99LatencyMs: 2480,
      replicas: 6,
      currentVersion: "v4.18.2",
      previousStableVersion: "v4.18.1",
      suspectCommit: "9c4f21a (increased DB pool timeout without max-idle cap)",
      rootCauseHint:
        "PostgreSQL read-replica connection pool saturated at 100% starting 4 minutes after v4.18.2 rollout.",
      updatedAt: now
    },
    {
      id: "INC-399",
      service: "webhook-worker",
      title: "Payment webhook queue lag above 45 seconds",
      severity: "SEV-2",
      status: "firing",
      errorRatePct: 3.2,
      p99LatencyMs: 910,
      replicas: 4,
      currentVersion: "v2.9.0",
      previousStableVersion: "v2.8.4",
      suspectCommit: "2b8e11c (unbounded retry batch size)",
      rootCauseHint:
        "Worker pods CPU-throttled at 94%; scaling replicas from 4 to 8 drains backlog within 90 seconds.",
      updatedAt: now
    }
  ];
}

export class IncidentCommandStore {
  private incidents: IncidentRecord[] = createInitialIncidents();
  private timeline: TimelineEntry[] = [
    {
      id: "evt-0",
      timestamp: new Date().toISOString(),
      actor: "system",
      action: "alert_triggered",
      detail: "Pager alert INC-402 (SEV-1 checkout-api 14.8% 5xx) routed to RelayOps voice line."
    }
  ];
  private pendingConfirmations = new Map<string, PendingConfirmation>();
  private recentCalls: CallAuditSummary[] = [];

  reset(): void {
    this.incidents = createInitialIncidents();
    this.pendingConfirmations.clear();
    this.timeline = [
      {
        id: `evt-${Date.now()}`,
        timestamp: new Date().toISOString(),
        actor: "system",
        action: "alert_triggered",
        detail: "Incident deck reset: INC-402 (SEV-1 checkout-api) and INC-399 (SEV-2 webhook-worker) firing."
      }
    ];
  }

  getSnapshot() {
    return {
      incidents: this.incidents.map((i) => ({ ...i })),
      timeline: this.timeline.slice(-20),
      pendingConfirmations: Array.from(this.pendingConfirmations.entries()).map(
        ([callSid, pending]) => ({ callSid, ...pending })
      ),
      recentCalls: this.recentCalls.slice(-8)
    };
  }

  getActiveIncidents(): IncidentRecord[] {
    return this.incidents.filter((i) => i.status !== "resolved");
  }

  findIncident(query: string): IncidentRecord | undefined {
    const q = query.toLowerCase();
    return (
      this.incidents.find(
        (i) =>
          q.includes(i.id.toLowerCase()) ||
          q.includes(i.service.toLowerCase()) ||
          (q.includes("checkout") && i.service === "checkout-api") ||
          (q.includes("webhook") && i.service === "webhook-worker")
      ) ?? this.incidents[0]
    );
  }

  diagnoseService(serviceQuery: string): {
    incident: IncidentRecord;
    recommendedAction: RunbookActionType;
    diagnosis: string;
  } {
    const incident = this.findIncident(serviceQuery) ?? this.incidents[0];
    const recommendedAction: RunbookActionType =
      incident.service === "checkout-api" ? "rollback_deployment" : "scale_replicas";

    this.addTimeline(
      "voice-agent",
      "diagnose_service_health",
      `Inspected ${incident.service} (${incident.id}): ${incident.errorRatePct}% 5xx, ${incident.p99LatencyMs}ms p99.`
    );

    return {
      incident,
      recommendedAction,
      diagnosis: `${incident.id} on ${incident.service} is ${incident.status} at ${incident.errorRatePct}% error rate and ${incident.p99LatencyMs} millisecond p99 latency. Root cause: ${incident.rootCauseHint}`
    };
  }

  requestRunbookAction(
    callSid: string,
    incidentQuery: string,
    action: RunbookActionType
  ): PendingConfirmation {
    const incident = this.findIncident(incidentQuery) ?? this.incidents[0];
    const actionLabels: Record<RunbookActionType, string> = {
      rollback_deployment: `Rollback ${incident.service} from ${incident.currentVersion} to ${incident.previousStableVersion}`,
      scale_replicas: `Scale ${incident.service} replicas from ${incident.replicas} to ${incident.replicas * 2}`,
      flush_edge_cache: `Flush edge CDN cache for ${incident.service}`,
      enable_circuit_breaker: `Enable strict circuit breaker on ${incident.service}`
    };

    const pending: PendingConfirmation = {
      incidentId: incident.id,
      action,
      summary: actionLabels[action],
      dtmfKey: "1",
      spokenCode: "confirm",
      createdAt: new Date().toISOString()
    };

    this.pendingConfirmations.set(callSid, pending);
    this.addTimeline(
      "voice-agent",
      "awaiting_2fa_confirmation",
      `Staged ${pending.summary}. Waiting for DTMF key 1 or spoken confirmation.`
    );

    return pending;
  }

  getPendingConfirmation(callSid: string): PendingConfirmation | undefined {
    return this.pendingConfirmations.get(callSid);
  }

  clearPendingConfirmation(callSid: string): void {
    this.pendingConfirmations.delete(callSid);
  }

  executePendingConfirmation(
    callSid: string,
    actor: "caller-dtmf" | "caller-voice"
  ): { ok: boolean; message: string; incident?: IncidentRecord; action?: RunbookActionType } {
    const pending = this.pendingConfirmations.get(callSid);
    if (!pending) {
      return { ok: false, message: "There is no staged production action awaiting confirmation." };
    }

    const incident = this.incidents.find((i) => i.id === pending.incidentId);
    if (!incident) {
      this.pendingConfirmations.delete(callSid);
      return { ok: false, message: `Incident ${pending.incidentId} no longer exists.` };
    }

    const now = new Date().toISOString();
    switch (pending.action) {
      case "rollback_deployment":
        incident.currentVersion = incident.previousStableVersion;
        incident.errorRatePct = 0.2;
        incident.p99LatencyMs = 142;
        incident.status = "resolved";
        incident.updatedAt = now;
        break;
      case "scale_replicas":
        incident.replicas = incident.replicas * 2;
        incident.errorRatePct = 0.4;
        incident.p99LatencyMs = 185;
        incident.status = "resolved";
        incident.updatedAt = now;
        break;
      case "flush_edge_cache":
        incident.p99LatencyMs = Math.max(120, Math.round(incident.p99LatencyMs * 0.6));
        incident.status = "mitigating";
        incident.updatedAt = now;
        break;
      case "enable_circuit_breaker":
        incident.errorRatePct = Math.max(0.5, Number((incident.errorRatePct * 0.25).toFixed(1)));
        incident.status = "mitigating";
        incident.updatedAt = now;
        break;
    }

    this.pendingConfirmations.delete(callSid);
    this.addTimeline(
      actor,
      pending.action,
      `Executed ${pending.summary}. ${incident.service} now at ${incident.errorRatePct}% errors and ${incident.p99LatencyMs}ms p99 (${incident.status}).`
    );

    return {
      ok: true,
      incident: { ...incident },
      action: pending.action,
      message: `${pending.summary} completed. ${incident.service} error rate dropped to ${incident.errorRatePct} percent and p99 latency is ${incident.p99LatencyMs} milliseconds.`
    };
  }

  escalateIncident(
    callSid: string,
    incidentQuery: string,
    reason: string
  ): { incident: IncidentRecord; handoffPayload: Record<string, unknown> } {
    const incident = this.findIncident(incidentQuery) ?? this.incidents[0];
    incident.status = "escalated";
    incident.updatedAt = new Date().toISOString();
    this.pendingConfirmations.delete(callSid);

    const handoffPayload = {
      reason,
      incidentId: incident.id,
      service: incident.service,
      severity: incident.severity,
      errorRatePct: incident.errorRatePct,
      p99LatencyMs: incident.p99LatencyMs,
      escalatedAt: incident.updatedAt,
      targetRotation: "secondary-sre-oncall"
    };

    this.addTimeline(
      "voice-agent",
      "escalate_to_human",
      `Warm handoff initiated for ${incident.id} (${reason}) to secondary-sre-oncall.`
    );

    return { incident: { ...incident }, handoffPayload };
  }

  recordCallSummary(summary: CallAuditSummary): void {
    const idx = this.recentCalls.findIndex((c) => c.callSid === summary.callSid);
    if (idx >= 0) this.recentCalls[idx] = summary;
    else this.recentCalls.push(summary);
  }

  addTimeline(
    actor: TimelineEntry["actor"],
    action: string,
    detail: string
  ): void {
    this.timeline.push({
      id: `evt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      actor,
      action,
      detail
    });
  }
}
