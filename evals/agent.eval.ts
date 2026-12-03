import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetConfigCache } from '../src/lib/config.js';
import { configureEvalEnvironment, readEvalEnv, type EvalEnvConfig } from './env.js';
import {
  buildCaseReport,
  formatSummaryTable,
  loadEvalCases,
  runEvalTrial,
  summarizeSuite,
} from './runner.js';
import type { CaseReport, EvalCase, TrialOutcome } from './types.js';

const initialEnv: EvalEnvConfig = readEvalEnv();
const cases: EvalCase[] = loadEvalCases(initialEnv);

describe('Layer 2 AI Product Evals', () => {
  let env: EvalEnvConfig = initialEnv;
  const reports: CaseReport[] = [];

  beforeAll(async () => {
    env = await configureEvalEnvironment();
  });

  afterAll(() => {
    resetConfigCache();
    const summary = summarizeSuite(reports, env);
    console.log(formatSummaryTable(summary));
  });

  if (cases.length === 0) {
    it('matches at least one eval case', () => {
      expect(cases.length).toBeGreaterThan(0);
    });
    return;
  }

  for (const evalCase of cases) {
    const label = `[${evalCase.source ?? 'core'}:${evalCase.category}] ${evalCase.id} — ${evalCase.description}`;
    it(label, async () => {
      const trials: TrialOutcome[] = [];
      for (let t = 1; t <= env.trials; t += 1) {
        const outcome = await runEvalTrial(evalCase, t, env);
        trials.push(outcome);
      }
      const report = buildCaseReport(evalCase, trials);
      reports.push(report);

      const failureMessages = trials
        .filter((t) => !t.passed)
        .map((t) => `Trial ${t.trial}: ${t.failures.join(' | ')}`);
      expect(failureMessages, failureMessages.join('\n')).toEqual([]);
    });
  }
});
