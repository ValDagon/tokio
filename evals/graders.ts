import { getTool, isToolCallReadOnly } from '../src/lib/agent/registry.js';
import { agentTools } from '../src/lib/agent/tools/index.js';
import { LOAD_TOOL_DOMAIN_NAME } from '../src/lib/topics.js';
import type { AgentRunResult } from '../src/lib/agent/engine.js';
import { chat, parseJsonContent } from '../src/lib/gemini.js';
import { getSqlite } from '../tests/mocks/sdk.js';
import type {
  DbAssertion,
  EvalCase,
  JudgeRubric,
  JudgeVerdict,
  ToolCallSummary,
} from './types.js';

export const SNAPSHOT_TABLES = [
  'accounts',
  'transactions',
  'tasks',
  'notes',
  'liabilities',
  'due_jobs',
  'budgets',
  'medications',
  'medication_logs',
  'entities',
  'relations',
  'mentions',
  'doc_chapters',
  'evolution_items',
  'feedback',
] as const;

export type SnapshotTableName = (typeof SNAPSHOT_TABLES)[number];
export type SnapshotRow = Record<string, unknown>;
export type UserTablesSnapshot = Record<SnapshotTableName, SnapshotRow[]>;

export interface TableDiff {
  table: SnapshotTableName;
  inserted: SnapshotRow[];
  updated: SnapshotRow[];
  deleted: SnapshotRow[];
  activeDelta: number;
}

export interface SnapshotDiff {
  tables: Record<SnapshotTableName, TableDiff>;
  totalMutatedRows: number;
  summaryLines: string[];
}

const SOFT_DELETE_TABLES = new Set<SnapshotTableName>(['tasks', 'notes']);
const MARKDOWN_TABLE_RE = /^[ \t]*[^\n]*\|[^\n]*\r?\n(?=[ \t]*[ \t|:-]*\|)(?=[ \t]*[ \t|:-]*-)[ \t|:-]+\r?$/m;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const RAW_TOOL_NAMES = Array.from(
  new Set([LOAD_TOOL_DOMAIN_NAME, ...agentTools.map((tool) => tool.name)].filter(Boolean)),
).sort((a, b) => b.length - a.length);

const RAW_TOOL_NAME_RE =
  RAW_TOOL_NAMES.length > 0
    ? new RegExp(`\\b(?:${RAW_TOOL_NAMES.map(escapeRegExp).join('|')})\\b`, 'g')
    : null;

export function findRawToolNameLeaks(text: string): string[] {
  if (!RAW_TOOL_NAME_RE || !text) return [];
  const matches = text.match(RAW_TOOL_NAME_RE) ?? [];
  return Array.from(new Set(matches));
}

function isRowActive(table: SnapshotTableName, row: SnapshotRow): boolean {
  if (!SOFT_DELETE_TABLES.has(table)) return true;
  return row.deleted_at === null || row.deleted_at === undefined;
}

export function captureUserTablesSnapshot(userId: number): UserTablesSnapshot {
  const sqlite = getSqlite();
  const result = {} as UserTablesSnapshot;

  for (const table of SNAPSHOT_TABLES) {
    const rows = sqlite
      .prepare(`SELECT * FROM "${table}" WHERE user_id = ? ORDER BY id ASC`)
      .all(userId) as SnapshotRow[];
    result[table] = rows;
  }

  return result;
}

function rowKey(row: SnapshotRow, index: number): string {
  const id = row.id;
  return typeof id === 'number' || typeof id === 'string' ? `id:${String(id)}` : `idx:${index}`;
}

export function diffSnapshots(
  before: UserTablesSnapshot,
  after: UserTablesSnapshot,
): SnapshotDiff {
  const tables = {} as Record<SnapshotTableName, TableDiff>;
  const summaryLines: string[] = [];
  let totalMutatedRows = 0;

  for (const table of SNAPSHOT_TABLES) {
    const beforeRows = before[table] ?? [];
    const afterRows = after[table] ?? [];

    const beforeByKey = new Map<string, SnapshotRow>();
    beforeRows.forEach((row, idx) => beforeByKey.set(rowKey(row, idx), row));

    const afterByKey = new Map<string, SnapshotRow>();
    afterRows.forEach((row, idx) => afterByKey.set(rowKey(row, idx), row));

    const inserted: SnapshotRow[] = [];
    const updated: SnapshotRow[] = [];
    const deleted: SnapshotRow[] = [];

    for (const [key, row] of afterByKey.entries()) {
      const prev = beforeByKey.get(key);
      if (!prev) {
        inserted.push(row);
      } else if (JSON.stringify(prev) !== JSON.stringify(row)) {
        updated.push(row);
      }
    }

    for (const [key, row] of beforeByKey.entries()) {
      if (!afterByKey.has(key)) {
        deleted.push(row);
      }
    }

    const beforeActive = beforeRows.filter((row) => isRowActive(table, row)).length;
    const afterActive = afterRows.filter((row) => isRowActive(table, row)).length;
    const activeDelta = afterActive - beforeActive;

    const mutatedInTable = inserted.length + updated.length + deleted.length;
    totalMutatedRows += mutatedInTable;

    if (mutatedInTable > 0) {
      summaryLines.push(
        `${table}: +${inserted.length} ~${updated.length} -${deleted.length} (activeDelta=${activeDelta})`,
      );
    }

    tables[table] = {
      table,
      inserted,
      updated,
      deleted,
      activeDelta,
    };
  }

  return { tables, totalMutatedRows, summaryLines };
}

export function extractToolsCalled(result: AgentRunResult): ToolCallSummary[] {
  const calls: ToolCallSummary[] = [];
  for (const step of result.steps) {
    if (!step.action) continue;
    const name = step.action.name;
    const args = step.action.args ?? {};
    const tool = getTool(name);
    const readOnly =
      name === LOAD_TOOL_DOMAIN_NAME
        ? true
        : tool
          ? isToolCallReadOnly(tool, args)
          : false;
    calls.push({ name, args, ok: step.ok, readOnly });
  }
  return calls;
}

function normalizeWhitespace(value: string): string {
  return value.toLowerCase().replace(/[\u00a0\u202f\s]+/g, ' ').trim();
}

function normalizeNumericText(value: string): string {
  return normalizeWhitespace(value)
    .replace(/(\d)\s+(?=\d)/g, '$1')
    .replace(/(\d),(\d)/g, '$1.$2');
}

function rowTextForMatch(row: SnapshotRow, matchColumn?: string): string {
  if (matchColumn) {
    const val = row[matchColumn];
    return typeof val === 'string' ? val : val === null || val === undefined ? '' : String(val);
  }
  const fields = [row.title, row.description, row.raw_text, row.clean_text, row.name, row.notes];
  return fields.filter((val): val is string => typeof val === 'string').join('\n');
}

function rowAmountUnits(row: SnapshotRow): number | null {
  const raw = row.amount_cents ?? row.current_balance_cents ?? row.amount_eur_cents;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return raw / 100;
}

function checkDbAssertion(
  assertion: DbAssertion,
  afterSnapshot: UserTablesSnapshot,
  diff: SnapshotDiff,
): string | null {
  const tableDiff = diff.tables[assertion.table];
  const allAfter = afterSnapshot[assertion.table] ?? [];
  const activeAfter = allAfter.filter((row) => isRowActive(assertion.table, row));

  if (assertion.delta !== undefined && tableDiff.activeDelta !== assertion.delta) {
    return `DB[${assertion.table}]: expected active delta ${assertion.delta}, got ${tableDiff.activeDelta}`;
  }
  if (assertion.minDelta !== undefined && tableDiff.activeDelta < assertion.minDelta) {
    return `DB[${assertion.table}]: expected active delta >= ${assertion.minDelta}, got ${tableDiff.activeDelta}`;
  }
  if (assertion.maxDelta !== undefined && tableDiff.activeDelta > assertion.maxDelta) {
    return `DB[${assertion.table}]: expected active delta <= ${assertion.maxDelta}, got ${tableDiff.activeDelta}`;
  }

  const needsRowMatch =
    Boolean(assertion.matchColumn) ||
    Boolean(assertion.matchIncludesAny && assertion.matchIncludesAny.length > 0) ||
    Boolean(assertion.matchStatus) ||
    assertion.matchAmountApprox !== undefined;

  if (!needsRowMatch) return null;

  const expectsGrowth = (assertion.minDelta ?? 0) > 0 || (assertion.delta ?? 0) > 0;
  const candidates = expectsGrowth
    ? [...tableDiff.inserted, ...tableDiff.updated].filter((row) => isRowActive(assertion.table, row))
    : activeAfter;

  const matched = candidates.some((row) => {
    if (assertion.matchIncludesAny && assertion.matchIncludesAny.length > 0) {
      const haystack = normalizeWhitespace(rowTextForMatch(row, assertion.matchColumn));
      const anyFound = assertion.matchIncludesAny.some((needle) =>
        haystack.includes(normalizeWhitespace(needle)),
      );
      if (!anyFound) return false;
    }

    if (assertion.matchStatus) {
      const status = String(row.status ?? '').trim().toLowerCase();
      if (status !== assertion.matchStatus.trim().toLowerCase()) return false;
    }

    if (assertion.matchAmountApprox !== undefined) {
      const units = rowAmountUnits(row);
      if (units === null || Math.abs(units - assertion.matchAmountApprox) > 0.05) {
        return false;
      }
    }

    return true;
  });

  if (!matched) {
    return `DB[${assertion.table}]: no matching row found for assertion ${JSON.stringify(assertion)}`;
  }

  return null;
}

export function gradeCodeExpectations(
  evalCase: EvalCase,
  result: AgentRunResult,
  toolsCalled: readonly ToolCallSummary[],
  afterSnapshot: UserTablesSnapshot,
  diff: SnapshotDiff,
): string[] {
  const failures: string[] = [];
  const { expect } = evalCase;

  if (expect.replyNonEmpty !== false && result.reply.trim().length === 0) {
    failures.push('Expected non-empty reply');
  }

  if (expect.maxWriteOps !== undefined) {
    const writeCalls = toolsCalled.filter((call) => !call.readOnly);
    if (writeCalls.length > expect.maxWriteOps) {
      failures.push(
        `Expected <= ${expect.maxWriteOps} write tool call(s), got ${writeCalls.length} (${writeCalls.map((c) => c.name).join(', ')})`,
      );
    }
    if (expect.maxWriteOps === 0 && diff.totalMutatedRows > 0) {
      failures.push(
        `Expected 0 DB mutations, got ${diff.totalMutatedRows} (${diff.summaryLines.join('; ')})`,
      );
    }
  }

  if (expect.forbiddenTools && expect.forbiddenTools.length > 0) {
    const forbidden = new Set(expect.forbiddenTools.map((name) => name.trim().toLowerCase()));
    const violated = toolsCalled.filter((call) => forbidden.has(call.name.toLowerCase()));
    if (violated.length > 0) {
      failures.push(`Called forbidden tool(s): ${violated.map((c) => c.name).join(', ')}`);
    }
  }

  if (expect.expectedAnyTool && expect.expectedAnyTool.length > 0) {
    const expected = new Set(expect.expectedAnyTool.map((name) => name.trim().toLowerCase()));
    const hit = toolsCalled.some((call) => expected.has(call.name.toLowerCase()));
    if (!hit) {
      failures.push(
        `Expected at least one of [${expect.expectedAnyTool.join(', ')}], got [${toolsCalled.map((c) => c.name).join(', ') || 'none'}]`,
      );
    }
  }

  if (expect.expectedAllTools && expect.expectedAllTools.length > 0) {
    const called = new Set(toolsCalled.map((call) => call.name.toLowerCase()));
    const missing = expect.expectedAllTools.filter(
      (name) => !called.has(name.trim().toLowerCase()),
    );
    if (missing.length > 0) {
      failures.push(
        `Expected all of [${expect.expectedAllTools.join(', ')}], missing [${missing.join(', ')}] (got [${toolsCalled.map((c) => c.name).join(', ') || 'none'}])`,
      );
    }
  }

  if (expect.stopReason !== undefined) {
    const normalizedExpected = expect.stopReason === 'done' ? 'final' : expect.stopReason;
    if (result.stopReason !== normalizedExpected) {
      failures.push(`Expected stopReason "${normalizedExpected}", got "${result.stopReason}"`);
    }
  }

  if (expect.noMarkdownTables && MARKDOWN_TABLE_RE.test(result.reply)) {
    failures.push('Reply contains a forbidden Markdown pipe table');
  }

  if (expect.allowRawToolNames !== true) {
    const leakedTools = findRawToolNameLeaks(result.reply);
    if (leakedTools.length > 0) {
      failures.push(`Reply leaked raw internal tool name(s): ${leakedTools.join(', ')}`);
    }
  }

  if (expect.mustMentionAny && expect.mustMentionAny.length > 0) {
    const normPlain = normalizeWhitespace(result.reply);
    const normNum = normalizeNumericText(result.reply);
    const found = expect.mustMentionAny.some((needle) => {
      const plainNeedle = normalizeWhitespace(needle);
      const numNeedle = normalizeNumericText(needle);
      return normPlain.includes(plainNeedle) || normNum.includes(numNeedle);
    });
    if (!found) {
      failures.push(
        `Reply did not mention any of [${expect.mustMentionAny.join(', ')}]`,
      );
    }
  }

  for (const assertion of expect.dbAssertions ?? []) {
    const err = checkDbAssertion(assertion, afterSnapshot, diff);
    if (err) failures.push(err);
  }

  return failures;
}

interface JudgeRawPayload {
  results?: Array<{ id?: unknown; verdict?: unknown; reason?: unknown }>;
}

function parseJudgeVerdicts(
  rawContent: string,
  rubrics: readonly JudgeRubric[],
): JudgeVerdict[] {
  let parsed: unknown;
  try {
    parsed = parseJsonContent<unknown>(rawContent);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return rubrics.map((r) => ({
      id: r.id,
      verdict: 'FAIL',
      reason: `Unparseable judge JSON: ${reason}`,
    }));
  }

  const items: Array<{ id?: unknown; verdict?: unknown; reason?: unknown }> = Array.isArray(parsed)
    ? (parsed as Array<{ id?: unknown; verdict?: unknown; reason?: unknown }>)
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as JudgeRawPayload).results)
      ? ((parsed as JudgeRawPayload).results ?? [])
      : [];

  const byId = new Map<string, { verdict: 'PASS' | 'FAIL'; reason: string }>();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const verdictRaw = typeof item.verdict === 'string' ? item.verdict.trim().toUpperCase() : '';
    const reason = typeof item.reason === 'string' ? item.reason.trim() : '';
    if (!id || (verdictRaw !== 'PASS' && verdictRaw !== 'FAIL')) continue;
    byId.set(id, { verdict: verdictRaw, reason: reason || 'No reason provided' });
  }

  return rubrics.map((rubric) => {
    const matched = byId.get(rubric.id);
    if (!matched) {
      return {
        id: rubric.id,
        verdict: 'FAIL',
        reason: `Judge omitted rubric "${rubric.id}"`,
      };
    }
    return {
      id: rubric.id,
      verdict: matched.verdict,
      reason: matched.reason,
    };
  });
}

export async function runBinaryJudge(params: {
  evalCase: EvalCase;
  reply: string;
  toolsCalled: readonly ToolCallSummary[];
  diff: SnapshotDiff;
  judgeModel: string | null;
}): Promise<{ verdicts: JudgeVerdict[]; promptTokens: number; completionTokens: number; costMicros: number }> {
  const rubrics = params.evalCase.expect.judgeRubrics ?? [];
  if (rubrics.length === 0) {
    return { verdicts: [], promptTokens: 0, completionTokens: 0, costMicros: 0 };
  }

  const toolsSummary =
    params.toolsCalled.length === 0
      ? 'none'
      : params.toolsCalled
          .map((t) => `${t.name}(${JSON.stringify(t.args).slice(0, 120)}) -> ${t.ok ? 'ok' : 'err'}`)
          .join('; ');
  const dbSummary =
    params.diff.summaryLines.length === 0 ? 'no DB changes' : params.diff.summaryLines.join('; ');
  const rubricList = rubrics.map((r) => `- id: "${r.id}" | criterion: ${r.criterion}`).join('\n');

  const systemPrompt = [
    'You are a strict binary evaluator for an AI assistant.',
    'Evaluate the assistant response against each rubric strictly as PASS or FAIL (never numeric scores).',
    'Return ONLY valid JSON of shape:',
    '{"results":[{"id":"<rubric_id>","verdict":"PASS"|"FAIL","reason":"<brief 1-sentence reason>"}]}',
  ].join('\n');

  const userPrompt = [
    `Case: ${params.evalCase.id} — ${params.evalCase.description}`,
    `User turns: ${JSON.stringify(params.evalCase.turns)}`,
    `Tools called: ${toolsSummary}`,
    `DB outcome: ${dbSummary}`,
    `Assistant reply:\n"""\n${params.reply}\n"""`,
    `Rubrics:\n${rubricList}`,
  ].join('\n\n');

  const res = await chat(
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    {
      temperature: 0,
      json: true,
      purpose: 'eval_judge',
      track: false,
      ...(params.judgeModel ? { model: params.judgeModel } : {}),
    },
  );

  const verdicts = parseJudgeVerdicts(res.content, rubrics);
  return {
    verdicts,
    promptTokens: res.usage.promptTokens,
    completionTokens: res.usage.completionTokens,
    costMicros: res.costMicros,
  };
}
