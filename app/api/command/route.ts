import { NextResponse } from "next/server";
import { commandSchema } from "@/lib/domain/commands";
import { classifierFromEnv } from "@/lib/domain/classifier";
import { addUtcDays } from "@/lib/domain/policy";
import {
  advanceClock,
  applyHumanAction,
  applyReply,
  applyReplyWithClassifier,
  ingestOverdue,
  recordPayment,
  flagDispute,
  snapshot,
} from "@/lib/domain/runtime";
import { persistEngine, readSnapshot, saveStore, defaultNow } from "@/lib/domain/store";
import { invoices, seedOrder } from "@/lib/fixtures";
import type { HumanAction } from "@/lib/domain/types";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "unsupported_input", detail: "body must be JSON" }, { status: 400 });
  }

  const parsed = commandSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "unsupported_input", detail: parsed.error.issues.map((i) => i.message).join("; ") }, { status: 400 });
  }
  const command = parsed.data;

  if (command.op === "reset") {
    saveStore({ now: defaultNow(), events: [], providerMode: "fixture", downstreamOk: true });
    const { snapshot } = readSnapshot();
    return NextResponse.json(snapshot);
  }

  const current = readSnapshot();
  const { engine, store } = current;
  const classifier = classifierFromEnv();

  if (command.op === "seed") {
    for (const key of seedOrder) {
      const invoice = invoices[key];
      if (engine.records.has(invoice.invoiceId)) continue;
      ingestOverdue(engine, invoice);
    }
    persistEngine(engine, store);
    return NextResponse.json(snapshot(engine, store.providerMode));
  }

  if (command.op === "pay") {
    const record = engine.records.get(command.invoiceId);
    if (!record) return NextResponse.json({ error: "unknown_invoice" }, { status: 404 });
    const amount = command.amountCents ?? record.remainingCents;
    if (amount <= 0) {
      return NextResponse.json({ error: "nothing_remaining" }, { status: 400 });
    }
    recordPayment(engine, command.invoiceId, amount);
    persistEngine(engine, store);
    return NextResponse.json(snapshot(engine, store.providerMode));
  }

  if (command.op === "dispute") {
    if (!engine.records.has(command.invoiceId)) return NextResponse.json({ error: "unknown_invoice" }, { status: 404 });
    flagDispute(engine, command.invoiceId, "Operator marked a dispute from the console.");
    persistEngine(engine, store);
    return NextResponse.json(snapshot(engine, store.providerMode));
  }

  if (command.op === "duplicate") {
    const invoice = Object.values(invoices).find((i) => i.invoiceId === command.invoiceId);
    if (!invoice) return NextResponse.json({ error: "unknown_invoice" }, { status: 404 });
    ingestOverdue(engine, invoice);
    persistEngine(engine, store);
    return NextResponse.json(snapshot(engine, store.providerMode));
  }

  if (command.op === "advanceDays") {
    const next = addUtcDays(engine.now, command.days);
    advanceClock(engine, next);
    persistEngine(engine, store);
    return NextResponse.json(snapshot(engine, store.providerMode));
  }

  if (command.op === "toggleDownstream") {
    engine.downstreamOk = !engine.downstreamOk;
    persistEngine(engine, store);
    return NextResponse.json({ ...snapshot(engine, store.providerMode), downstreamOk: engine.downstreamOk });
  }

  if (command.op === "human") {
    if (!engine.records.has(command.invoiceId)) return NextResponse.json({ error: "unknown_invoice" }, { status: 404 });
    applyHumanAction(engine, command.invoiceId, command.action as HumanAction);
    persistEngine(engine, store);
    return NextResponse.json(snapshot(engine, store.providerMode));
  }

  if (command.op === "inboundReply") {
    if (!engine.records.has(command.invoiceId)) return NextResponse.json({ error: "unknown_invoice" }, { status: 404 });
    await applyReplyWithClassifier(engine, command.invoiceId, command.text, classifier);
    persistEngine(engine, store);
    return NextResponse.json(snapshot(engine, store.providerMode));
  }

  if (command.op === "invalidReply") {
    if (!engine.records.has(command.invoiceId)) return NextResponse.json({ error: "unknown_invoice" }, { status: 404 });
    applyReply(engine, command.invoiceId, { label: "vip", confidence: 1.4, extraField: true }, "model");
    persistEngine(engine, store);
    return NextResponse.json(snapshot(engine, store.providerMode));
  }

  return NextResponse.json({ error: "unsupported_input" }, { status: 400 });
}
