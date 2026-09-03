"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { EngineSnapshot, SequenceRecord } from "@/lib/domain/types";

async function post(op: Record<string, unknown>) {
  const res = await fetch("/api/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(op),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text);
  }
  return (await res.json()) as EngineSnapshot;
}

function badgeClass(source: string) {
  if (source === "human") return "badge human";
  if (source === "model") return "badge model";
  return "badge deterministic";
}

function formatWhen(iso: string) {
  const d = new Date(iso);
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
    timeZoneName: "short",
  }).format(d);
}

function money(cents: number) {
  return (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
}

function pendingLabel(inv: SequenceRecord) {
  const d = inv.lastDecision;
  if (!d || !d.pendingCustomerSend) return "No pending customer send";
  if (d.kind === "send") return `Pending send: step ${d.step} (due now)`;
  if (d.kind === "wait_until" && d.waitUntil) {
    return `Pending send: step ${d.step} after ${formatWhen(d.waitUntil)}`;
  }
  return "No pending customer send";
}

export default function Page() {
  const [snap, setSnap] = useState<EngineSnapshot | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const res = await fetch("/api/state");
    setSnap(await res.json());
  }, []);

  useEffect(() => {
    refresh().catch((e) => setError(String(e)));
  }, [refresh]);

  const invoice = useMemo(() => {
    if (!snap?.invoices.length) return null;
    return snap.invoices.find((l) => l.invoiceId === selected) ?? snap.invoices[0];
  }, [snap, selected]);

  async function run(op: Record<string, unknown>) {
    setError(null);
    try {
      const next = await post(op);
      setSnap(next);
      if (next.invoices[0]) setSelected((cur) => cur ?? next.invoices[0].invoiceId);
    } catch (e) {
      setError(String(e));
    }
  }

  return (
    <main className="page">
      <header className="top">
        <div>
          <div className="kicker">Harbor &amp; Pine Commercial Cleaning · fixture-backed</div>
          <h1>Cashflow Operator</h1>
          <p className="lede">
            Overdue janitorial invoices get one policy-safe follow-up, then wait. Payment or a dispute
            stops the sequence. High-value balances wait for a person. The system does not invent
            terms, fees, or threats.
          </p>
        </div>
        <div className="actions">
          <button onClick={() => run({ op: "seed" })}>Load seed cases</button>
          <button className="secondary" onClick={() => run({ op: "reset" })}>
            Reset
          </button>
        </div>
      </header>

      {error ? <p className="badge bad">{error}</p> : null}

      <div className="row">
        <aside className="stack">
          <div className="card">
            <div className="kicker">Now {snap ? formatWhen(snap.now) : "—"}</div>
            <p className="source">
              Provider: {snap?.providerMode ?? "fixture"} · email {snap?.downstreamOk === false ? "failing" : "ok"} ·{" "}
              {snap?.invoices.length ?? 0} invoices
            </p>
          </div>
          {(snap?.invoices ?? []).map((item) => (
            <button
              key={item.invoiceId}
              className={invoice?.invoiceId === item.invoiceId ? "lead-btn active" : "lead-btn"}
              onClick={() => setSelected(item.invoiceId)}
            >
              <strong>{item.invoice.customerName}</strong>
              <div className="meta">
                {item.state} · {money(item.remainingCents)} remaining
              </div>
            </button>
          ))}
          {!snap?.invoices.length ? <div className="empty">No invoices yet. Load seed cases.</div> : null}
        </aside>

        <section>
          {!invoice ? (
            <div className="card empty">Select an invoice to inspect decisions.</div>
          ) : (
            <>
              <div className="card">
                <div className="kicker">{invoice.invoice.pattern.replaceAll("_", " ")} · {invoice.invoiceId}</div>
                <h2>{invoice.invoice.customerName}</h2>
                <p>{invoice.invoice.site}</p>
                <p className="money">{money(invoice.remainingCents)} remaining</p>
                <p className="source">
                  Original {money(invoice.invoice.originalAmountCents)} · due {formatWhen(invoice.invoice.dueDate)} ·{" "}
                  {invoice.invoice.priorLateCount} prior late / {invoice.invoice.priorOnTimeCount} on-time
                </p>
                <span className={invoice.remainingCents === 0 ? "badge ok" : "badge warn"}>{invoice.state}</span>{" "}
                <span className={badgeClass(invoice.lastSource)}>{invoice.lastSource}</span>
                {invoice.stopReason ? <span className="badge bad"> stop: {invoice.stopReason}</span> : null}
              </div>

              <div className="inspector">
                <div>
                  <h3>What happened</h3>
                  <p>{invoice.timeline.at(-1)?.what ?? "Nothing applied yet."}</p>
                </div>
                <div>
                  <h3>Why</h3>
                  <p>{invoice.lastWhy}</p>
                </div>
                <div>
                  <h3>Now</h3>
                  <p>
                    {invoice.state}
                    {invoice.waitUntil ? ` · next ${formatWhen(invoice.waitUntil)}` : ""}
                  </p>
                </div>
                <div>
                  <h3>Needs a human</h3>
                  <p>{invoice.waitingAuthority ? invoice.waitingReason : "Nothing waiting."}</p>
                </div>
                <div>
                  <h3>Next</h3>
                  <p>{invoice.nextAction}</p>
                </div>
              </div>

              <div className="card">
                <h3>Permitted action</h3>
                <p>{pendingLabel(invoice)}</p>
                <p className="source">
                  Decision: {invoice.lastDecision?.kind ?? "—"} · {invoice.lastDecision?.reason}
                </p>
                <span className={badgeClass(invoice.lastDecision?.source ?? "deterministic")}>
                  {invoice.lastDecision?.source ?? "deterministic"}
                </span>
              </div>

              <div className="card">
                <h3>Sequence timeline</h3>
                <ol className="timeline">
                  {invoice.timeline.map((entry) => (
                    <li key={entry.eventId}>
                      <span className={badgeClass(entry.source)}>{entry.source}</span> {entry.what}
                      <div className="source">{formatWhen(entry.at)} · {entry.why}</div>
                    </li>
                  ))}
                </ol>
              </div>

              <div className="actions">
                <button onClick={() => run({ op: "advanceDays", days: 1 })}>Advance 1 day</button>
                <button className="secondary" onClick={() => run({ op: "advanceDays", days: 7 })}>
                  Advance 7 days
                </button>
                <button
                  className="secondary"
                  onClick={() => run({ op: "pay", invoiceId: invoice.invoiceId })}
                  disabled={invoice.remainingCents <= 0}
                >
                  Record payment
                </button>
                <button className="secondary" onClick={() => run({ op: "dispute", invoiceId: invoice.invoiceId })}>
                  Mark dispute
                </button>
                <button className="secondary" onClick={() => run({ op: "duplicate", invoiceId: invoice.invoiceId })}>
                  Duplicate invoice event
                </button>
                <button className="secondary" onClick={() => run({ op: "toggleDownstream" })}>
                  Fail provider
                </button>
                <button
                  onClick={() =>
                    run({
                      op: "human",
                      invoiceId: invoice.invoiceId,
                      action: { type: "halt", note: "Owner halted automatic follow-up." },
                    })
                  }
                >
                  Human: halt
                </button>
              </div>
            </>
          )}
        </section>
      </div>
    </main>
  );
}
