import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { classifyReply } from "@/lib/domain/classifier";
import { applyEvent, createEngine, makeEvent, replay } from "@/lib/domain/engine";
import { addUtcDays } from "@/lib/domain/policy";
import { isLegalTransition as legal } from "@/lib/domain/types";
import { invoices } from "@/lib/fixtures";
import {
  advanceClock,
  applyHumanAction,
  applyReply,
  ingestOverdue,
  recordPayment,
  flagDispute,
} from "@/lib/domain/runtime";
import type { DomainEvent } from "@/lib/domain/types";

const now = "2026-02-11T16:00:00.000Z";

describe("sequence properties", () => {
  it("duplicate event ids never emit extra customer emails", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5 }), (times) => {
        const engine = createEngine(now);
        for (let i = 0; i < times; i++) {
          ingestOverdue(engine, invoices.dockside);
        }
        const rec = engine.records.get(invoices.dockside.invoiceId)!;
        expect(rec.sends.length).toBeLessThanOrEqual(1);
        expect(engine.effects.filter((e) => e.kind === "customer_email")).toHaveLength(1);
      }),
      { numRuns: 20 },
    );
  });

  it("replay matches live reduction for generated command traces", () => {
    const cmdArb = fc.array(
      fc.oneof(
        fc.constant("ingest" as const),
        fc.constant("dup" as const),
        fc.constant("tick" as const),
        fc.constant("pay" as const),
        fc.constant("dispute" as const),
        fc.constant("fail" as const),
        fc.constant("halt" as const),
      ),
      { minLength: 1, maxLength: 8 },
    );
    fc.assert(
      fc.property(cmdArb, (cmds) => {
        const engine = createEngine(now);
        const invoice = { ...invoices.dockside, invoiceId: "inv_trace_chronic" };
        let days = 0;
        for (const cmd of cmds) {
          if (cmd === "ingest" || cmd === "dup") ingestOverdue(engine, invoice);
          if (cmd === "tick") {
            days += 1;
            advanceClock(engine, addUtcDays(now, days));
          }
          if (cmd === "pay" && engine.records.has(invoice.invoiceId)) {
            const rec = engine.records.get(invoice.invoiceId)!;
            if (rec.remainingCents > 0) recordPayment(engine, invoice.invoiceId, rec.remainingCents);
          }
          if (cmd === "dispute" && engine.records.has(invoice.invoiceId)) {
            flagDispute(engine, invoice.invoiceId, "trace dispute");
          }
          if (cmd === "fail") engine.downstreamOk = false;
          if (cmd === "halt" && engine.records.has(invoice.invoiceId)) {
            const rec = engine.records.get(invoice.invoiceId)!;
            if (rec.state !== "stopped_paid" && rec.state !== "stopped_dispute" && rec.state !== "closed") {
              applyHumanAction(engine, invoice.invoiceId, { type: "halt", note: "trace halt" });
            }
          }
        }
        const copy = replay(engine.log, engine.now);
        const a = engine.records.get(invoice.invoiceId);
        const b = copy.records.get(invoice.invoiceId);
        if (!a) return;
        expect(b?.state).toBe(a.state);
        expect(b?.remainingCents).toBe(a.remainingCents);
        expect(b?.sends.length).toBe(a.sends.length);
        expect(copy.effects.filter((e) => e.kind === "customer_email").length).toBe(
          engine.effects.filter((e) => e.kind === "customer_email").length,
        );
      }),
      { numRuns: 25 },
    );
  });

  it("no customer email after a full payment in the log", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("ingest" as const, "tick" as const, "pay" as const), { minLength: 2, maxLength: 8 }),
        (cmds) => {
          const engine = createEngine(now);
          const invoice = { ...invoices.dockside, invoiceId: "inv_pay_trace" };
          let days = 0;
          for (const cmd of cmds) {
            if (cmd === "ingest") ingestOverdue(engine, invoice);
            if (cmd === "tick") {
              days += 6;
              advanceClock(engine, addUtcDays(now, days));
            }
            if (cmd === "pay" && engine.records.has(invoice.invoiceId)) {
              const rec = engine.records.get(invoice.invoiceId)!;
              if (rec.remainingCents > 0) recordPayment(engine, invoice.invoiceId, rec.remainingCents);
            }
          }
          const payIdx = engine.log.findIndex((e) => e.type === "PaymentRecorded");
          if (payIdx < 0) return;
          const laterSends = engine.log.slice(payIdx + 1).filter((e) => e.type === "NoticeSent");
          expect(laterSends).toHaveLength(0);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("no customer email after a dispute in the log", () => {
    const engine = createEngine(now);
    ingestOverdue(engine, invoices.maple);
    flagDispute(engine, invoices.maple.invoiceId, "disputed");
    advanceClock(engine, addUtcDays(now, 10));
    const idx = engine.log.findIndex((e) => e.type === "DisputeFlagged" || (e.type === "SequenceStopped" && e.payload.reason === "dispute"));
    expect(idx).toBeGreaterThanOrEqual(0);
    const later = engine.log.slice(idx + 1).filter((e) => e.type === "NoticeSent");
    expect(later).toHaveLength(0);
  });

  it("every recorded timeline step is a legal transition", () => {
    const engine = createEngine(now);
    for (const invoice of Object.values(invoices)) {
      ingestOverdue(engine, invoice);
    }
    for (const rec of engine.records.values()) {
      let from = rec.timeline[0]?.stateAfter;
      for (const step of rec.timeline.slice(1)) {
        expect(legal(from, step.stateAfter)).toBe(true);
        from = step.stateAfter;
      }
    }
  });

  it("model cannot halt, dispute, or escalate", () => {
    const engine = createEngine(now);
    ingestOverdue(engine, invoices.lakeside);
    applyEvent(
      engine,
      makeEvent(
        "HumanDecisionRecorded",
        invoices.lakeside.invoiceId,
        now,
        { action: { type: "halt", note: "nope" } },
        "model",
        "bad-halt",
      ),
    );
    expect(engine.records.get(invoices.lakeside.invoiceId)!.humanHalted).toBe(false);
  });

  it("schema-invalid reply never becomes replyLabel", () => {
    const engine = createEngine(now);
    ingestOverdue(engine, invoices.maple);
    applyReply(engine, invoices.maple.invoiceId, { not: "a schema" }, "model");
    expect(engine.records.get(invoices.maple.invoiceId)!.replyLabel).toBeUndefined();
  });
});

describe("event id uniqueness", () => {
  it("applying the same DomainEvent twice is a no-op", () => {
    const engine = createEngine(now);
    const ev: DomainEvent = makeEvent(
      "InvoiceOverdueObserved",
      invoices.maple.invoiceId,
      now,
      { invoice: invoices.maple },
      "deterministic",
      "fixed-id",
    );
    applyEvent(engine, ev);
    applyEvent(engine, ev);
    expect([...engine.seenEventIds]).toEqual(["fixed-id"]);
    expect(engine.records.size).toBe(1);
  });
});

describe("classifier used in traces", () => {
  it("promise replies do not add a second nag on the same remaining cadence", () => {
    const engine = createEngine(now);
    ingestOverdue(engine, invoices.maple);
    applyReply(engine, invoices.maple.invoiceId, classifyReply("We will pay on Friday by ACH today."), "model");
    advanceClock(engine, addUtcDays(now, 3));
    expect(engine.records.get(invoices.maple.invoiceId)!.sends).toHaveLength(1);
  });
});
