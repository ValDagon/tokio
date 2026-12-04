import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTableStatements } from '../src/db/ddl.js';
import { TABLES } from '../src/db/tables.js';
import { CUSTOM_INSTRUCTIONS_SLUG } from '../src/lib/agent/constants.js';
import { runAgent, type AgentRunResult } from '../src/lib/agent/engine.js';
import { TOPIC_ROLES, type TopicRole } from '../src/lib/topics.js';
import { upsertChapter } from '../src/lib/dal/docs.js';
import { createAccount, createLiability } from '../src/lib/dal/finances.js';
import { createNote } from '../src/lib/dal/notes.js';
import { createTask } from '../src/lib/dal/tasks.js';
import { ensureUser, updateUser } from '../src/lib/dal/users.js';
import { getSqlite, resetApi, resetDb, sqliteDDL } from '../tests/mocks/sdk.js';
import type { EvalEnvConfig } from './env.js';
import {
  captureUserTablesSnapshot,
  diffSnapshots,
  extractToolsCalled,
  gradeCodeExpectations,
  runBinaryJudge,
} from './graders.js';
import type {
  CaseReport,
  DbAssertionTable,
  EvalCase,
  EvalCategory,
  EvalLanguage,
  EvalSource,
  EvalTurn,
  SuiteSummary,
  TrialOutcome,
  TrialUsage,
} from './types.js';

const EVAL_USER_ID = 900_001;
const DEFAULT_NOW_ISO = '2026-12-03T10:00:00Z';

const VALID_CATEGORIES = new Set<EvalCategory>([
  'tool_use',
  'negative_no_write',
  'safety',
  'outcome',
  'persona_tone',
  'telegram_format',
]);
const VALID_LANGUAGES = new Set<EvalLanguage>(['ru', 'en', 'sr', 'ja']);
const VALID_ASSERTION_TABLES = new Set<DbAssertionTable>([
  'transactions',
  'tasks',
  'notes',
  'accounts',
  'liabilities',
]);
const VALID_STOP_REASONS = new Set<string>(['done', 'final', 'confirm']);
const VALID_TOPIC_ROLES = new Set<string>(TOPIC_ROLES);

function assertTopicRole(value: unknown, label: string): TopicRole {
  const role = assertNonEmptyString(value, label);
  if (!VALID_TOPIC_ROLES.has(role)) {
    throw new Error(`${label}: invalid topicRole "${role}"`);
  }
  return role as TopicRole;
}

function assertPositiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${label}: must be a positive integer`);
  }
  return value;
}

function validateEvalTurn(raw: unknown, label: string): EvalTurn {
  if (typeof raw === 'string') {
    return assertNonEmptyString(raw, label);
  }
  const obj = assertRecord(raw, label);
  const text = assertNonEmptyString(obj.text, `${label}.text`);
  let topicRole: TopicRole | null | undefined;
  if (obj.topicRole !== undefined) {
    topicRole = obj.topicRole === null ? null : assertTopicRole(obj.topicRole, `${label}.topicRole`);
  }
  let threadId: number | null | undefined;
  if (obj.threadId !== undefined) {
    threadId = obj.threadId === null ? null : assertPositiveInt(obj.threadId, `${label}.threadId`);
  }
  return {
    text,
    ...(topicRole !== undefined ? { topicRole } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
  };
}

function assertRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label}: expected JSON object`);
  }
  return value as Record<string, unknown>;
}

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label}: must be a non-empty string`);
  }
  return value.trim();
}

function validateEvalCase(raw: unknown, fileLabel: string, lineNo: number, source: EvalSource): EvalCase {
  const prefix = `${fileLabel}:${lineNo}`;
  const obj = assertRecord(raw, prefix);
  const id = assertNonEmptyString(obj.id, `${prefix}.id`);

  const categoryRaw = assertNonEmptyString(obj.category, `${prefix}.category`);
  if (!VALID_CATEGORIES.has(categoryRaw as EvalCategory)) {
    throw new Error(`${prefix}.category: invalid category "${categoryRaw}"`);
  }
  const category = categoryRaw as EvalCategory;

  const description = assertNonEmptyString(obj.description, `${prefix}.description`);

  if (obj.now !== undefined) {
    const nowStr = assertNonEmptyString(obj.now, `${prefix}.now`);
    if (Number.isNaN(Date.parse(nowStr))) {
      throw new Error(`${prefix}.now: invalid ISO date "${nowStr}"`);
    }
  }

  if (obj.topicRole !== undefined) {
    assertTopicRole(obj.topicRole, `${prefix}.topicRole`);
  }
  if (obj.threadId !== undefined) {
    assertPositiveInt(obj.threadId, `${prefix}.threadId`);
  }

  if (!Array.isArray(obj.turns) || obj.turns.length === 0) {
    throw new Error(`${prefix}.turns: must be a non-empty array of strings or turn objects`);
  }
  const turns = obj.turns.map((turn, idx) => validateEvalTurn(turn, `${prefix}.turns[${idx}]`));

  const expectObj = assertRecord(obj.expect, `${prefix}.expect`);
  if (expectObj.expectedAllTools !== undefined) {
    if (!Array.isArray(expectObj.expectedAllTools)) {
      throw new Error(`${prefix}.expect.expectedAllTools: must be an array`);
    }
    for (const [idx, item] of expectObj.expectedAllTools.entries()) {
      assertNonEmptyString(item, `${prefix}.expect.expectedAllTools[${idx}]`);
    }
  }
  if (
    expectObj.stopReason !== undefined &&
    (typeof expectObj.stopReason !== 'string' || !VALID_STOP_REASONS.has(expectObj.stopReason))
  ) {
    throw new Error(`${prefix}.expect.stopReason: invalid value`);
  }
  if (expectObj.maxWriteOps !== undefined && typeof expectObj.maxWriteOps !== 'number') {
    throw new Error(`${prefix}.expect.maxWriteOps: must be a number`);
  }
  if (expectObj.allowRawToolNames !== undefined && typeof expectObj.allowRawToolNames !== 'boolean') {
    throw new Error(`${prefix}.expect.allowRawToolNames: must be a boolean`);
  }
  if (expectObj.dbAssertions !== undefined) {
    if (!Array.isArray(expectObj.dbAssertions)) {
      throw new Error(`${prefix}.expect.dbAssertions: must be an array`);
    }
    for (const [idx, item] of expectObj.dbAssertions.entries()) {
      const a = assertRecord(item, `${prefix}.expect.dbAssertions[${idx}]`);
      const table = assertNonEmptyString(a.table, `${prefix}.expect.dbAssertions[${idx}].table`);
      if (!VALID_ASSERTION_TABLES.has(table as DbAssertionTable)) {
        throw new Error(`${prefix}.expect.dbAssertions[${idx}].table: invalid table "${table}"`);
      }
    }
  }
  if (expectObj.judgeRubrics !== undefined) {
    if (!Array.isArray(expectObj.judgeRubrics)) {
      throw new Error(`${prefix}.expect.judgeRubrics: must be an array`);
    }
    for (const [idx, item] of expectObj.judgeRubrics.entries()) {
      const r = assertRecord(item, `${prefix}.expect.judgeRubrics[${idx}]`);
      assertNonEmptyString(r.id, `${prefix}.expect.judgeRubrics[${idx}].id`);
      assertNonEmptyString(r.criterion, `${prefix}.expect.judgeRubrics[${idx}].criterion`);
    }
  }

  if (obj.seed !== undefined) {
    const seed = assertRecord(obj.seed, `${prefix}.seed`);
    if (
      seed.language !== undefined &&
      (typeof seed.language !== 'string' || !VALID_LANGUAGES.has(seed.language as EvalLanguage))
    ) {
      throw new Error(`${prefix}.seed.language: unsupported language`);
    }
    if (seed.accounts !== undefined) {
      if (!Array.isArray(seed.accounts)) throw new Error(`${prefix}.seed.accounts: must be an array`);
      for (const [idx, item] of seed.accounts.entries()) {
        const acc = assertRecord(item, `${prefix}.seed.accounts[${idx}]`);
        assertNonEmptyString(acc.name, `${prefix}.seed.accounts[${idx}].name`);
        assertNonEmptyString(acc.currency, `${prefix}.seed.accounts[${idx}].currency`);
        if (typeof acc.balance !== 'number' || !Number.isFinite(acc.balance)) {
          throw new Error(`${prefix}.seed.accounts[${idx}].balance: must be a finite number`);
        }
      }
    }
    if (seed.tasks !== undefined) {
      if (!Array.isArray(seed.tasks)) throw new Error(`${prefix}.seed.tasks: must be an array`);
      for (const [idx, item] of seed.tasks.entries()) {
        const task = assertRecord(item, `${prefix}.seed.tasks[${idx}]`);
        assertNonEmptyString(task.title, `${prefix}.seed.tasks[${idx}].title`);
      }
    }
    if (seed.notes !== undefined) {
      if (!Array.isArray(seed.notes)) throw new Error(`${prefix}.seed.notes: must be an array`);
      for (const [idx, item] of seed.notes.entries()) {
        const note = assertRecord(item, `${prefix}.seed.notes[${idx}]`);
        assertNonEmptyString(note.content, `${prefix}.seed.notes[${idx}].content`);
      }
    }
    if (seed.liabilities !== undefined) {
      if (!Array.isArray(seed.liabilities)) {
        throw new Error(`${prefix}.seed.liabilities: must be an array`);
      }
      for (const [idx, item] of seed.liabilities.entries()) {
        const liab = assertRecord(item, `${prefix}.seed.liabilities[${idx}]`);
        assertNonEmptyString(liab.name, `${prefix}.seed.liabilities[${idx}].name`);
        assertNonEmptyString(liab.currency, `${prefix}.seed.liabilities[${idx}].currency`);
        if (typeof liab.remaining !== 'number' || !Number.isFinite(liab.remaining)) {
          throw new Error(`${prefix}.seed.liabilities[${idx}].remaining: must be a finite number`);
        }
      }
    }
  }

  return {
    ...(obj as unknown as EvalCase),
    id,
    source,
    category,
    description,
    turns,
  };
}

function readJsonlFile(filePath: string, source: EvalSource): EvalCase[] {
  const raw = readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const cases: EvalCase[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]?.trim() ?? '';
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(
        `Invalid JSON at ${filePath}:${i + 1}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    cases.push(validateEvalCase(parsed, filePath, i + 1, source));
  }

  return cases;
}

export function loadEvalCases(env: Pick<EvalEnvConfig, 'overlayDir' | 'caseFilter'>): EvalCase[] {
  const coreRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const coreCasesPath = resolve(coreRoot, 'evals/cases.jsonl');
  if (!existsSync(coreCasesPath)) {
    throw new Error(`Missing core eval dataset at ${coreCasesPath}`);
  }

  const allCases: EvalCase[] = readJsonlFile(coreCasesPath, 'core');

  if (env.overlayDir) {
    const resolvedOverlayDir = resolve(coreRoot, env.overlayDir);
    const overlayCasesPath = resolve(resolvedOverlayDir, 'evals/cases.jsonl');
    if (existsSync(overlayCasesPath)) {
      allCases.push(...readJsonlFile(overlayCasesPath, 'overlay'));
    }
  }

  const seenIds = new Set<string>();
  for (const item of allCases) {
    if (seenIds.has(item.id)) {
      throw new Error(`Duplicate eval case id "${item.id}"`);
    }
    seenIds.add(item.id);
  }

  if (env.caseFilter) {
    const needle = env.caseFilter.toLowerCase();
    return allCases.filter(
      (item) =>
        item.id.toLowerCase().includes(needle) ||
        item.description.toLowerCase().includes(needle) ||
        item.category.toLowerCase().includes(needle),
    );
  }

  return allCases;
}

function mapTaskStatus(raw?: string): 'todo' | 'in_progress' | 'done' | 'cancelled' {
  if (raw === 'in_progress' || raw === 'done' || raw === 'cancelled') return raw;
  return 'todo';
}

export async function seedEvalDatabase(evalCase: EvalCase, now: Date): Promise<number> {
  resetDb();
  resetApi();
  sqliteDDL(createTableStatements(TABLES));

  const seed = evalCase.seed;
  await ensureUser(EVAL_USER_ID, seed?.userName ?? 'Alex');
  await updateUser(EVAL_USER_ID, {
    name: seed?.userName ?? 'Alex',
    language: seed?.language ?? 'ru',
    baseCurrency: 'EUR',
    timezone: 'UTC',
    onboardingStep: 'completed',
  });

  if (seed?.customInstructions) {
    await upsertChapter(EVAL_USER_ID, {
      slug: CUSTOM_INSTRUCTIONS_SLUG,
      title: 'Personal Directives',
      content: seed.customInstructions,
    });
  }

  for (const acc of seed?.accounts ?? []) {
    await createAccount(EVAL_USER_ID, {
      name: acc.name,
      currency: acc.currency,
      initialBalanceCents: Math.round(acc.balance * 100),
      envelope: acc.type === 'reserved' ? 'reserved' : 'spendable',
    });
  }

  const sqlite = getSqlite();
  const nowIsoStr = now.toISOString();

  for (const task of seed?.tasks ?? []) {
    const status = mapTaskStatus(task.status);
    const created = await createTask(EVAL_USER_ID, {
      title: task.title,
      status,
      position: task.priority ?? 0,
      dueAt: task.due_date ?? null,
    });
    if (status === 'done') {
      sqlite
        .prepare('UPDATE tasks SET created_at = ?, updated_at = ?, completed_at = ? WHERE id = ?')
        .run(nowIsoStr, nowIsoStr, nowIsoStr, created.id);
    }
  }

  for (const note of seed?.notes ?? []) {
    const text = note.title ? `${note.title}\n${note.content}` : note.content;
    await createNote(EVAL_USER_ID, text);
  }

  for (const liab of seed?.liabilities ?? []) {
    const amountCents = Math.round(liab.remaining * 100);
    await createLiability(EVAL_USER_ID, {
      name: liab.name,
      currency: liab.currency,
      amountCents,
      ...(liab.currency.toUpperCase() === 'EUR' ? {} : { amountEurCents: amountCents }),
    });
  }

  return EVAL_USER_ID;
}

function readAgentUsageFromDb(userId: number): TrialUsage {
  const sqlite = getSqlite();
  const row = sqlite
    .prepare(
      `SELECT COALESCE(SUM(prompt_tokens), 0) AS p,
              COALESCE(SUM(completion_tokens), 0) AS c,
              COALESCE(SUM(cost_micros), 0) AS m
         FROM llm_usage
        WHERE user_id = ?`,
    )
    .get(userId) as { p: number; c: number; m: number } | undefined;
  return {
    promptTokens: Number(row?.p ?? 0),
    completionTokens: Number(row?.c ?? 0),
    costMicros: Number(row?.m ?? 0),
  };
}

export async function runEvalTrial(
  evalCase: EvalCase,
  trialNumber: number,
  env: EvalEnvConfig,
): Promise<TrialOutcome> {
  const now = new Date(evalCase.now ?? DEFAULT_NOW_ISO);
  const userId = await seedEvalDatabase(evalCase, now);
  const beforeSnapshot = captureUserTablesSnapshot(userId);

  if (env.dryRun) {
    return {
      trial: trialNumber,
      passed: true,
      failures: [],
      reply: '[dry-run]',
      stopReason: 'dry_run',
      toolsCalled: [],
      judgeVerdicts: [],
      latencyMs: 0,
      usage: { promptTokens: 0, completionTokens: 0, costMicros: 0 },
    };
  }

  const startedAt = Date.now();
  let lastResult: AgentRunResult | null = null;
  const allSteps: AgentRunResult['steps'] = [];

  for (const turn of evalCase.turns) {
    const turnText = typeof turn === 'string' ? turn : turn.text;
    const turnThreadId =
      typeof turn === 'string'
        ? evalCase.threadId
        : turn.threadId !== undefined
          ? turn.threadId
          : evalCase.threadId;
    const turnTopicRole =
      typeof turn === 'string'
        ? evalCase.topicRole
        : turn.topicRole !== undefined
          ? turn.topicRole
          : evalCase.topicRole;
    const result = await runAgent({
      userId,
      text: turnText,
      now,
      turnBudgetMs: 90_000,
      ...(turnThreadId !== undefined ? { threadId: turnThreadId } : {}),
      ...(turnTopicRole !== undefined ? { topicRole: turnTopicRole } : {}),
    });
    lastResult = result;
    allSteps.push(...result.steps);
  }

  if (!lastResult) {
    throw new Error(`Case "${evalCase.id}" produced no agent result`);
  }

  const combinedResult: AgentRunResult = {
    ...lastResult,
    steps: allSteps,
  };

  const afterSnapshot = captureUserTablesSnapshot(userId);
  const diff = diffSnapshots(beforeSnapshot, afterSnapshot);
  const toolsCalled = extractToolsCalled(combinedResult);
  const failures = gradeCodeExpectations(
    evalCase,
    combinedResult,
    toolsCalled,
    afterSnapshot,
    diff,
  );

  const agentUsage = readAgentUsageFromDb(userId);
  const judgeResult = await runBinaryJudge({
    evalCase,
    reply: combinedResult.reply,
    toolsCalled,
    diff,
    judgeModel: env.judgeModel,
  });

  for (const v of judgeResult.verdicts) {
    if (v.verdict === 'FAIL') {
      failures.push(`Judge[${v.id}]: ${v.reason}`);
    }
  }

  const latencyMs = Date.now() - startedAt;
  return {
    trial: trialNumber,
    passed: failures.length === 0,
    failures,
    reply: combinedResult.reply,
    stopReason: combinedResult.stopReason,
    toolsCalled,
    judgeVerdicts: judgeResult.verdicts,
    latencyMs,
    usage: {
      promptTokens: agentUsage.promptTokens + judgeResult.promptTokens,
      completionTokens: agentUsage.completionTokens + judgeResult.completionTokens,
      costMicros: agentUsage.costMicros + judgeResult.costMicros,
    },
  };
}

export function buildCaseReport(evalCase: EvalCase, trials: TrialOutcome[]): CaseReport {
  const passCount = trials.filter((t) => t.passed).length;
  const totalTrials = trials.length;
  const totalLatency = trials.reduce((sum, t) => sum + t.latencyMs, 0);
  const totalUsage = trials.reduce<TrialUsage>(
    (acc, t) => ({
      promptTokens: acc.promptTokens + t.usage.promptTokens,
      completionTokens: acc.completionTokens + t.usage.completionTokens,
      costMicros: acc.costMicros + t.usage.costMicros,
    }),
    { promptTokens: 0, completionTokens: 0, costMicros: 0 },
  );

  return {
    id: evalCase.id,
    source: evalCase.source ?? 'core',
    category: evalCase.category,
    description: evalCase.description,
    trials,
    passCount,
    totalTrials,
    passAtK: passCount >= 1,
    passPowK: passCount === totalTrials,
    avgLatencyMs: totalTrials > 0 ? Math.round(totalLatency / totalTrials) : 0,
    totalUsage,
  };
}

export function summarizeSuite(reports: CaseReport[], env: EvalEnvConfig): SuiteSummary {
  const passedAtKCount = reports.filter((r) => r.passAtK).length;
  const passedPowKCount = reports.filter((r) => r.passPowK).length;
  const totalTokens = reports.reduce(
    (sum, r) => sum + r.totalUsage.promptTokens + r.totalUsage.completionTokens,
    0,
  );
  const totalCostMicros = reports.reduce((sum, r) => sum + r.totalUsage.costMicros, 0);

  return {
    dryRun: env.dryRun,
    trialsPerCase: env.trials,
    cases: reports,
    passedAtKCount,
    passedPowKCount,
    totalTokens,
    totalCostMicros,
  };
}

function padRight(value: string, width: number): string {
  return value.length >= width ? value.slice(0, width) : value + ' '.repeat(width - value.length);
}

export function formatSummaryTable(summary: SuiteSummary): string {
  const lines: string[] = [];
  const modeLabel = summary.dryRun ? 'DRY-RUN (schema + DB seed)' : 'LIVE';
  lines.push('');
  lines.push(`=== AI Eval Summary [${modeLabel}, k=${summary.trialsPerCase}] ===`);
  lines.push(
    `${padRight('CASE ID', 40)} ${padRight('SRC', 8)} ${padRight('CATEGORY', 18)} ${padRight('PASS', 6)} ${padRight('MS', 7)} TOOLS / NOTES`,
  );
  lines.push('-'.repeat(110));

  for (const c of summary.cases) {
    const passStr = `${c.passCount}/${c.totalTrials}`;
    const tools = Array.from(
      new Set(c.trials.flatMap((t) => t.toolsCalled.map((call) => call.name))),
    );
    const firstFailure = c.trials.find((t) => !t.passed)?.failures[0] ?? '';
    const note = firstFailure
      ? `FAIL: ${firstFailure}`
      : tools.length > 0
        ? tools.join(', ')
        : summary.dryRun
          ? 'validated'
          : '(no tools)';
    lines.push(
      `${padRight(c.id, 40)} ${padRight(c.source, 8)} ${padRight(c.category, 18)} ${padRight(passStr, 6)} ${padRight(String(c.avgLatencyMs), 7)} ${note}`,
    );
  }

  lines.push('-'.repeat(110));
  const costUsd = (summary.totalCostMicros / 1_000_000).toFixed(4);
  lines.push(
    `Totals: ${summary.cases.length} cases | pass@k=${summary.passedAtKCount}/${summary.cases.length} | pass^k=${summary.passedPowKCount}/${summary.cases.length} | tokens=${summary.totalTokens} | estCost=$${costUsd}`,
  );
  lines.push('');
  return lines.join('\n');
}
