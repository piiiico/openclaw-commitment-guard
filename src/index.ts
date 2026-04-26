/**
 * Commitment Guard — OpenClaw plugin
 *
 * Gates skill and plugin installs on behavioral commitment scores.
 * Content is free to fake. Commitment is not.
 *
 * Uses the Commit protocol (poc-backend.amdal-dev.workers.dev) to score
 * npm/PyPI packages on maintainer longevity, release consistency, download
 * momentum, and contributor depth.
 *
 * Hook: before_install
 *   - Extracts package identifiers from the install event
 *   - Queries the Commit audit API for commitment scores
 *   - Returns findings (info/warn/critical) and optionally blocks
 *
 * Tool: commitment_audit
 *   - Manual audit of any npm/PyPI package list
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { jsonResult } from "openclaw/plugin-sdk/core";
import { Type } from "typebox";
import { scorePackages, type AuditResult, type PackageScore } from "./scorer.js";

type PluginConfig = {
  apiUrl?: string;
  blockThreshold?: number;
  warnThreshold?: number;
  blockOnCritical?: boolean;
  enabled?: boolean;
};

const DEFAULT_API_URL = "https://poc-backend.amdal-dev.workers.dev";
const DEFAULT_BLOCK_THRESHOLD = 30;
const DEFAULT_WARN_THRESHOLD = 50;

function resolveConfig(raw: unknown): Required<PluginConfig> {
  const cfg = (raw ?? {}) as PluginConfig;
  return {
    apiUrl: cfg.apiUrl?.trim() || DEFAULT_API_URL,
    blockThreshold: cfg.blockThreshold ?? DEFAULT_BLOCK_THRESHOLD,
    warnThreshold: cfg.warnThreshold ?? DEFAULT_WARN_THRESHOLD,
    blockOnCritical: cfg.blockOnCritical ?? true,
    enabled: cfg.enabled ?? true,
  };
}

/**
 * Extract package names worth scoring from a before_install event.
 *
 * For plugin installs via npm: event.plugin.packageName
 * For skill installs with node deps: event.skill.installSpec (kind: "node")
 * Fallback: event.targetName if it looks like a package specifier
 */
function extractPackageNames(event: Record<string, unknown>): string[] {
  const names: string[] = [];

  // Plugin install — npm package
  const plugin = event.plugin as Record<string, unknown> | undefined;
  if (plugin?.packageName && typeof plugin.packageName === "string") {
    // Strip version specifier if present: @scope/pkg@1.2.3 → @scope/pkg
    const raw = plugin.packageName;
    const stripped = raw.startsWith("@")
      ? raw.replace(/^(@[^/]+\/[^@]+)@.*$/, "$1")
      : raw.replace(/@.*$/, "");
    names.push(stripped);
  }

  // Skill install — node dependency
  const skill = event.skill as Record<string, unknown> | undefined;
  const installSpec = skill?.installSpec as Record<string, unknown> | undefined;
  if (installSpec?.kind === "node" && installSpec?.id && typeof installSpec.id === "string") {
    names.push(installSpec.id);
  }

  // Fallback: targetName if it looks like a package (contains / or starts with @)
  if (names.length === 0) {
    const target = event.targetName as string | undefined;
    if (target && (target.includes("/") || target.startsWith("@"))) {
      names.push(target.replace(/@\d.*$/, ""));
    }
  }

  return [...new Set(names)];
}

type Finding = {
  ruleId: string;
  severity: "info" | "warn" | "critical";
  file: string;
  line: number;
  message: string;
};

function buildFindings(
  scores: PackageScore[],
  cfg: Required<PluginConfig>,
): { findings: Finding[]; shouldBlock: boolean; blockReason: string } {
  const findings: Finding[] = [];
  let shouldBlock = false;
  let blockReason = "";

  for (const pkg of scores) {
    if (pkg.error) {
      findings.push({
        ruleId: "commitment/lookup-failed",
        severity: "info",
        file: "package.json",
        line: 0,
        message: `Could not score ${pkg.name}: ${pkg.error}`,
      });
      continue;
    }

    const score = pkg.commitmentScore ?? 0;
    const risk = pkg.riskLevel ?? "unknown";
    const summary = pkg.summary ?? "";

    // Critical risk flag (sole maintainer + high downloads)
    if (risk === "CRITICAL") {
      findings.push({
        ruleId: "commitment/critical-risk",
        severity: "critical",
        file: "package.json",
        line: 0,
        message: `${pkg.name}: CRITICAL supply-chain risk — ${summary}`,
      });
      if (cfg.blockOnCritical) {
        shouldBlock = true;
        blockReason = `${pkg.name} flagged CRITICAL: ${summary}`;
      }
    }

    // Score below block threshold
    if (score < cfg.blockThreshold) {
      findings.push({
        ruleId: "commitment/score-below-block",
        severity: "critical",
        file: "package.json",
        line: 0,
        message: `${pkg.name}: commitment score ${score}/100 is below block threshold (${cfg.blockThreshold}). ${summary}`,
      });
      shouldBlock = true;
      blockReason = blockReason || `${pkg.name} scored ${score}/100 (threshold: ${cfg.blockThreshold})`;
    }

    // Score below warn threshold but above block
    else if (score < cfg.warnThreshold) {
      findings.push({
        ruleId: "commitment/score-below-warn",
        severity: "warn",
        file: "package.json",
        line: 0,
        message: `${pkg.name}: commitment score ${score}/100 — review before trusting. ${summary}`,
      });
    }

    // High risk but not critical
    else if (risk === "HIGH") {
      findings.push({
        ruleId: "commitment/high-risk",
        severity: "warn",
        file: "package.json",
        line: 0,
        message: `${pkg.name}: HIGH risk despite decent score (${score}/100). ${summary}`,
      });
    }

    // Score is fine — log it as info
    else {
      findings.push({
        ruleId: "commitment/score-ok",
        severity: "info",
        file: "package.json",
        line: 0,
        message: `${pkg.name}: commitment score ${score}/100. ${summary}`,
      });
    }
  }

  return { findings, shouldBlock, blockReason };
}

function formatAuditTable(result: AuditResult): string {
  const lines: string[] = [];
  lines.push(`Commitment Audit — ${result.packages.length} packages scored`);

  const criticals = result.packages.filter((p) => p.riskLevel === "CRITICAL").length;
  const highs = result.packages.filter((p) => p.riskLevel === "HIGH").length;
  const warns = result.packages.filter((p) => p.riskLevel === "WARN").length;

  if (criticals || highs || warns) {
    const parts: string[] = [];
    if (criticals) parts.push(`${criticals} CRITICAL`);
    if (highs) parts.push(`${highs} HIGH`);
    if (warns) parts.push(`${warns} WARN`);
    lines.push(`Risk summary: ${parts.join(", ")}`);
  }

  lines.push("");
  lines.push("  Score   Package                           Risk      Summary");
  lines.push("  ------  --------------------------------  --------  -------");

  const sorted = [...result.packages].sort(
    (a, b) => (a.commitmentScore ?? 0) - (b.commitmentScore ?? 0),
  );

  for (const pkg of sorted) {
    const score = pkg.commitmentScore != null ? `${pkg.commitmentScore}/100` : "  N/A";
    const name = pkg.name.padEnd(32);
    const risk = (pkg.riskLevel ?? "OK").padEnd(8);
    const summary = pkg.summary ?? pkg.error ?? "";
    lines.push(`  ${score.padStart(6)}  ${name}  ${risk}  ${summary}`);
  }

  return lines.join("\n");
}

const plugin = {
  register(api: OpenClawPluginApi) {
    const cfg = resolveConfig(api.pluginConfig);

    // ── before_install hook ──────────────────────────────────
    api.on("before_install", async (event) => {
      if (!cfg.enabled) return;

      const packages = extractPackageNames(event as unknown as Record<string, unknown>);
      if (packages.length === 0) return;

      try {
        const result = await scorePackages(cfg.apiUrl, packages);
        const { findings, shouldBlock, blockReason } = buildFindings(result.packages, cfg);

        if (shouldBlock) {
          return { findings, block: true, blockReason };
        }

        if (findings.length > 0) {
          return { findings };
        }
      } catch (err) {
        // Network failure should not block installs — degrade gracefully
        api.logger.warn?.(
          `commitment-guard: scoring failed, allowing install: ${err instanceof Error ? err.message : String(err)}`,
        );
        return {
          findings: [
            {
              ruleId: "commitment/api-unreachable",
              severity: "info" as const,
              file: "package.json",
              line: 0,
              message: `Commitment scoring unavailable — install proceeding without behavioral check.`,
            },
          ],
        };
      }
    });

    // ── commitment_audit tool ────────────────────────────────
    api.registerTool({
      name: "commitment_audit",
      label: "Commitment Audit",
      description:
        "Audit npm or PyPI packages for supply-chain risk using behavioral commitment scores. " +
        "Scores packages on maintainer longevity, release consistency, download momentum, and " +
        "contributor depth. Returns a risk table with CRITICAL/HIGH/WARN flags.",
      parameters: Type.Object({
        packages: Type.Array(Type.String(), {
          description: "Package names to audit (e.g. ['axios', 'lodash', 'chalk'])",
          minItems: 1,
          maxItems: 20,
        }),
        ecosystem: Type.Optional(
          Type.Union([Type.Literal("npm"), Type.Literal("pypi")], {
            description: "Package ecosystem. Default: npm",
          }),
        ),
      }),
      async execute(_id: string, params: { packages: string[]; ecosystem?: "npm" | "pypi" }) {
        const ecosystem = params.ecosystem ?? "npm";
        try {
          const result = await scorePackages(cfg.apiUrl, params.packages, ecosystem);
          return jsonResult(formatAuditTable(result));
        } catch (err) {
          return jsonResult(`Audit failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });
  },
};

export default plugin;
