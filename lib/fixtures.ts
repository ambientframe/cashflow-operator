import type { InvoiceFacts } from "@/lib/domain/types";
import type { ReplyLabel } from "@/lib/domain/types";

export const CANONICAL_NOW = "2026-02-11T16:00:00.000Z";

export const invoices: Record<string, InvoiceFacts> = {
  maple: {
    invoiceId: "inv_maple_1042",
    customerId: "cust_maple_dental",
    customerName: "Maple Dental Group",
    site: "Pinecrest Offices lobby and restrooms",
    originalAmountCents: 124_000,
    remainingCents: 124_000,
    dueDate: "2026-02-08T00:00:00.000Z",
    issuedAt: "2026-01-25T15:00:00.000Z",
    pattern: "reliable_newly_late",
    disputed: false,
    priorOnTimeCount: 11,
    priorLateCount: 0,
  },
  dockside: {
    invoiceId: "inv_dockside_2210",
    customerId: "cust_dockside",
    customerName: "Dockside Warehouse LLC",
    site: "Dockside Warehouse nightly floor care",
    originalAmountCents: 86_000,
    remainingCents: 86_000,
    dueDate: "2026-02-10T00:00:00.000Z",
    issuedAt: "2026-01-27T15:00:00.000Z",
    pattern: "chronic",
    disputed: false,
    priorOnTimeCount: 2,
    priorLateCount: 6,
  },
  harborview: {
    invoiceId: "inv_harborview_3301",
    customerId: "cust_harborview",
    customerName: "Riverside Pediatrics",
    site: "3rd floor clinical suites",
    originalAmountCents: 198_000,
    remainingCents: 198_000,
    dueDate: "2026-02-04T00:00:00.000Z",
    issuedAt: "2026-01-21T15:00:00.000Z",
    pattern: "reliable_newly_late",
    disputed: true,
    priorOnTimeCount: 8,
    priorLateCount: 1,
  },
  eastbay: {
    invoiceId: "inv_eastbay_4418",
    customerId: "cust_eastbay",
    customerName: "Eastbay Offices",
    site: "Eastbay Offices common area nightly",
    originalAmountCents: 200_000,
    remainingCents: 80_000,
    dueDate: "2026-02-08T00:00:00.000Z",
    issuedAt: "2026-01-25T15:00:00.000Z",
    pattern: "chronic",
    disputed: false,
    priorOnTimeCount: 3,
    priorLateCount: 5,
  },
  lakeside: {
    invoiceId: "inv_lakeside_5502",
    customerId: "cust_lakeside",
    customerName: "Oak Street Orthodontics",
    site: "Oak Street clinic restrooms and waiting room",
    originalAmountCents: 64_000,
    remainingCents: 64_000,
    dueDate: "2026-02-08T00:00:00.000Z",
    issuedAt: "2026-01-25T15:00:00.000Z",
    pattern: "reliable_newly_late",
    disputed: false,
    priorOnTimeCount: 9,
    priorLateCount: 0,
  },
  annex: {
    invoiceId: "inv_city_annex_9901",
    customerId: "cust_city_annex",
    customerName: "City Annex Facilities",
    site: "City Annex overnight porter contract",
    originalAmountCents: 1_450_000,
    remainingCents: 1_450_000,
    dueDate: "2026-02-01T00:00:00.000Z",
    issuedAt: "2026-01-15T15:00:00.000Z",
    pattern: "chronic",
    disputed: false,
    priorOnTimeCount: 4,
    priorLateCount: 2,
  },
};

export const seedOrder = ["maple", "dockside", "harborview", "eastbay", "lakeside", "annex"] as const;

export const replyGoldens: { id: string; message: string; expected: ReplyLabel }[] = [
  { id: "r1", message: "We will pay on Friday by ACH today.", expected: "promise_to_pay" },
  { id: "r2", message: "Check is in the mail, payment going out.", expected: "promise_to_pay" },
  { id: "r3", message: "Send payment tomorrow, will pay in full next week.", expected: "promise_to_pay" },
  { id: "r4", message: "We dispute these hours; the 3rd floor was not cleaned.", expected: "dispute" },
  { id: "r5", message: "Do not owe this — never serviced the annex that night.", expected: "dispute" },
  { id: "r6", message: "Hours are wrong and there is a quality issue on the floor.", expected: "dispute" },
  { id: "r7", message: "Thanks, ok received this.", expected: "noise" },
  { id: "r8", message: "Got this, thanks.", expected: "noise" },
  { id: "r9", message: "Missed the floor on Saturday, we dispute the invoice.", expected: "dispute" },
  { id: "r10", message: "ACH today, will pay this afternoon.", expected: "promise_to_pay" },
  { id: "r11", message: "The restrooms were never serviced; we do not owe this line.", expected: "dispute" },
  { id: "r12", message: "ok received, thanks for sending.", expected: "noise" },
];

export type PolicyGolden = {
  id: string;
  fixture: keyof typeof invoices;
  now?: string;
  expectedState: string;
  expectedSends: number;
  expectedPendingSend: boolean;
  expectedStop?: string;
};
