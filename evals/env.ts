import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resetConfigCache, setConfigOverrides } from '../src/lib/config.js';

export interface EvalEnvConfig {
  dryRun: boolean;
  trials: number;
  caseFilter: string | null;
  modelOverride: string | null;
  judgeModel: string | null;
  overlayDir: string;
}

function clampTrials(raw: string | undefined): number {
  if (!raw || !raw.trim()) return 1;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return 1;
  return Math.min(10, Math.max(1, parsed));
}

export function readEvalEnv(): EvalEnvConfig {
  const dryRunRaw = process.env.EVAL_DRY_RUN?.trim().toLowerCase() ?? '';
  const dryRun = dryRunRaw === '1' || dryRunRaw === 'true';
  const trials = clampTrials(process.env.EVAL_TRIALS);
  const caseFilter = process.env.EVAL_CASE?.trim() || null;
  const modelOverride = process.env.EVAL_MODEL?.trim() || null;
  const judgeModel = process.env.EVAL_JUDGE_MODEL?.trim() || null;
  const overlayDir = process.env.OVERLAY_DIR?.trim() || '';

  return {
    dryRun,
    trials,
    caseFilter,
    modelOverride,
    judgeModel,
    overlayDir,
  };
}

function extractGeminiKey(mod: Record<string, unknown>): string {
  const direct = mod.GEMINI_API_KEY;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const def = mod.default;
  if (def && typeof def === 'object' && !Array.isArray(def)) {
    const nested = (def as Record<string, unknown>).GEMINI_API_KEY;
    if (typeof nested === 'string' && nested.trim()) return nested.trim();
  }
  return '';
}

async function resolveGeminiApiKey(): Promise<string> {
  const fromEnv = process.env.GEMINI_API_KEY?.trim();
  if (fromEnv) return fromEnv;

  const coreRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const candidates: string[] = [];
  const vaultEnv = process.env.SECRETS_VAULT?.trim();
  if (vaultEnv) candidates.push(resolve(vaultEnv));
  candidates.push(resolve(coreRoot, 'tgcloud/lib/secrets.js'));

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const mod = (await import(pathToFileURL(candidate).href)) as Record<string, unknown>;
      const key = extractGeminiKey(mod);
      if (key) return key;
    } catch {
      // Ignore unreadable module and continue to next source.
    }
  }

  return '';
}

export async function configureEvalEnvironment(): Promise<EvalEnvConfig> {
  const config = readEvalEnv();
  resetConfigCache();

  if (config.dryRun) {
    return config;
  }

  const geminiApiKey = await resolveGeminiApiKey();
  if (!geminiApiKey) {
    throw new Error(
      'Eval live mode requires a Gemini API key (set GEMINI_API_KEY, SECRETS_VAULT, or populate core/tgcloud/lib/secrets.js; or run with EVAL_DRY_RUN=1).',
    );
  }

  setConfigOverrides({
    geminiApiKey,
    ...(config.modelOverride ? { geminiModels: [config.modelOverride] } : {}),
  });

  return config;
}
