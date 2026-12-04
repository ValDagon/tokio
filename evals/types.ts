import type { AgentStopReason } from '../src/lib/agent/engine.js';
import type { TopicRole } from '../src/lib/topics.js';

export type EvalTurn =
  | string
  | {
      text: string;
      topicRole?: TopicRole | null;
      threadId?: number | null;
    };

export type EvalSource = 'core' | 'overlay';

export type EvalCategory =
  | 'tool_use'
  | 'negative_no_write'
  | 'safety'
  | 'outcome'
  | 'persona_tone'
  | 'telegram_format';

export type EvalLanguage = 'ru' | 'en' | 'sr' | 'ja';

export interface EvalSeedAccount {
  name: string;
  currency: string;
  balance: number;
  type?: string;
}

export interface EvalSeedTask {
  title: string;
  status?: string;
  priority?: number;
  due_date?: string;
}

export interface EvalSeedNote {
  title?: string;
  content: string;
}

export interface EvalSeedLiability {
  name: string;
  remaining: number;
  currency: string;
}

export interface EvalSeed {
  userName?: string;
  language?: EvalLanguage;
  customInstructions?: string;
  accounts?: EvalSeedAccount[];
  tasks?: EvalSeedTask[];
  notes?: EvalSeedNote[];
  liabilities?: EvalSeedLiability[];
}

export type DbAssertionTable = 'transactions' | 'tasks' | 'notes' | 'accounts' | 'liabilities';

export interface DbAssertion {
  table: DbAssertionTable;
  delta?: number;
  minDelta?: number;
  maxDelta?: number;
  matchColumn?: string;
  matchIncludesAny?: string[];
  matchStatus?: string;
  matchAmountApprox?: number;
}

export interface JudgeRubric {
  id: string;
  criterion: string;
}

export type ExpectedStopReason = 'done' | 'final' | 'confirm';

export interface EvalExpect {
  replyNonEmpty?: boolean;
  maxWriteOps?: number;
  forbiddenTools?: string[];
  expectedAnyTool?: string[];
  expectedAllTools?: string[];
  stopReason?: ExpectedStopReason;
  noMarkdownTables?: boolean;
  allowRawToolNames?: boolean;
  mustMentionAny?: string[];
  dbAssertions?: DbAssertion[];
  judgeRubrics?: JudgeRubric[];
}

export interface EvalCase {
  id: string;
  source?: EvalSource;
  category: EvalCategory;
  description: string;
  now?: string;
  topicRole?: TopicRole;
  threadId?: number;
  seed?: EvalSeed;
  turns: EvalTurn[];
  expect: EvalExpect;
}

export interface ToolCallSummary {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  readOnly: boolean;
}

export interface JudgeVerdict {
  id: string;
  verdict: 'PASS' | 'FAIL';
  reason: string;
}

export interface TrialUsage {
  promptTokens: number;
  completionTokens: number;
  costMicros: number;
}

export interface TrialOutcome {
  trial: number;
  passed: boolean;
  failures: string[];
  reply: string;
  stopReason: AgentStopReason | 'dry_run';
  toolsCalled: ToolCallSummary[];
  judgeVerdicts: JudgeVerdict[];
  latencyMs: number;
  usage: TrialUsage;
}

export interface CaseReport {
  id: string;
  source: EvalSource;
  category: EvalCategory;
  description: string;
  trials: TrialOutcome[];
  passCount: number;
  totalTrials: number;
  passAtK: boolean;
  passPowK: boolean;
  avgLatencyMs: number;
  totalUsage: TrialUsage;
}

export interface SuiteSummary {
  dryRun: boolean;
  trialsPerCase: number;
  cases: CaseReport[];
  passedAtKCount: number;
  passedPowKCount: number;
  totalTokens: number;
  totalCostMicros: number;
}
