import { describe, expect, it } from "vitest";
import { classifyReply, parseReply, authoritativeReply } from "@/lib/domain/classifier";
import { applyEvent, createEngine, makeEvent, replay } from "@/lib/domain/engine";
import {
  CADENCE,
  decide,
  formatUsd,
  isInSendWindow,
  maySendCustomerNotice,
  nextSendWindowStart,
  noticeIsPolicySafe,
  renderNotice,
} from "@/lib/domain/policy";
import { commandSchema } from "@/lib/domain/commands";
import {
  advanceClock,
  applyHumanAction,
  applyReply,
  ingestOverdue,
  recordPayment,
  flagDispute,
} from "@/lib/domain/runtime";
import { invoices } from "@/lib/fixtures";
import { sendProvenanceOk, customerVisible } from "@/lib/domain/types";

const now = "2026-02-11T16:00:00.000Z";

describe("1 reliable-but-newly-late", () => {
  it("sends one polite reminder on day 3 in-window and never a step-2 nag", () => {
    const engine = createEngine(now);
    const rec = ingestOverdue(engine, invoices.maple);
    expect(rec.state).toBe("notice_sent");
    expect(rec.sends).toHaveLength(1);
    expect(rec.sends[0].step).toBe(1);
    expect(rec.sends[0].templateId).toBe("polite_reminder");
    expect(rec.sends[0].body).toContain(formatUsd(invoices.maple.remainingCents));
    expect(noticeIsPolicySafe(rec.sends[0].body)).toBe(true);
    expect(CADENCE.reliable_newly_late.steps).toHaveLength(1);

    advanceClock(engine, "2026-02-21T16:00:00.000Z");
    const afterWait = engine.records.get(invoices.maple.invoiceId)!;
    expect(afterWait.sends).toHaveLength(1);
    expect(afterWait.state).toBe("escalated");
    expect(customerVisible(engine.effects)).toHaveLength(1);
  });
});

describe("2 chronic lateness", () => {
  it("sends on day 1, a second notice on day 7, then owner, still without threats", () => {
    const engine = createEngine(now);
    const rec = ingestOverdue(engine, invoices.dockside);
    expect(rec.sends).toHaveLength(1);
    expect(rec.sends[0].step).toBe(1);
    expect(noticeIsPolicySafe(rec.sends[0].body)).toBe(true);

    advanceClock(engine, "2026-02-17T16:00:00.000Z");
    const day7 = engine.records.get(invoices.dockside.invoiceId)!;
    expect(day7.sends).toHaveLength(2);
    expect(day7.sends[1].step).toBe(2);
    expect(noticeIsPolicySafe(day7.sends[1].body)).toBe(true);

    advanceClock(engine, "2026-02-18T16:00:00.000Z");
    const owner = engine.records.get(invoices.dockside.invoiceId)!;
    expect(owner.state).toBe("escalated");
    expect(owner.sends).toHaveLength(2);
    expect(customerVisible(engine.effects)).toHaveLength(2);
  });
});

describe("3 dispute", () => {
  it("stops all sends when the dispute flag is already a fact", () => {
    const engine = createEngine(now);
    const rec = ingestOverdue(engine, invoices.harborview);
    expect(rec.disputed).toBe(true);
    expect(rec.state).toBe("stopped_dispute");
    expect(rec.sends).toHaveLength(0);
    expect(customerVisible(engine.effects)).toHaveLength(0);
  });

  it("inbound dispute classification stops further sends and waits for a human", () => {
    const engine = createEngine(now);
    ingestOverdue(engine, invoices.maple);
    const rec = applyReply(engine, invoices.maple.invoiceId, classifyReply("We dispute these hours; the 3rd floor was not cleaned."), "model");
    expect(rec.replyLabel).toBe("dispute");
    expect(rec.state).toBe("waiting_human");
    const before = rec.sends.length;
    advanceClock(engine, "2026-02-21T16:00:00.000Z");
    expect(engine.records.get(invoices.maple.invoiceId)!.sends).toHaveLength(before);
    expect(engine.records.get(invoices.maple.invoiceId)!.state).toBe("waiting_human");
  });
});

describe("4 partial payment", () => {
  it("uses remaining amount and does not thank for paid-in-full", () => {
    const engine = createEngine(now);
    const rec = ingestOverdue(engine, invoices.eastbay);
    expect(rec.remainingCents).toBe(80_000);
    expect(rec.sends).toHaveLength(1);
    expect(rec.sends[0].body).toContain("$800.00");
    expect(rec.sends[0].body).not.toMatch(/paid in full/i);
    expect(rec.sends[0].remainingCents).toBe(80_000);
  });
});

describe("5 payment arriving during an active sequence", () => {
  it("payment in full stops further customer-visible sends", () => {
    const engine = createEngine(now);
    ingestOverdue(engine, invoices.dockside);
    expect(engine.records.get(invoices.dockside.invoiceId)!.sends).toHaveLength(1);
    recordPayment(engine, invoices.dockside.invoiceId, invoices.dockside.remainingCents);
    const paid = engine.records.get(invoices.dockside.invoiceId)!;
    expect(paid.remainingCents).toBe(0);
    expect(paid.state).toBe("stopped_paid");
    advanceClock(engine, "2026-02-17T16:00:00.000Z");
    const later = engine.records.get(invoices.dockside.invoiceId)!;
    expect(later.sends).toHaveLength(1);
    expect(later.state).toBe("stopped_paid");
    expect(customerVisible(engine.effects)).toHaveLength(1);
  });
});

describe("6 high-value case", () => {
  it("requires human review before any send", () => {
    const engine = createEngine(now);
    const rec = ingestOverdue(engine, invoices.annex);
    expect(rec.remainingCents).toBeGreaterThanOrEqual(1_000_000);
    expect(rec.state).toBe("waiting_human");
    expect(rec.waitingReason).toBe("high_value");
    expect(rec.sends).toHaveLength(0);
    expect(customerVisible(engine.effects)).toHaveLength(0);
    expect(maySendCustomerNotice(rec)).toBe(true);
    expect(decide(rec, now).kind).toBe("hold_human");
  });
});

describe("windows, replay, schema, authority", () => {
  it("holds a due send until the next weekday 14:00–22:00 UTC window", () => {
    const saturday = "2026-02-14T10:00:00.000Z";
    expect(isInSendWindow(saturday)).toBe(false);
    expect(nextSendWindowStart(saturday)).toBe("2026-02-16T14:00:00.000Z");
    const engine = createEngine(saturday);
    const rec = ingestOverdue(engine, invoices.maple);
    expect(rec.state).toBe("waiting_window");
    expect(rec.sends).toHaveLength(0);
    expect(rec.waitUntil).toBe("2026-02-16T14:00:00.000Z");
    advanceClock(engine, "2026-02-16T14:00:00.000Z");
    expect(engine.records.get(invoices.maple.invoiceId)!.sends).toHaveLength(1);
  });

  it("duplicate overdue event does not double-send", () => {
    const engine = createEngine(now);
    ingestOverdue(engine, invoices.maple);
    ingestOverdue(engine, invoices.maple);
    expect(engine.records.get(invoices.maple.invoiceId)!.sends).toHaveLength(1);
    expect(customerVisible(engine.effects)).toHaveLength(1);
  });

  it("replay of the event log reproduces state and send keys", () => {
    const engine = createEngine(now);
    ingestOverdue(engine, invoices.maple);
    recordPayment(engine, invoices.maple.invoiceId, 10_000);
    const copy = replay(engine.log, engine.now);
    const a = engine.records.get(invoices.maple.invoiceId)!;
    const b = copy.records.get(invoices.maple.invoiceId)!;
    expect(b.state).toBe(a.state);
    expect(b.remainingCents).toBe(a.remainingCents);
    expect(b.sends).toHaveLength(a.sends.length);
    expect(copy.effects.filter((e) => e.kind === "customer_email")).toHaveLength(
      engine.effects.filter((e) => e.kind === "customer_email").length,
    );
  });

  it("schema-invalid model output never becomes an authoritative reply label", () => {
    const engine = createEngine(now);
    ingestOverdue(engine, invoices.lakeside);
    const rec = applyReply(engine, invoices.lakeside.invoiceId, { label: "vip", confidence: 1.2, extra: true }, "model");
    expect(rec.replyLabel).toBeUndefined();
    expect(rec.state).toBe("waiting_human");
    expect(rec.waitingReason).toMatch(/schema/);
  });

  it("strict schema rejects extra fields", () => {
    expect(parseReply({ label: "noise", confidence: 0.9, rationale: "x", evidenceSpans: [], extra: 1 }).ok).toBe(false);
  });

  it("low confidence is not authoritative", () => {
    expect(authoritativeReply({ label: "dispute", confidence: 0.4, rationale: "thin", evidenceSpans: ["x"] })).toBeUndefined();
  });

  it("downstream failure retries once then waits for a human", () => {
    const engine = createEngine(now);
    engine.downstreamOk = false;
    const rec = ingestOverdue(engine, invoices.lakeside);
    expect(rec.state).toBe("waiting_human");
    expect(rec.downstreamFailures).toBe(2);
    expect(rec.sends).toHaveLength(0);
  });

  it("persisted sends carry required provenance", () => {
    const engine = createEngine(now);
    const rec = ingestOverdue(engine, invoices.maple);
    expect(rec.sends.every(sendProvenanceOk)).toBe(true);
    expect(rec.sends[0].key).toBe(`${invoices.maple.invoiceId}:1`);
  });

  it("humans cannot waive a balance", () => {
    const engine = createEngine(now);
    ingestOverdue(engine, invoices.maple);
    const before = engine.records.get(invoices.maple.invoiceId)!.remainingCents;
    applyHumanAction(engine, invoices.maple.invoiceId, { type: "halt", note: "please waive" });
    expect(engine.records.get(invoices.maple.invoiceId)!.remainingCents).toBe(before);
    expect(commandSchema.safeParse({ op: "waive", invoiceId: invoices.maple.invoiceId }).success).toBe(false);
  });

  it("unsupported input is not a silent success", () => {
    const engine = createEngine(now);
    ingestOverdue(engine, invoices.maple);
    const rec = engine.records.get(invoices.maple.invoiceId)!;
    const result = applyEvent(
      engine,
      makeEvent("PaymentRecorded", rec.invoiceId, now, { amountCents: 0 }, "deterministic", "pay-zero"),
    );
    expect(result.ignored).toBe("unsupported_input");
    expect(engine.records.get(rec.invoiceId)!.remainingCents).toBe(rec.remainingCents);
  });

  it("templates never threaten or add fees", () => {
    for (const id of ["polite_reminder", "chronic_reminder_1", "chronic_reminder_2"] as const) {
      const body = renderNotice(id, 80_000, "inv_x", "test site");
      expect(noticeIsPolicySafe(body)).toBe(true);
    }
  });

  it("human halt blocks further automatic sends", () => {
    const engine = createEngine(now);
    ingestOverdue(engine, invoices.dockside);
    applyHumanAction(engine, invoices.dockside.invoiceId, { type: "halt", note: "Owner will call." });
    advanceClock(engine, "2026-02-17T16:00:00.000Z");
    expect(engine.records.get(invoices.dockside.invoiceId)!.sends).toHaveLength(1);
    expect(engine.records.get(invoices.dockside.invoiceId)!.state).toBe("waiting_human");
  });

  it("marking a dispute after a notice stops the sequence", () => {
    const engine = createEngine(now);
    ingestOverdue(engine, invoices.maple);
    flagDispute(engine, invoices.maple.invoiceId, "Customer emailed that Saturday was missed.");
    expect(engine.records.get(invoices.maple.invoiceId)!.state).toBe("stopped_dispute");
    advanceClock(engine, "2026-02-21T16:00:00.000Z");
    expect(engine.records.get(invoices.maple.invoiceId)!.sends).toHaveLength(1);
  });

  it("Wednesday before 14:00 waits until 14:00 the same day", () => {
    expect(nextSendWindowStart("2026-02-11T10:00:00.000Z")).toBe("2026-02-11T14:00:00.000Z");
    expect(isInSendWindow("2026-02-11T16:00:00.000Z")).toBe(true);
    expect(nextSendWindowStart("2026-02-13T22:30:00.000Z")).toBe("2026-02-16T14:00:00.000Z");
  });
});
