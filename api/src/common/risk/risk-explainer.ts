import {
  RiskAssessment,
  RiskBand,
  RiskConfig,
  RiskSignalContribution,
} from './risk.types';

/**
 * Explainable risk report generator (#687).
 *
 * Produces human-readable and machine-readable summaries of a risk
 * assessment so operators can justify decisions to users and reviewers.
 * Pure functions with no side effects; safe for audit logging.
 */

export interface RiskReportEntry {
  /** Stable signal identifier (safe to expose, no user data). */
  signal: string;
  /** Points contributed to the score. */
  weight: number;
  /** Percentage of the total score attributable to this signal (0-100). */
  sharePercent: number;
  /** Human-readable explanation. */
  explanation: string;
}

export interface RiskReport {
  /** Composite score 0-100. */
  score: number;
  /** Derived band: low / elevated / high. */
  band: RiskBand;
  /** Action taken: allow / step_up / review. */
  action: string;
  /** One-sentence summary suitable for logs or user-facing messages. */
  summary: string;
  /** Ordered list of contributing signals (largest share first). */
  contributors: RiskReportEntry[];
  /** Threshold values used to derive the band. */
  thresholds: {
    stepUp: number;
    review: number;
  };
  /** Whether the assessment produced any risk signals at all. */
  hasSignals: boolean;
  /** Number of distinct signals that contributed to the score. */
  signalCount: number;
}

/**
 * Generate a human-readable and machine-readable risk report from a
 * RiskAssessment. Time: O(S log S) where S is the number of signals.
 */
export function generateRiskReport(
  assessment: RiskAssessment,
  config: RiskConfig,
): RiskReport {
  const totalWeight = assessment.reasons.reduce((sum, r) => sum + r.weight, 0);

  const contributors: RiskReportEntry[] = assessment.reasons
    .map((r: RiskSignalContribution) => ({
      signal: r.signal,
      weight: r.weight,
      sharePercent: totalWeight > 0 ? Math.round((r.weight / totalWeight) * 100) : 0,
      explanation: r.detail,
    }))
    .sort((a, b) => b.weight - a.weight);

  return {
    score: assessment.score,
    band: assessment.band,
    action: assessment.action,
    summary: buildSummary(assessment, contributors),
    contributors,
    thresholds: {
      stepUp: config.stepUpThreshold,
      review: config.reviewThreshold,
    },
    hasSignals: contributors.length > 0,
    signalCount: contributors.length,
  };
}

/**
 * Format a risk report as a multi-line human-readable string for CLI tools
 * or log output. Time: O(S).
 */
export function formatRiskReport(report: RiskReport): string {
  const lines: string[] = [];
  lines.push(`Risk Score: ${report.score}/100 (${report.band})`);
  lines.push(`Action: ${report.action}`);
  lines.push(`Summary: ${report.summary}`);
  lines.push('');

  if (report.contributors.length === 0) {
    lines.push('No risk signals contributed to this assessment.');
  } else {
    lines.push('Contributing signals:');
    for (const c of report.contributors) {
      lines.push(`  [${c.weight} pts, ${c.sharePercent}%] ${c.signal}: ${c.explanation}`);
    }
  }

  lines.push('');
  lines.push(`Thresholds: step_up >= ${report.thresholds.stepUp}, review >= ${report.thresholds.review}`);
  return lines.join('\n');
}

function buildSummary(
  assessment: RiskAssessment,
  contributors: RiskReportEntry[],
): string {
  if (contributors.length === 0) {
    return 'No risk signals detected; operation scored as low risk.';
  }

  const top = contributors[0];
  const bandLabel =
    assessment.band === 'high'
      ? 'high risk'
      : assessment.band === 'elevated'
        ? 'elevated risk'
        : 'low risk';

  return `Score ${assessment.score}/100 (${bandLabel}) driven primarily by ${top.signal} (${top.sharePercent}% of total); ${contributors.length} signal(s) contributed.`;
}

/**
 * Generate a one-line summary suitable for response headers or compact logs.
 */
export function summarizeRiskCompact(assessment: RiskAssessment): string {
  const signals = assessment.reasons.map((r) => `${r.signal}(${r.weight})`).join(',');
  return `score=${assessment.score} band=${assessment.band} action=${assessment.action} signals=[${signals}]`;
}
