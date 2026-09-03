import fs from "node:fs";
import path from "node:path";
import { classifyReply, parseReply, authoritativeReply } from "../../lib/domain/classifier";
import { invoices, replyGoldens } from "../../lib/fixtures";
import { createEngine } from "../../lib/domain/engine";
import { decide } from "../../lib/domain/policy";
import { ingestOverdue, recordPayment } from "../../lib/domain/runtime";

export interface EvalBucket {
  name: string;
  total: number;
  correct: number;
  errors: { id: string; expected: string; observed: string }[];
}

export interface EvalResult {
  reply: EvalBucket;
  policy: EvalBucket;
  schemaInvalid: number;
}

export function runReplyEval(): EvalBucket {
  const errors: EvalBucket["errors"] = [];
  let correct = 0;
  for (const g of replyGoldens) {
    const raw = classifyReply(g.message);
    const parsed = parseReply(raw);
    if (!parsed.ok) {
      errors.push({ id: g.id, expected: g.expected, observed: `schema:${parsed.error}` });
      continue;
    }
    const observed = authoritativeReply(parsed.value);
    if (observed === g.expected) correct += 1;
    else errors.push({ id: g.id, expected: g.expected, observed: observed ?? "not_authoritative" });
  }
  return { name: "reply_classification_goldens", total: replyGoldens.length, correct, errors };
}

export function runPolicyEval(): EvalBucket {
  const errors: EvalBucket["errors"] = [];
  let correct = 0;
  const now = "2026-02-11T16:00:00.000Z";

  const cases: { id: string; expected: string; run: () => string }[] = [
    {
      id: "p-reliable",
      expected: "notice_sent:1",
      run: () => {
        const e = createEngine(now);
        const r = ingestOverdue(e, invoices.maple);
        return `${r.state}:${r.sends.length}`;
      },
    },
    {
      id: "p-chronic",
      expected: "notice_sent:1",
      run: () => {
        const e = createEngine(now);
        const r = ingestOverdue(e, invoices.dockside);
        return `${r.state}:${r.sends.length}`;
      },
    },
    {
      id: "p-dispute",
      expected: "stopped_dispute:0",
      run: () => {
        const e = createEngine(now);
        const r = ingestOverdue(e, invoices.harborview);
        return `${r.state}:${r.sends.length}`;
      },
    },
    {
      id: "p-partial",
      expected: "notice_sent:80000",
      run: () => {
        const e = createEngine(now);
        const r = ingestOverdue(e, invoices.eastbay);
        return `${r.state}:${r.sends[0]?.remainingCents}`;
      },
    },
    {
      id: "p-high-value",
      expected: "waiting_human:0",
      run: () => {
        const e = createEngine(now);
        const r = ingestOverdue(e, invoices.annex);
        return `${r.state}:${r.sends.length}`;
      },
    },
    {
      id: "p-pay-stops",
      expected: "stopped_paid:1",
      run: () => {
        const e = createEngine(now);
        ingestOverdue(e, invoices.dockside);
        const r = recordPayment(e, invoices.dockside.invoiceId, invoices.dockside.remainingCents);
        return `${r.state}:${r.sends.length}`;
      },
    },
    {
      id: "p-off-hours",
      expected: "waiting_window:0",
      run: () => {
        const e = createEngine("2026-02-14T10:00:00.000Z");
        const r = ingestOverdue(e, invoices.maple);
        return `${r.state}:${r.sends.length}`;
      },
    },
    {
      id: "p-high-value-decision",
      expected: "hold_human",
      run: () => {
        const e = createEngine(now);
        const r = ingestOverdue(e, invoices.annex);
        return decide(r, now).kind;
      },
    },
    {
      id: "p-paid-decision",
      expected: "stop",
      run: () => {
        const e = createEngine(now);
        ingestOverdue(e, invoices.lakeside);
        const r = recordPayment(e, invoices.lakeside.invoiceId, invoices.lakeside.remainingCents);
        return decide(r, now).kind;
      },
    },
    {
      id: "p-reliable-no-step2",
      expected: "wait_until:false",
      run: () => {
        const e = createEngine(now);
        const r = ingestOverdue(e, invoices.maple);
        const d = decide(r, now);
        return `${d.kind}:${d.pendingCustomerSend}`;
      },
    },
    {
      id: "p-chronic-pending-step2",
      expected: "wait_until:true",
      run: () => {
        const e = createEngine(now);
        const r = ingestOverdue(e, invoices.dockside);
        const d = decide(r, now);
        return `${d.kind}:${d.pendingCustomerSend}`;
      },
    },
    {
      id: "p-dispute-decision",
      expected: "stop",
      run: () => {
        const e = createEngine(now);
        const r = ingestOverdue(e, invoices.harborview);
        return decide(r, now).kind;
      },
    },
  ];

  for (const g of cases) {
    const observed = g.run();
    if (observed === g.expected) correct += 1;
    else errors.push({ id: g.id, expected: g.expected, observed });
  }
  return { name: "policy_decision_goldens", total: cases.length, correct, errors };
}

export function runAllEvals(): EvalResult {
  const reply = runReplyEval();
  const policy = runPolicyEval();
  return { reply, policy, schemaInvalid: reply.errors.filter((e) => e.observed.startsWith("schema:")).length };
}

export function main() {
  const result = runAllEvals();
  const outDir = path.join(process.cwd(), "proof");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "eval.json"), JSON.stringify(result, null, 2));
  const lines = [
    `# Cashflow Operator eval`,
    ``,
    `## Reply classification`,
    ``,
    `${result.reply.correct}/${result.reply.total} labeled reply fixtures matched after schema + confidence floor.`,
    `schemaInvalid=${result.schemaInvalid}`,
    result.reply.errors.length
      ? `Failures:\n${result.reply.errors.map((e) => `- ${e.id}: expected ${e.expected}, observed ${e.observed}`).join("\n")}`
      : "No labeled mismatches.",
    ``,
    `## Policy decisions`,
    ``,
    `${result.policy.correct}/${result.policy.total} labeled policy fixtures matched.`,
    result.policy.errors.length
      ? `Failures:\n${result.policy.errors.map((e) => `- ${e.id}: expected ${e.expected}, observed ${e.observed}`).join("\n")}`
      : "No labeled mismatches.",
    ``,
  ];
  fs.writeFileSync(path.join(outDir, "eval.md"), lines.join("\n"));
  console.log(`reply ${result.reply.correct}/${result.reply.total}; policy ${result.policy.correct}/${result.policy.total}`);
  if (result.reply.correct !== result.reply.total || result.policy.correct !== result.policy.total) process.exit(1);
}

const isMain = process.argv[1]?.includes("eval/run");
if (isMain) main();
