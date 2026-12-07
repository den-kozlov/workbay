// A ticket's verification plan (D10): its acceptance-criteria checklist and its
// `## Verification` section; the agent runs it and reports in a
// `<verification-report>` block.

export interface Criterion {
  text: string;
  checked: boolean;
}

export interface VerificationPlan {
  criteria: Criterion[];
  /** The text of the `## Verification` section, when the ticket has one. */
  section?: string;
}

export interface ReportItem {
  item: string;
  result: "pass" | "fail" | "skip";
  evidence: string;
}

export const noPlanFlag = "no verification plan";

/** The headings whose checklist is the ticket's acceptance criteria. */
const criteriaHeading = /^acceptance criteria|^done when/i;

/** The `## ` sections of a markdown body, by heading. */
function sections(body: string): { heading: string; text: string }[] {
  const found: { heading: string; text: string }[] = [];
  for (const line of body.split("\n")) {
    const heading = /^##\s+(.*?)\s*$/.exec(line)?.[1];
    if (heading !== undefined) found.push({ heading, text: "" });
    else if (found.length > 0) found[found.length - 1]!.text += `${line}\n`;
  }
  return found;
}

export function verificationPlanOf(body: string): VerificationPlan {
  const all = sections(body);
  const criteria = all
    .filter(({ heading }) => criteriaHeading.test(heading))
    .flatMap(({ text }) =>
      text.split("\n").flatMap((line) => {
        const match = /^\s*[-*]\s+\[([ xX])\]\s+(.*\S)/.exec(line);
        return match === null ? [] : [{ text: match[2]!, checked: match[1] !== " " }];
      }),
    );
  const section = all.find(({ heading }) => /^verification$/i.test(heading))?.text.trim();
  return section === undefined || section === "" ? { criteria } : { criteria, section };
}

export function hasPlan(plan: VerificationPlan): boolean {
  return plan.criteria.length > 0 || plan.section !== undefined;
}

/** The plan as the implementer's prompt gets it in `{{VERIFICATION}}`. */
export function planText(plan: VerificationPlan): string {
  if (!hasPlan(plan)) return noPlanFlag;
  const lines = plan.criteria.map(({ text }) => `- ${text}`);
  if (plan.section !== undefined) lines.push("", plan.section);
  return lines.join("\n").trim();
}

const results = new Set(["pass", "fail", "skip"]);

/** The items of `<verification-report>[{"item","result","evidence"}]</verification-report>`; undefined without a readable one. */
export function verificationReportOf(output: string): ReportItem[] | undefined {
  const text = /<verification-report>([\s\S]*?)<\/verification-report>/.exec(output)?.[1];
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  return parsed.flatMap((entry: unknown) => {
    const { item, result, evidence } = (entry ?? {}) as Record<string, unknown>;
    if (typeof item !== "string" || typeof result !== "string" || !results.has(result)) return [];
    return [{ item, result: result as ReportItem["result"], evidence: typeof evidence === "string" ? evidence : "" }];
  });
}
