import { z } from "zod";
import type { ReplyClassification, ReplyLabel } from "./types";

export const replySchema = z
  .object({
    label: z.enum(["promise_to_pay", "dispute", "noise"]),
    confidence: z.number().min(0).max(1),
    rationale: z.string().min(1).max(400),
    evidenceSpans: z.array(z.string().min(1).max(80)).max(6),
  })
  .strict();

export type ReplyInput = z.infer<typeof replySchema>;

export const CONFIDENCE_FLOOR = 0.7;

export function parseReply(raw: unknown): { ok: true; value: ReplyClassification } | { ok: false; error: string } {
  const parsed = replySchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => i.message).join("; ") };
  }
  return { ok: true, value: parsed.data };
}

/** Schema-valid output below the floor, or a keyword conflict, is not an authoritative label. */
export function authoritativeReply(c: ReplyClassification): ReplyLabel | undefined {
  if (c.confidence < CONFIDENCE_FLOOR) return undefined;
  return c.label;
}

const PROMISE = ["will pay", "send payment", "ach today", "check is in the mail", "pay on friday", "payment going out"];
const DISPUTE = ["dispute", "not cleaned", "never serviced", "missed the floor", "do not owe", "hours are wrong", "quality issue"];
const NOISE = ["thanks", "ok received", "got this"];

export interface Classifier {
  mode: "fixture" | "real-provider";
  classify(message: string): Promise<unknown>;
}

export class FixtureClassifier implements Classifier {
  mode = "fixture" as const;
  async classify(message: string): Promise<unknown> {
    return classifyReply(message);
  }
}

export function classifyReply(message: string): ReplyClassification {
  const text = message.toLowerCase();
  const hits = (words: string[]) => words.filter((w) => text.includes(w));
  const promise = hits(PROMISE);
  const dispute = hits(DISPUTE);
  const noise = hits(NOISE);

  if (promise.length && dispute.length) {
    return {
      label: "noise",
      confidence: 0.41,
      rationale: "Promise-to-pay and dispute language both present; the label is not unique.",
      evidenceSpans: [...promise, ...dispute].slice(0, 6),
    };
  }

  const scores = [
    { label: "promise_to_pay" as const, spans: promise },
    { label: "dispute" as const, spans: dispute },
    { label: "noise" as const, spans: noise },
  ].sort((a, b) => b.spans.length - a.spans.length);

  const top = scores[0];
  const second = scores[1];

  if (top.spans.length === 0) {
    return {
      label: "noise",
      confidence: 0.36,
      rationale: "No bounded reply keywords matched.",
      evidenceSpans: [],
    };
  }

  if (top.spans.length === second.spans.length && top.spans.length > 0) {
    return {
      label: "noise",
      confidence: 0.44,
      rationale: `Reply conflict: ${top.label} and ${second.label} scored equally.`,
      evidenceSpans: [...top.spans, ...second.spans].slice(0, 6),
    };
  }

  const confidence = Math.min(0.94, 0.64 + top.spans.length * 0.12);
  return {
    label: top.label,
    confidence,
    rationale: `Matched ${top.label.replaceAll("_", " ")} evidence in the inbound reply.`,
    evidenceSpans: top.spans.slice(0, 6),
  };
}

export class RealProviderClassifier implements Classifier {
  mode = "real-provider" as const;
  constructor(private readonly apiKey: string) {}
  async classify(message: string): Promise<unknown> {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              "Classify a customer reply about a janitorial invoice. Return JSON with keys label (promise_to_pay|dispute|noise), confidence (0-1), rationale, evidenceSpans. Never invent balances, fees, or legal threats.",
          },
          { role: "user", content: message },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`provider_http_${res.status}`);
    }
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const content = body.choices?.[0]?.message?.content;
    if (!content) throw new Error("provider_empty");
    return JSON.parse(content);
  }
}

export function classifierFromEnv(): Classifier {
  if (process.env.PROVIDER_MODE === "real-provider" && process.env.OPENAI_API_KEY) {
    return new RealProviderClassifier(process.env.OPENAI_API_KEY);
  }
  return new FixtureClassifier();
}
