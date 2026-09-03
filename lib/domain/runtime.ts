import { authoritativeReply, classifyReply, classifierFromEnv, parseReply, type Classifier } from "./classifier";
import { applyEvent, createEngine, makeEvent, replay, type Engine } from "./engine";
import { decide, HIGH_VALUE_CENTS, maySendCustomerNotice, POLICY_VERSION } from "./policy";
import { TERMINAL_STATES, type DecisionSource, type EngineSnapshot, type HumanAction, type InvoiceFacts, type SequenceRecord } from "./types";

export interface PersistedStore {
  now: string;
  events: import("./types").DomainEvent[];
  providerMode: "fixture" | "real-provider";
  downstreamOk: boolean;
}

export function snapshot(engine: Engine, providerMode: "fixture" | "real-provider"): EngineSnapshot {
  return {
    now: engine.now,
    invoices: [...engine.records.values()]
      .sort((a, b) => a.invoice.dueDate.localeCompare(b.invoice.dueDate) || a.invoiceId.localeCompare(b.invoiceId))
      .map((r) => ({ ...r, lastDecision: decide(r, engine.now) })),
    appliedEventIds: [...engine.seenEventIds],
    emittedEffects: engine.effects,
    providerMode,
    downstreamOk: engine.downstreamOk,
  };
}

export function applyPolicy(engine: Engine, invoiceId: string): void {
  const record = engine.records.get(invoiceId);
  if (!record) return;
  if (TERMINAL_STATES.has(record.state)) return;

  const decision = decide(record, engine.now);

  if (decision.kind === "send") {
    if (!maySendCustomerNotice(record)) {
      const reason = record.remainingCents <= 0 ? "paid_in_full" : record.disputed ? "dispute" : "human_halt";
      applyEvent(
        engine,
        makeEvent(
          "SequenceStopped",
          invoiceId,
          engine.now,
          { reason, why: decision.reason },
          "deterministic",
          `stop:${invoiceId}:${reason}`,
        ),
      );
      return;
    }
    const step = decision.step ?? 1;
    const key = `${invoiceId}:${step}`;
    const sendId = `notice:${key}`;
    if (engine.sendKeys.has(key) || engine.seenEventIds.has(sendId)) return;

    if (!engine.downstreamOk) {
      const attempt = record.downstreamFailures + 1;
      applyEvent(
        engine,
        makeEvent("DownstreamAttemptFailed", invoiceId, engine.now, { reason: "email_provider_timeout", attempt }, "deterministic", `df:${invoiceId}:${step}:${attempt}`),
      );
      const rec2 = engine.records.get(invoiceId)!;
      if (rec2.downstreamFailures < 2) {
        applyEvent(
          engine,
          makeEvent(
            "DownstreamAttemptFailed",
            invoiceId,
            engine.now,
            { reason: "email_provider_timeout", attempt: rec2.downstreamFailures + 1 },
            "deterministic",
            `df:${invoiceId}:${step}:${rec2.downstreamFailures + 1}`,
          ),
        );
      }
      return;
    }

    applyEvent(
      engine,
      makeEvent(
        "NoticeSent",
        invoiceId,
        engine.now,
        {
          step,
          templateId: decision.templateId,
          body: decision.body,
          remainingCents: record.remainingCents,
          key,
          policyVersion: POLICY_VERSION,
        },
        "deterministic",
        sendId,
      ),
    );
    return;
  }

  if (decision.kind === "wait_until" && decision.waitUntil) {
    applyEvent(
      engine,
      makeEvent(
        "WindowScheduled",
        invoiceId,
        engine.now,
        { waitUntil: decision.waitUntil, reason: decision.reason, pendingCustomerSend: decision.pendingCustomerSend },
        "deterministic",
        `wait:${invoiceId}:${decision.waitUntil}:${decision.pendingCustomerSend ? "send" : "hold"}`,
      ),
    );
    return;
  }

  if (decision.kind === "hold_human") {
    let waitingReason = "human";
    if (record.humanHalted) waitingReason = "human_halt";
    else if (record.waitingReason === "schema_invalid_classification") waitingReason = "schema_invalid_classification";
    else if (record.waitingReason === "downstream_failed") waitingReason = "downstream_failed";
    else if (record.replyLabel === "dispute") waitingReason = "inbound_dispute";
    else if (record.remainingCents >= HIGH_VALUE_CENTS) waitingReason = "high_value";
    applyEvent(
      engine,
      makeEvent("SequenceHeld", invoiceId, engine.now, { reason: decision.reason, waitingReason }, "deterministic", `hold:${invoiceId}:${waitingReason}`),
    );
    return;
  }

  if (decision.kind === "stop") {
    const reason = decision.stopReason ?? "closed";
    applyEvent(
      engine,
      makeEvent("SequenceStopped", invoiceId, engine.now, { reason, why: decision.reason }, "deterministic", `stop:${invoiceId}:${reason}`),
    );
    return;
  }

  if (decision.kind === "escalate") {
    applyEvent(
      engine,
      makeEvent("SequenceEscalated", invoiceId, engine.now, { reason: decision.reason }, "deterministic", `escalate:${invoiceId}`),
    );
  }
}

export function ingestOverdue(engine: Engine, invoice: InvoiceFacts): SequenceRecord {
  applyEvent(
    engine,
    makeEvent("InvoiceOverdueObserved", invoice.invoiceId, engine.now, { invoice }, "deterministic", `overdue:${invoice.invoiceId}`),
  );
  applyPolicy(engine, invoice.invoiceId);
  return engine.records.get(invoice.invoiceId)!;
}

export function recordPayment(engine: Engine, invoiceId: string, amountCents: number, at = engine.now): SequenceRecord {
  applyEvent(
    engine,
    makeEvent("PaymentRecorded", invoiceId, at, { amountCents }, "deterministic", `pay:${invoiceId}:${amountCents}:${at}`),
  );
  applyPolicy(engine, invoiceId);
  return engine.records.get(invoiceId)!;
}

export function flagDispute(engine: Engine, invoiceId: string, note: string, at = engine.now, source: DecisionSource = "human"): SequenceRecord {
  applyEvent(engine, makeEvent("DisputeFlagged", invoiceId, at, { note }, source, `dispute:${invoiceId}`));
  applyPolicy(engine, invoiceId);
  return engine.records.get(invoiceId)!;
}

export function applyHumanAction(engine: Engine, invoiceId: string, action: HumanAction, at = engine.now): SequenceRecord {
  applyEvent(
    engine,
    makeEvent("HumanDecisionRecorded", invoiceId, at, { action }, "human", `human:${invoiceId}:${action.type}:${at}`),
  );
  applyPolicy(engine, invoiceId);
  return engine.records.get(invoiceId)!;
}

export async function applyReplyWithClassifier(
  engine: Engine,
  invoiceId: string,
  text: string,
  classifier: Classifier,
): Promise<SequenceRecord> {
  const raw = await classifier.classify(text);
  return applyReply(engine, invoiceId, raw, classifier.mode === "fixture" ? "model" : "model", text);
}

export function applyReply(engine: Engine, invoiceId: string, raw: unknown, source: DecisionSource, text?: string): SequenceRecord {
  applyEvent(
    engine,
    makeEvent("InboundReplyObserved", invoiceId, engine.now, { raw, text }, source, `reply:${invoiceId}:${engine.log.length}`),
  );
  const parsed = parseReply(raw);
  if (!parsed.ok) {
    applyEvent(
      engine,
      makeEvent("ReplyClassificationRejected", invoiceId, engine.now, { error: parsed.error }, source, `replyrej:${invoiceId}:${engine.log.length}`),
    );
  } else {
    const label = authoritativeReply(parsed.value);
    if (!label) {
      applyEvent(
        engine,
        makeEvent("ReplyClassificationRejected", invoiceId, engine.now, { error: "below_confidence_or_conflict" }, source, `replyrej:${invoiceId}:${engine.log.length}`),
      );
    } else {
      applyEvent(
        engine,
        makeEvent("ReplyClassificationAccepted", invoiceId, engine.now, { classification: parsed.value, label }, source, `replyacc:${invoiceId}:${label}`),
      );
    }
  }
  applyPolicy(engine, invoiceId);
  return engine.records.get(invoiceId)!;
}

export function advanceClock(engine: Engine, now: string): void {
  applyEvent(engine, makeEvent("ClockAdvanced", "clock", now, { now }, "deterministic", `clock:${now}`));
  for (const id of [...engine.records.keys()]) {
    applyPolicy(engine, id);
  }
}

export { classifyReply, classifierFromEnv, createEngine, decide, replay, makeEvent, applyEvent };
