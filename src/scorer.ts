/**
 * Scorer — queries the Commit backend for package commitment profiles.
 *
 * API: POST /api/audit
 * Body: { packages: string[], ecosystem?: "npm" | "pypi" | "auto" }
 * Response: { count: number, results: AuditResultEntry[] }
 */

export type PackageScore = {
  name: string;
  ecosystem: string;
  commitmentScore: number | null;
  maintainers: number | null;
  weeklyDownloads: number | null;
  ageYears: number | null;
  trend: string | null;
  daysSinceLastPublish: number | null;
  riskLevel: "CRITICAL" | "HIGH" | "WARN" | null;
  summary: string | null;
  error?: string;
};

export type AuditResult = {
  packages: PackageScore[];
};

type ApiResult = {
  name: string;
  ecosystem: string;
  score: number | null;
  maintainers: number | null;
  weeklyDownloads: number | null;
  ageYears: number | null;
  trend: string | null;
  daysSinceLastPublish: number | null;
  riskFlags: string[];
  scoreBreakdown: {
    longevity: number;
    downloadMomentum: number;
    releaseConsistency: number;
    maintainerDepth: number;
    githubBacking: number;
  } | null;
  error?: string;
};

function summarize(r: ApiResult): string {
  const parts: string[] = [];

  if (r.score != null) parts.push(`score ${r.score}/100`);
  if (r.maintainers != null) {
    parts.push(r.maintainers === 1 ? "sole maintainer" : `${r.maintainers} maintainers`);
  }
  if (r.weeklyDownloads != null) {
    parts.push(`${formatDownloads(r.weeklyDownloads)}/wk`);
  }
  if (r.ageYears != null) {
    parts.push(`${r.ageYears}y old`);
  }
  if (r.daysSinceLastPublish != null && r.daysSinceLastPublish > 365) {
    parts.push(`no release in ${Math.round(r.daysSinceLastPublish / 30)}mo`);
  }

  return parts.join(", ");
}

function formatDownloads(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(0)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
  return String(n);
}

function topRisk(flags: string[]): "CRITICAL" | "HIGH" | "WARN" | null {
  if (flags.includes("CRITICAL")) return "CRITICAL";
  if (flags.includes("HIGH")) return "HIGH";
  if (flags.includes("WARN")) return "WARN";
  return null;
}

export async function scorePackages(
  apiUrl: string,
  packages: string[],
  ecosystem: "npm" | "pypi" | "auto" = "auto",
): Promise<AuditResult> {
  const url = `${apiUrl.replace(/\/$/, "")}/api/audit`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ packages, ecosystem }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Commit API returned ${res.status}: ${text.slice(0, 200)}`);
  }

  const data = (await res.json()) as { count: number; results: ApiResult[] };

  const scores: PackageScore[] = (data.results ?? []).map((r) => ({
    name: r.name,
    ecosystem: r.ecosystem,
    commitmentScore: r.score,
    maintainers: r.maintainers,
    weeklyDownloads: r.weeklyDownloads,
    ageYears: r.ageYears,
    trend: r.trend,
    daysSinceLastPublish: r.daysSinceLastPublish,
    riskLevel: topRisk(r.riskFlags),
    summary: r.error ? r.error : summarize(r),
    error: r.error,
  }));

  return { packages: scores };
}
