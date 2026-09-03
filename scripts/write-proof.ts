import fs from "node:fs";
import { execSync } from "node:child_process";
import { runAllEvals } from "../tests/eval/run";

function gitSha(): string | null {
  try {
    return execSync("git rev-parse HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return null;
  }
}

function readJson(p: string) {
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

const evalResult = runAllEvals();
const fault = readJson("proof/fault-injection.json");
const screenshots = fs.existsSync("proof/screenshots")
  ? fs.readdirSync("proof/screenshots").filter((f) => f.endsWith(".png"))
  : [];

const report = {
  repo: "cashflow-operator",
  generatedAt: new Date().toISOString(),
  commit: gitSha(),
  maturity: ["fixture-backed", "internally tested", "browser-verified"],
  providerMode: process.env.PROVIDER_MODE === "real-provider" && process.env.OPENAI_API_KEY ? "real-provider" : "fixture/local",
  realProviderEval: "NOT RUN",
  checks: [
    "tsc --noEmit",
    "vitest unit+property",
    "reply + policy eval",
    "next build",
    "playwright desktop+mobile",
    "fault-injection",
    "secret scan",
  ],
  replyClassification: {
    correct: evalResult.reply.correct,
    total: evalResult.reply.total,
    errors: evalResult.reply.errors,
  },
  policyDecisions: {
    correct: evalResult.policy.correct,
    total: evalResult.policy.total,
    errors: evalResult.policy.errors,
  },
  faultInjection: fault,
  screenshots,
  limitations: [
    "Default reply classifier is a bounded fixture, not a paid model.",
    "Customer email delivery is simulated.",
    "No live accounting system or mailbox is connected.",
    "The system does not create invoices, post payments to a ledger, or waive balances.",
  ],
};

fs.mkdirSync("proof", { recursive: true });
fs.writeFileSync("proof/report.json", JSON.stringify(report, null, 2));

const md = `# Cashflow Operator proof

- Generated: ${report.generatedAt}
- Commit: ${report.commit ?? "uncommitted"}
- Maturity: ${report.maturity.join(" + ")}
- Provider mode: ${report.providerMode}
- Real-provider eval: ${report.realProviderEval}

## Reply classification

${evalResult.reply.correct}/${evalResult.reply.total} labeled fixtures matched.

${evalResult.reply.errors.length ? evalResult.reply.errors.map((e) => `- ${e.id}: expected ${e.expected}, observed ${e.observed}`).join("\n") : "No labeled mismatches."}

## Policy decisions

${evalResult.policy.correct}/${evalResult.policy.total} labeled fixtures matched.

${evalResult.policy.errors.length ? evalResult.policy.errors.map((e) => `- ${e.id}: expected ${e.expected}, observed ${e.observed}`).join("\n") : "No labeled mismatches."}

## Fault injection

Invariant: ${fault?.invariant}
Broken run failed as intended: ${fault?.brokenFailedAsIntended}
Restored run green: ${fault?.restoredGreen}

## Screenshots

${screenshots.map((s) => `- proof/screenshots/${s}`).join("\n") || "none yet"}

## Limitations

${report.limitations.map((l) => `- ${l}`).join("\n")}
`;

fs.writeFileSync("proof/report.md", md);
console.log("wrote proof/report.json and proof/report.md");
