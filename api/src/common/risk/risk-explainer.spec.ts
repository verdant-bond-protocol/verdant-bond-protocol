import { generateRiskReport, formatRiskReport, summarizeRiskCompact } from './risk-explainer';
import { DEFAULT_RISK_CONFIG, RiskAssessment } from './risk.types';

describe('risk-explainer', () => {
  const config = { ...DEFAULT_RISK_CONFIG };

  describe('generateRiskReport', () => {
    it('generates a report with score, band, action, and contributors', () => {
      const assessment: RiskAssessment = {
        score: 55,
        band: 'elevated',
        action: 'step_up',
        reasons: [
          { signal: 'amount_elevated', weight: 20, detail: 'Notional 50000 USD at/above step-up' },
          { signal: 'kyc_unverified', weight: 20, detail: 'Actor has no verified KYC record' },
          { signal: 'velocity_elevated', weight: 15, detail: '7 operations in the last 60s' },
        ],
      };

      const report = generateRiskReport(assessment, config);

      expect(report.score).toBe(55);
      expect(report.band).toBe('elevated');
      expect(report.action).toBe('step_up');
      expect(report.signalCount).toBe(3);
      expect(report.hasSignals).toBe(true);
      expect(report.thresholds.stepUp).toBe(config.stepUpThreshold);
      expect(report.thresholds.review).toBe(config.reviewThreshold);
    });

    it('sorts contributors by weight descending', () => {
      const assessment: RiskAssessment = {
        score: 55,
        band: 'elevated',
        action: 'step_up',
        reasons: [
          { signal: 'new_actor', weight: 8, detail: 'First operation' },
          { signal: 'amount_elevated', weight: 20, detail: 'High amount' },
          { signal: 'kyc_unverified', weight: 20, detail: 'No KYC' },
        ],
      };

      const report = generateRiskReport(assessment, config);
      expect(report.contributors[0].weight).toBe(20);
      expect(report.contributors[report.contributors.length - 1].weight).toBe(8);
    });

    it('calculates sharePercent correctly', () => {
      const assessment: RiskAssessment = {
        score: 40,
        band: 'elevated',
        action: 'step_up',
        reasons: [
          { signal: 'a', weight: 30, detail: 'first' },
          { signal: 'b', weight: 10, detail: 'second' },
        ],
      };

      const report = generateRiskReport(assessment, config);
      expect(report.contributors[0].sharePercent).toBe(75);
      expect(report.contributors[1].sharePercent).toBe(25);
    });

    it('handles empty signals', () => {
      const assessment: RiskAssessment = {
        score: 0,
        band: 'low',
        action: 'allow',
        reasons: [],
      };

      const report = generateRiskReport(assessment, config);
      expect(report.hasSignals).toBe(false);
      expect(report.signalCount).toBe(0);
      expect(report.summary).toContain('No risk signals');
    });

    it('produces a summary mentioning the top signal', () => {
      const assessment: RiskAssessment = {
        score: 85,
        band: 'high',
        action: 'review',
        reasons: [
          { signal: 'amount_critical', weight: 35, detail: 'Above review threshold' },
          { signal: 'kyc_unverified', weight: 20, detail: 'No KYC' },
        ],
      };

      const report = generateRiskReport(assessment, config);
      expect(report.summary).toContain('amount_critical');
      expect(report.summary).toContain('high risk');
    });
  });

  describe('formatRiskReport', () => {
    it('formats a report as readable text', () => {
      const assessment: RiskAssessment = {
        score: 55,
        band: 'elevated',
        action: 'step_up',
        reasons: [
          { signal: 'amount_elevated', weight: 20, detail: 'Notional above threshold' },
        ],
      };

      const report = generateRiskReport(assessment, config);
      const text = formatRiskReport(report);
      expect(text).toContain('Risk Score: 55/100 (elevated)');
      expect(text).toContain('Action: step_up');
      expect(text).toContain('amount_elevated');
    });

    it('formats empty signals gracefully', () => {
      const assessment: RiskAssessment = { score: 0, band: 'low', action: 'allow', reasons: [] };
      const report = generateRiskReport(assessment, config);
      const text = formatRiskReport(report);
      expect(text).toContain('No risk signals');
    });
  });

  describe('summarizeRiskCompact', () => {
    it('produces a compact one-line summary', () => {
      const assessment: RiskAssessment = {
        score: 55,
        band: 'elevated',
        action: 'step_up',
        reasons: [
          { signal: 'amount_elevated', weight: 20, detail: 'detail' },
          { signal: 'kyc_unverified', weight: 20, detail: 'detail' },
        ],
      };

      const compact = summarizeRiskCompact(assessment);
      expect(compact).toBe('score=55 band=elevated action=step_up signals=[amount_elevated(20),kyc_unverified(20)]');
    });

    it('handles empty signals', () => {
      const assessment: RiskAssessment = { score: 0, band: 'low', action: 'allow', reasons: [] };
      const compact = summarizeRiskCompact(assessment);
      expect(compact).toBe('score=0 band=low action=allow signals=[]');
    });
  });
});
