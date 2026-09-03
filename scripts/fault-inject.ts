import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const policyPath = path.join(process.cwd(), "lib/domain/policy.ts");
const original = fs.readFileSync(policyPath, "utf8");
const from = "if (record.remainingCents <= 0)";
const to = "if (false && record.remainingCents <= 0)";

if (!original.includes(from)) {
  throw new Error("fault injection target not found: remainingCents stop guard");
}

const broken = original.replaceAll(from, to);
fs.writeFileSync(policyPath, broken);

let failing;
let restored;
try {
  failing = spawnSync(
    path.join("node_modules", ".bin", "vitest"),
    ["run", "tests/unit/engine.test.ts", "-t", "payment in full stops further"],
    { encoding: "utf8" },
  );
} finally {
  fs.writeFileSync(policyPath, original);
}

restored = spawnSync(
  path.join("node_modules", ".bin", "vitest"),
  ["run", "tests/unit/engine.test.ts", "-t", "payment in full stops further"],
  { encoding: "utf8" },
);

const report = {
  invariant: "no customer-visible send after payment in full",
  defect: "disabled remaining==0 stop in decide() and maySendCustomerNotice()",
  brokenExitCode: failing.status,
  brokenFailedAsIntended: (failing.status ?? 1) !== 0,
  restoredExitCode: restored.status,
  restoredGreen: restored.status === 0,
  brokenStderrTail: (failing.stderr + failing.stdout).slice(-1500),
};

fs.mkdirSync("proof", { recursive: true });
fs.writeFileSync("proof/fault-injection.json", JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));

if (!report.brokenFailedAsIntended || !report.restoredGreen) {
  process.exit(1);
}
