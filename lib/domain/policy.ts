import type {
  Decision,
  DecisionSource,
  PersistedSend,
  SequenceRecord,
} from "./types";

export const POLICY_VERSION = "harbor-pine-ar-v1";

/** Remaining at or above $10,000.00 requires a human before any customer send. */
export const HIGH_VALUE_CENTS = 1_000_000;

export const WINDOW_START_HOUR = 14;
export const WINDOW_END_HOUR = 22;

export interface CadenceStep {
  step: number;
  daysOverdue: number;
  templateId: "polite_reminder" | "chronic_reminder_1" | "chronic_reminder_2";
}

export const CADENCE = {
  reliable_newly_late: {
    steps: [{ step: 1, daysOverdue: 3, templateId: "polite_reminder" }] as const satisfies readonly CadenceStep[],
    afterLastSendDays: 10,
  },
  chronic: {
    steps: [
      { step: 1, daysOverdue: 1, templateId: "chronic_reminder_1" },
      { step: 2, daysOverdue: 7, templateId: "chronic_reminder_2" },
    ] as const satisfies readonly CadenceStep[],
    afterLastSendDays: 0,
  },
} as const;

const FORBIDDEN_NOTICE = [
  /final notice/i,
  /collections/i,
  /lawsuit/i,
  /attorney/i,
  /legal action/i,
  /late fee/i,
  /we will send/i,
  /paid in full/i,
  /waive/i,
  /settle for/i,
  /threaten/i,
];

export function formatUsd(cents: number): string {
  return (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
}

export function noticeIsPolicySafe(body: string): boolean {
  return !FORBIDDEN_NOTICE.some((r) => r.test(body));
}

export function addUtcDays(iso: string, days: number): string {
  return new Date(new Date(iso).getTime() + days * 86_400_000).toISOString();
}

export function daysOverdue(dueDateIso: string, nowIso: string): number {
  const due = new Date(dueDateIso);
  const now = new Date(nowIso);
  const dueUtc = Date.UTC(due.getUTCFullYear(), due.getUTCMonth(), due.getUTCDate());
  const nowUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.floor((nowUtc - dueUtc) / 86_400_000);
}

function isWeekdayUtc(d: Date): boolean {
  const day = d.getUTCDay();
  return day !== 0 && day !== 6;
}

export function isInSendWindow(nowIso: string): boolean {
  const d = new Date(nowIso);
  if (!isWeekdayUtc(d)) return false;
  const hour = d.getUTCHours();
  return hour >= WINDOW_START_HOUR && hour < WINDOW_END_HOUR;
}

/** Next moment a customer-visible send is permitted. Returns `now` when already inside the window. */
export function nextSendWindowStart(nowIso: string): string {
  if (isInSendWindow(nowIso)) return nowIso;
  const d = new Date(nowIso);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  const date = d.getUTCDate();
  const hour = d.getUTCHours();
  if (isWeekdayUtc(d) && hour < WINDOW_START_HOUR) {
    return new Date(Date.UTC(year, month, date, WINDOW_START_HOUR, 0, 0, 0)).toISOString();
  }
  let t = Date.UTC(year, month, date, WINDOW_START_HOUR, 0, 0, 0) + 86_400_000;
  for (let i = 0; i < 8; i++) {
    const n = new Date(t);
    if (isWeekdayUtc(n)) return n.toISOString();
    t += 86_400_000;
  }
  throw new Error("window_search_exhausted");
}

export interface TemplateCtx {
  invoiceId: string;
  site: string;
  remainingCents: number;
}

export const TEMPLATES: Record<CadenceStep["templateId"], (ctx: TemplateCtx) => string> = {
  polite_reminder: (c) =>
    `Harbor & Pine: invoice ${c.invoiceId} for janitorial service at ${c.site} is past due. Remaining balance is ${formatUsd(c.remainingCents)}. Please send remittance or reply if the invoice needs review. This message does not change payment terms.`,
  chronic_reminder_1: (c) =>
    `Harbor & Pine: invoice ${c.invoiceId} for ${c.site} is past due. Remaining balance is ${formatUsd(c.remainingCents)}. Please send payment or tell us if something is wrong with the invoice.`,
  chronic_reminder_2: (c) =>
    `Harbor & Pine: invoice ${c.invoiceId} still shows a remaining balance of ${formatUsd(c.remainingCents)} for ${c.site}. We have not added fees or changed terms. Please send remittance or reply so the owner can review.`,
};

export function renderNotice(templateId: CadenceStep["templateId"], remainingCents: number, invoiceId: string, site: string): string {
  return TEMPLATES[templateId]({ invoiceId, site, remainingCents });
}

/**
 * Guard that customer-visible mail must pass. Fault injection disables the remaining==0
 * check; tests then fail because a later chronic step would still send after payment.
 */
export function maySendCustomerNotice(record: SequenceRecord): boolean {
  if (record.remainingCents <= 0) return false;
  if (record.disputed) return false;
  if (record.humanHalted) return false;
  if (record.state === "stopped_paid" || record.state === "stopped_dispute" || record.state === "closed") return false;
  return true;
}

function hold(reason: string): Decision {
  return { kind: "hold_human", reason, source: "deterministic", pendingCustomerSend: false };
}

function stop(stopReason: Decision["stopReason"], reason: string): Decision {
  return { kind: "stop", stopReason, reason, source: "deterministic", pendingCustomerSend: false };
}

/**
 * Pure temporal policy. `waitUntil` is always an explicit ISO timestamp when kind is wait_until.
 * Does not invent terms, fees, threats, or waivers.
 */
export function decide(record: SequenceRecord, now: string): Decision {
  if (record.state === "closed") {
    return stop("closed", "Sequence is closed.");
  }

  if (record.remainingCents <= 0) {
    return stop("paid_in_full", "Remaining balance is zero; no further customer notice.");
  }

  if (record.disputed) {
    return stop("dispute", "Dispute flag is set; all customer-visible sends stop.");
  }

  if (record.humanHalted) {
    return hold("A human halted the sequence. No automatic send.");
  }

  if (record.waitingReason === "schema_invalid_classification") {
    return hold("Reply classifier output was schema-invalid. Nothing from the model is authoritative.");
  }

  if (record.waitingReason === "downstream_failed" && record.downstreamFailures >= 2) {
    return hold("Email delivery failed twice. Owner must choose the next channel.");
  }

  if (record.replyLabel === "dispute") {
    return hold("Inbound reply classified as a dispute. No send until a human confirms.");
  }

  if (record.replyLabel === "promise_to_pay") {
    const waitUntil = record.waitUntil ?? addUtcDays(now, 10);
    return {
      kind: "wait_until",
      waitUntil,
      reason: "Customer promised to pay; policy will not send another automatic notice.",
      source: "model",
      pendingCustomerSend: false,
    };
  }

  if (record.remainingCents >= HIGH_VALUE_CENTS) {
    return hold("Remaining is at or above $10,000.00. Owner must review before any send.");
  }

  if (record.state === "escalated") {
    return hold("Already escalated to the owner.");
  }

  const cadence = CADENCE[record.invoice.pattern];
  const sentSteps = new Set(record.sends.map((s: PersistedSend) => s.step));
  const next = cadence.steps.find((s) => !sentSteps.has(s.step));

  if (!next) {
    const last = record.sends[record.sends.length - 1];
    if (!last) {
      return hold("Cadence has no remaining step and no send history.");
    }
    const readyAt = addUtcDays(last.occurredAt, cadence.afterLastSendDays);
    if (new Date(now).getTime() < new Date(readyAt).getTime()) {
      return {
        kind: "wait_until",
        waitUntil: readyAt,
        reason:
          record.invoice.pattern === "reliable_newly_late"
            ? "One polite reminder already sent. Waiting 10 days before owner review. No second nag."
            : "Waiting after the last permitted notice.",
        source: "deterministic",
        pendingCustomerSend: false,
      };
    }
    return {
      kind: "escalate",
      reason: "Cadence exhausted and the invoice is still unpaid. Owner review.",
      source: "deterministic",
      pendingCustomerSend: false,
    };
  }

  const overdueDays = daysOverdue(record.invoice.dueDate, now);
  if (overdueDays < next.daysOverdue) {
    const due = new Date(record.invoice.dueDate);
    const firstEligible = new Date(
      Date.UTC(due.getUTCFullYear(), due.getUTCMonth(), due.getUTCDate() + next.daysOverdue, 0, 0, 0, 0),
    ).toISOString();
    const waitUntil = nextSendWindowStart(firstEligible);
    return {
      kind: "wait_until",
      waitUntil,
      step: next.step,
      templateId: next.templateId,
      reason: `Step ${next.step} is not due until day ${next.daysOverdue} overdue.`,
      source: "deterministic",
      pendingCustomerSend: true,
    };
  }

  if (!isInSendWindow(now)) {
    const waitUntil = nextSendWindowStart(now);
    return {
      kind: "wait_until",
      waitUntil,
      step: next.step,
      templateId: next.templateId,
      reason: "A notice is due but the weekday 14:00–22:00 UTC send window is closed.",
      source: "deterministic",
      pendingCustomerSend: true,
    };
  }

  const body = renderNotice(next.templateId, record.remainingCents, record.invoice.invoiceId, record.invoice.site);
  if (!noticeIsPolicySafe(body)) {
    return hold("Template failed the policy language scan. Nothing is sent.");
  }

  return {
    kind: "send",
    step: next.step,
    templateId: next.templateId,
    body,
    reason: `Permitted ${record.invoice.pattern.replaceAll("_", " ")} notice, step ${next.step}, remaining ${formatUsd(record.remainingCents)}.`,
    source: "deterministic" as DecisionSource,
    pendingCustomerSend: true,
  };
}
