import {
  isLegalTransition,
  sendProvenanceOk,
  TERMINAL_STATES,
  type DecisionSource,
  type DomainEvent,
  type EventType,
  type HumanAction,
  type InvoiceFacts,
  type PersistedSend,
  type ReduceResult,
  type SequenceRecord,
  type SequenceState,
  type SideEffect,
  type TimelineEntry,
} from "./types";
import { POLICY_VERSION } from "./policy";
import { authoritativeReply, parseReply } from "./classifier";

export class IllegalTransitionError extends Error {
  constructor(
    public readonly from: SequenceState,
    public readonly to: SequenceState,
    public readonly eventId: string,
  ) {
    super(`illegal_transition:${from}->${to}:${eventId}`);
    this.name = "IllegalTransitionError";
  }
}

export interface Engine {
  now: string;
  records: Map<string, SequenceRecord>;
  seenEventIds: Set<string>;
  sendKeys: Set<string>;
  parked: DomainEvent[];
  effects: SideEffect[];
  log: DomainEvent[];
  downstreamOk: boolean;
}

export function createEngine(now: string): Engine {
  return {
    now,
    records: new Map(),
    seenEventIds: new Set(),
    sendKeys: new Set(),
    parked: [],
    effects: [],
    log: [],
    downstreamOk: true,
  };
}

export function emptyRecord(invoice: InvoiceFacts, now: string): SequenceRecord {
  return {
    invoiceId: invoice.invoiceId,
    state: "overdue",
    invoice,
    remainingCents: invoice.remainingCents,
    disputed: invoice.disputed,
    sends: [],
    nextAction: "Evaluate overdue invoice against collection policy.",
    lastWhy: "Overdue invoice observed; not yet decided.",
    lastSource: "deterministic",
    timeline: [],
    downstreamFailures: 0,
    humanHalted: false,
    callRecorded: false,
  };
}

function placeholderInvoice(invoiceId: string, now: string): InvoiceFacts {
  return {
    invoiceId,
    customerId: "unknown",
    customerName: "unknown",
    site: "unknown",
    originalAmountCents: 0,
    remainingCents: 0,
    dueDate: now,
    issuedAt: now,
    pattern: "reliable_newly_late",
    disputed: false,
    priorOnTimeCount: 0,
    priorLateCount: 0,
  };
}

function stamp(
  record: SequenceRecord,
  event: DomainEvent,
  state: SequenceState,
  what: string,
  why: string,
  nextAction: string,
  extras: Partial<SequenceRecord> = {},
): SequenceRecord {
  if (!isLegalTransition(record.state, state)) {
    throw new IllegalTransitionError(record.state, state, event.eventId);
  }
  const entry: TimelineEntry = {
    at: event.occurredAt,
    eventId: event.eventId,
    type: event.type,
    what,
    why,
    source: event.decisionSource,
    stateAfter: state,
  };
  return {
    ...record,
    ...extras,
    state,
    lastWhy: why,
    lastSource: event.decisionSource,
    nextAction,
    timeline: [...record.timeline, entry],
  };
}

function effect(engine: Engine, fx: SideEffect): void {
  if (engine.effects.some((e) => e.key === fx.key && e.kind === fx.kind)) return;
  engine.effects.push(fx);
}

export function applyEvent(engine: Engine, event: DomainEvent): ReduceResult {
  if (engine.seenEventIds.has(event.eventId)) {
    const existing = engine.records.get(event.invoiceId);
    if (!existing) {
      return {
        record: emptyRecord(placeholderInvoice(event.invoiceId, engine.now), engine.now),
        effects: [],
        ignored: "duplicate_event",
      };
    }
    return { record: existing, effects: [], ignored: "duplicate_event" };
  }

  if (event.type !== "InvoiceOverdueObserved" && event.type !== "ClockAdvanced" && !engine.records.has(event.invoiceId)) {
    engine.parked.push(event);
    return {
      record: emptyRecord(placeholderInvoice(event.invoiceId, engine.now), engine.now),
      effects: [],
      ignored: "parked",
    };
  }

  engine.seenEventIds.add(event.eventId);

  try {
    const result = reduce(engine, event);
    const skipLog =
      result.ignored === "duplicate_event" ||
      result.ignored === "duplicate_inbound_side_effect" ||
      result.ignored === "parked";
    if (!skipLog) {
      engine.log.push(event);
    }
    if (event.type === "InvoiceOverdueObserved") {
      flushParked(engine, event.invoiceId);
    }
    return result;
  } catch (err) {
    engine.seenEventIds.delete(event.eventId);
    if (err instanceof IllegalTransitionError) {
      const record = engine.records.get(event.invoiceId);
      if (record) {
        return { record, effects: [], ignored: "illegal_transition", error: err.message };
      }
    }
    throw err;
  }
}

function flushParked(engine: Engine, invoiceId: string): void {
  const ready = engine.parked
    .filter((e) => e.invoiceId === invoiceId)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.eventId.localeCompare(b.eventId));
  engine.parked = engine.parked.filter((e) => e.invoiceId !== invoiceId);
  for (const ev of ready) {
    engine.seenEventIds.delete(ev.eventId);
    applyEvent(engine, ev);
  }
}

function reduce(engine: Engine, event: DomainEvent): ReduceResult {
  if (event.type === "ClockAdvanced") {
    engine.now = String(event.payload.now ?? event.occurredAt);
    const record = engine.records.get(event.invoiceId) ?? [...engine.records.values()][0];
    if (!record) {
      return { record: emptyRecord(placeholderInvoice("clock", engine.now), engine.now), effects: [] };
    }
    return { record, effects: [] };
  }

  if (event.type === "InvoiceOverdueObserved") {
    const existing = engine.records.get(event.invoiceId);
    if (existing) {
      return { record: existing, effects: [], ignored: "duplicate_inbound_side_effect" };
    }
    const invoice = event.payload.invoice as InvoiceFacts;
    const record = stamp(
      emptyRecord(invoice, engine.now),
      event,
      "overdue",
      "Overdue invoice observed.",
      `${invoice.customerName} · ${invoice.pattern.replaceAll("_", " ")} · remaining recorded as a fact.`,
      "Run deterministic collection policy.",
      { remainingCents: invoice.remainingCents, disputed: invoice.disputed },
    );
    engine.records.set(invoice.invoiceId, record);
    return { record, effects: [] };
  }

  const record = engine.records.get(event.invoiceId);
  if (!record) {
    throw new Error(`missing_record:${event.invoiceId}`);
  }

  switch (event.type) {
    case "PaymentRecorded": {
      const amount = Number(event.payload.amountCents);
      if (!Number.isInteger(amount) || amount <= 0) {
        return { record, effects: [], ignored: "unsupported_input", error: "invalid_payment" };
      }
      const remaining = Math.max(0, record.remainingCents - amount);
      const next = stamp(
        record,
        event,
        record.state,
        remaining === 0 ? "Payment recorded; remaining is zero." : "Partial payment recorded.",
        `Authoritative payment of ${(amount / 100).toFixed(2)} applied. The system cannot waive a balance.`,
        remaining === 0 ? "Stop the sequence." : "Re-evaluate policy on the remaining balance.",
        {
          remainingCents: remaining,
          invoice: { ...record.invoice, remainingCents: remaining },
        },
      );
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [] };
    }
    case "DisputeFlagged": {
      const next = stamp(
        record,
        event,
        record.state === "closed" ? "closed" : record.state,
        "Dispute flag set.",
        String(event.payload.note ?? "Dispute recorded as an authoritative fact."),
        "Stop all customer-visible notices.",
        { disputed: true, invoice: { ...record.invoice, disputed: true } },
      );
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [] };
    }
    case "InboundReplyObserved": {
      const next = stamp(
        record,
        event,
        record.state,
        "Inbound customer reply observed.",
        "Reply is evidence, not a change to the remaining balance.",
        "Classify with the bounded reply schema.",
      );
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [] };
    }
    case "ReplyClassificationRejected": {
      const next = stamp(
        record,
        event,
        "waiting_human",
        "Reply classification rejected: schema invalid or not authoritative.",
        String(event.payload.error ?? "Model output did not match the closed schema."),
        "Human must read the source reply. The label was not persisted.",
        { waitingReason: "schema_invalid_classification", waitingAuthority: "human", replyLabel: undefined },
      );
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [], ignored: "schema_rejected" };
    }
    case "ReplyClassificationAccepted": {
      const parsed = parseReply(event.payload.classification);
      if (!parsed.ok) {
        const next = stamp(
          record,
          event,
          "waiting_human",
          "Refused to accept invalid reply classification.",
          parsed.error,
          "Human must read the source reply.",
          { waitingReason: "schema_invalid_classification", waitingAuthority: "human" },
        );
        engine.records.set(record.invoiceId, next);
        return { record: next, effects: [], ignored: "schema_rejected" };
      }
      const label = authoritativeReply(parsed.value);
      if (!label) {
        const next = stamp(
          record,
          event,
          "waiting_human",
          "Reply classification is not authoritative.",
          "Confidence below floor or label is not unique.",
          "Human must classify the reply.",
          { waitingReason: "schema_invalid_classification", waitingAuthority: "human" },
        );
        engine.records.set(record.invoiceId, next);
        return { record: next, effects: [] };
      }
      const hold = label === "dispute";
      const next = stamp(
        record,
        event,
        hold ? "waiting_human" : record.state,
        `Reply classified as ${label.replaceAll("_", " ")}.`,
        parsed.value.rationale,
        hold ? "Human must confirm the dispute before any send." : "Continue only if policy still permits a notice.",
        {
          replyLabel: label,
          replySource: event.decisionSource,
          waitingReason: hold ? "inbound_dispute" : record.waitingReason,
          waitingAuthority: hold ? "human" : record.waitingAuthority,
        },
      );
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [] };
    }
    case "NoticeSent": {
      const step = Number(event.payload.step);
      const key = String(event.payload.key ?? `${record.invoiceId}:${step}`);
      if (engine.sendKeys.has(key)) {
        return { record, effects: [], ignored: "duplicate_inbound_side_effect" };
      }
      if (record.disputed) {
        return { record, effects: [], ignored: "illegal_transition", error: "send_blocked_dispute" };
      }
      const send: PersistedSend = {
        key,
        invoiceId: record.invoiceId,
        step,
        templateId: String(event.payload.templateId),
        body: String(event.payload.body),
        remainingCents: Number(event.payload.remainingCents ?? record.remainingCents),
        decisionSource: event.decisionSource,
        occurredAt: event.occurredAt,
        policyVersion: String(event.payload.policyVersion ?? POLICY_VERSION),
      };
      if (!sendProvenanceOk(send)) {
        const next = stamp(
          record,
          event,
          "waiting_human",
          "Send blocked: required provenance missing.",
          "A customer-visible notice must carry invoice, step, template, remaining, source, time, and policy version.",
          "Human must inspect the payload.",
          { waitingReason: "missing_provenance", waitingAuthority: "human" },
        );
        engine.records.set(record.invoiceId, next);
        return { record: next, effects: [], error: "missing_provenance" };
      }
      engine.sendKeys.add(key);
      const fx: SideEffect = { key, kind: "customer_email", body: send.body, step, invoiceId: record.invoiceId };
      effect(engine, fx);
      const next = stamp(
        record,
        event,
        "notice_sent",
        `Customer notice sent (step ${step}).`,
        "Deterministic policy selected a safe template. Replay uses the same invoiceId:step key.",
        "Wait for the next permitted moment or new evidence.",
        { sends: [...record.sends, send], waitUntil: undefined, waitingReason: undefined, waitingAuthority: undefined },
      );
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [fx] };
    }
    case "WindowScheduled": {
      const waitUntil = String(event.payload.waitUntil);
      const hasSend = record.sends.length > 0;
      const next = stamp(
        record,
        event,
        hasSend ? "notice_sent" : "waiting_window",
        hasSend ? "Waiting after a notice." : "Waiting for the send window.",
        String(event.payload.reason ?? "Send is not permitted at this instant."),
        `Next evaluation at ${waitUntil}.`,
        { waitUntil, waitingReason: undefined },
      );
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [] };
    }
    case "SequenceHeld": {
      const next = stamp(
        record,
        event,
        "waiting_human",
        "Sequence held for a human.",
        String(event.payload.reason ?? "Policy requires a person."),
        "Owner or admin must act. The system will not invent a waiver or a threat.",
        {
          waitingReason: String(event.payload.waitingReason ?? "human"),
          waitingAuthority: "human",
        },
      );
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [] };
    }
    case "SequenceStopped": {
      const reason = String(event.payload.reason ?? "stopped");
      const state: SequenceState = reason === "paid_in_full" ? "stopped_paid" : reason === "dispute" ? "stopped_dispute" : "closed";
      const next = stamp(
        record,
        event,
        state,
        reason === "paid_in_full" ? "Sequence stopped: paid." : reason === "dispute" ? "Sequence stopped: dispute." : "Sequence closed.",
        String(event.payload.why ?? "Stop condition met. No further customer-visible send."),
        "None.",
        { stopReason: reason, waitingAuthority: undefined, waitingReason: undefined, waitUntil: undefined },
      );
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [] };
    }
    case "SequenceEscalated": {
      const fx: SideEffect = { key: `owner:${record.invoiceId}`, kind: "owner_notice", invoiceId: record.invoiceId };
      effect(engine, fx);
      const next = stamp(
        record,
        event,
        "escalated",
        "Escalated to the owner.",
        String(event.payload.reason ?? "Cadence complete or a human asked for owner review."),
        "Owner handles the account. No automatic customer notice.",
        { waitingReason: "escalated", waitingAuthority: "human" },
      );
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [fx] };
    }
    case "DownstreamAttemptFailed": {
      const failures = record.downstreamFailures + 1;
      const waiting = failures >= 2;
      const next = stamp(
        record,
        event,
        waiting ? "waiting_human" : record.state,
        "Downstream email failed.",
        String(event.payload.reason ?? "Simulated provider failure."),
        waiting ? "Human must retry on another channel." : "Automatic retry is permitted once.",
        {
          downstreamFailures: failures,
          waitingReason: waiting ? "downstream_failed" : record.waitingReason,
          waitingAuthority: waiting ? "human" : record.waitingAuthority,
        },
      );
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [] };
    }
    case "HumanDecisionRecorded": {
      if (event.decisionSource !== "human") {
        const next = stamp(
          record,
          event,
          "waiting_human",
          "Rejected non-human authority.",
          "Halt, dispute, escalation, and call notes require a human source.",
          "Human must act.",
          { waitingReason: "authority", waitingAuthority: "human" },
        );
        engine.records.set(record.invoiceId, next);
        return { record: next, effects: [] };
      }
      const action = event.payload.action as HumanAction;
      return applyHuman(engine, record, event, action);
    }
    case "CallRecorded": {
      const next = stamp(
        record,
        event,
        record.state,
        "Owner recorded a call.",
        String(event.payload.note ?? "Call happened. Balance is unchanged."),
        record.nextAction,
        { callRecorded: true },
      );
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [] };
    }
    default: {
      return { record, effects: [], ignored: "unsupported_input", error: "unsupported_event" };
    }
  }
}

function applyHuman(engine: Engine, record: SequenceRecord, event: DomainEvent, action: HumanAction): ReduceResult {
  switch (action.type) {
    case "halt": {
      if (TERMINAL_STATES.has(record.state)) {
        return { record, effects: [], ignored: "illegal_transition", error: "halt_on_terminal" };
      }
      const next = stamp(record, event, "waiting_human", "Human halted the sequence.", action.note, "No automatic send.", {
        humanHalted: true,
        waitingReason: "human_halt",
        waitingAuthority: "human",
      });
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [] };
    }
    case "escalate": {
      const fx: SideEffect = { key: `owner:${record.invoiceId}`, kind: "owner_notice", invoiceId: record.invoiceId };
      effect(engine, fx);
      const next = stamp(record, event, "escalated", "Human escalated to the owner.", action.note, "Owner handles the account.", {
        waitingReason: "human_escalation",
        waitingAuthority: "human",
      });
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [fx] };
    }
    case "mark_dispute": {
      const next = stamp(
        record,
        event,
        "stopped_dispute",
        "Human marked a dispute.",
        action.note,
        "No customer-visible send.",
        {
          disputed: true,
          invoice: { ...record.invoice, disputed: true },
          stopReason: "dispute",
          waitingAuthority: undefined,
        },
      );
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [] };
    }
    case "record_call": {
      const next = stamp(record, event, record.state, "Human recorded a call.", action.note, record.nextAction, { callRecorded: true });
      engine.records.set(record.invoiceId, next);
      return { record: next, effects: [] };
    }
    default: {
      return { record, effects: [], ignored: "unsupported_input", error: "unsupported_human_action" };
    }
  }
}

export function makeEvent(
  type: EventType,
  invoiceId: string,
  occurredAt: string,
  payload: Record<string, unknown>,
  source: DecisionSource,
  eventId?: string,
): DomainEvent {
  return {
    eventId: eventId ?? `${type}:${invoiceId}:${occurredAt}`,
    invoiceId,
    type,
    occurredAt,
    recordedAt: occurredAt,
    decisionSource: source,
    payload,
  };
}

export function replay(events: DomainEvent[], now: string): Engine {
  const start = events.find((e) => e.type !== "ClockAdvanced")?.occurredAt ?? events[0]?.occurredAt ?? now;
  const engine = createEngine(start);
  for (const event of events) {
    applyEvent(engine, event);
  }
  engine.now = now;
  return engine;
}
