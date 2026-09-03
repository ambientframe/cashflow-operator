export type DecisionSource = "deterministic" | "model" | "human";

export type SequenceState =
  | "overdue"
  | "waiting_window"
  | "notice_sent"
  | "waiting_human"
  | "stopped_paid"
  | "stopped_dispute"
  | "escalated"
  | "closed";

export type CustomerPattern = "reliable_newly_late" | "chronic";

export type ReplyLabel = "promise_to_pay" | "dispute" | "noise";

export type EventType =
  | "InvoiceOverdueObserved"
  | "PaymentRecorded"
  | "DisputeFlagged"
  | "InboundReplyObserved"
  | "ReplyClassificationRejected"
  | "ReplyClassificationAccepted"
  | "NoticeSent"
  | "WindowScheduled"
  | "SequenceHeld"
  | "SequenceStopped"
  | "SequenceEscalated"
  | "DownstreamAttemptFailed"
  | "HumanDecisionRecorded"
  | "CallRecorded"
  | "ClockAdvanced";

export const TERMINAL_STATES: ReadonlySet<SequenceState> = new Set([
  "stopped_paid",
  "stopped_dispute",
  "closed",
]);

export const LEGAL_TRANSITIONS: Record<SequenceState, readonly SequenceState[]> = {
  overdue: ["waiting_window", "notice_sent", "waiting_human", "stopped_paid", "stopped_dispute", "escalated", "closed"],
  waiting_window: ["waiting_window", "notice_sent", "waiting_human", "stopped_paid", "stopped_dispute", "escalated", "closed"],
  notice_sent: ["notice_sent", "waiting_window", "waiting_human", "stopped_paid", "stopped_dispute", "escalated", "closed"],
  waiting_human: ["waiting_human", "notice_sent", "waiting_window", "stopped_paid", "stopped_dispute", "escalated", "closed"],
  stopped_paid: ["closed"],
  stopped_dispute: ["closed", "waiting_human"],
  escalated: ["closed", "stopped_paid", "stopped_dispute", "waiting_human"],
  closed: [],
};

export interface InvoiceFacts {
  invoiceId: string;
  customerId: string;
  customerName: string;
  site: string;
  originalAmountCents: number;
  remainingCents: number;
  dueDate: string;
  issuedAt: string;
  pattern: CustomerPattern;
  disputed: boolean;
  priorOnTimeCount: number;
  priorLateCount: number;
}

export interface ReplyClassification {
  label: ReplyLabel;
  confidence: number;
  rationale: string;
  evidenceSpans: string[];
}

export interface DomainEvent {
  eventId: string;
  invoiceId: string;
  type: EventType;
  occurredAt: string;
  recordedAt: string;
  decisionSource: DecisionSource;
  payload: Record<string, unknown>;
}

export interface SideEffect {
  key: string;
  kind: "customer_email" | "owner_notice" | "none";
  body?: string;
  step?: number;
  invoiceId: string;
}

export interface TimelineEntry {
  at: string;
  eventId: string;
  type: EventType;
  what: string;
  why: string;
  source: DecisionSource;
  stateAfter: SequenceState;
}

export interface PersistedSend {
  key: string;
  invoiceId: string;
  step: number;
  templateId: string;
  body: string;
  remainingCents: number;
  decisionSource: DecisionSource;
  occurredAt: string;
  policyVersion: string;
}

export const SEND_PROVENANCE_KEYS = [
  "key",
  "invoiceId",
  "step",
  "templateId",
  "body",
  "remainingCents",
  "decisionSource",
  "occurredAt",
  "policyVersion",
] as const;

export function sendProvenanceOk(send: PersistedSend): boolean {
  return SEND_PROVENANCE_KEYS.every((k) => {
    const value = send[k];
    if (k === "step" || k === "remainingCents") return typeof value === "number";
    return typeof value === "string" && value.length > 0;
  });
}

export type DecisionKind = "send" | "wait_until" | "hold_human" | "stop" | "escalate";

export interface Decision {
  kind: DecisionKind;
  reason: string;
  source: DecisionSource;
  waitUntil?: string;
  step?: number;
  templateId?: string;
  body?: string;
  stopReason?: "paid_in_full" | "dispute" | "human_halt" | "closed";
  pendingCustomerSend: boolean;
}

export interface SequenceRecord {
  invoiceId: string;
  state: SequenceState;
  invoice: InvoiceFacts;
  remainingCents: number;
  disputed: boolean;
  sends: PersistedSend[];
  waitUntil?: string;
  waitingReason?: string;
  waitingAuthority?: "human";
  stopReason?: string;
  nextAction: string;
  lastWhy: string;
  lastSource: DecisionSource;
  timeline: TimelineEntry[];
  downstreamFailures: number;
  humanHalted: boolean;
  callRecorded: boolean;
  replyLabel?: ReplyLabel;
  replySource?: DecisionSource;
  lastDecision?: Decision;
}

export interface EngineSnapshot {
  now: string;
  invoices: SequenceRecord[];
  appliedEventIds: string[];
  emittedEffects: SideEffect[];
  providerMode: "fixture" | "real-provider";
  downstreamOk: boolean;
}

export interface ReduceResult {
  record: SequenceRecord;
  effects: SideEffect[];
  ignored?: "duplicate_event" | "duplicate_inbound_side_effect" | "parked" | "illegal_transition" | "schema_rejected" | "unsupported_input";
  error?: string;
}

export type HumanAction =
  | { type: "halt"; note: string }
  | { type: "escalate"; note: string }
  | { type: "mark_dispute"; note: string }
  | { type: "record_call"; note: string };

export function isLegalTransition(from: SequenceState, to: SequenceState): boolean {
  if (from === to) return true;
  return LEGAL_TRANSITIONS[from].includes(to);
}

export function customerVisible(effects: SideEffect[]): SideEffect[] {
  return effects.filter((e) => e.kind === "customer_email");
}
