/**
 * ReAct-движок агента (SPEC §3 T11).
 *
 * Порт `backend/app/agent/graph.py` без LangGraph: вместо графа с чекпоинтерами
 * — явный `while`-цикл, вместо `PostgresSaver` — json-массив сообщений в
 * `agent_state.thread` (`lib/dal/agentState.ts`).
 *
 * Один прогон = один ответ пользователю:
 *
 *   история → промпт → модель → `Thought`/`Action` → инструмент → `Observation`
 *           → промпт → … → `Final Answer` (или graceful-остановка)
 *
 * Инварианты, унаследованные от upstream:
 *  - `maxSteps` (по умолчанию 8 ходов LLM) — модель не может крутиться
 *    бесконечно; батч инструментов в одном ходе тратит 1 ход, сверху страхуют
 *    `MAX_TOOL_CALLS_PER_RUN` и loop guard на повторы; на исчерпании шагов
 *    движок даёт один финальный ход синтеза без инструментов, и только при
 *    его отказе пользователь получает `stepLimitReply`;
 *  - неизвестный инструмент и падение инструмента не рвут прогон: наблюдение
 *    с текстом ошибки уходит модели, и она пробует иначе;
 *  - испорченная история (модель отвечает `400`/`INVALID_CHAT_HISTORY`) чинится
 *    автоматически: история один раз сбрасывается, запрос повторяется;
 *  - прогоны одного пользователя сериализуются в процессе: два одновременных
 *    сообщения не должны читать-писать один и тот же тред (в upstream это
 *    делал per-user lock);
 *  - история санитизируется до отправки и перед записью (`lib/agent/sanitize.ts`),
 *    поэтому висячие вызовы инструментов не накапливаются.
 *
 * Зависимости инъектируемы: `chatFn` (LLM) и `store` (тред). По умолчанию —
 * `lib/gemini.ts` с `purpose: 'agent'` и DAL `agent_state`. Ни `setTimeout`,
 * ни глобального `fetch` здесь нет (SPEC §2.3).
 */

import type { AgentMessage } from '../../types.js';
import type { ProviderId, ProviderToolCall, ProviderToolSpec } from '../provider/types.js';
import { DEFAULT_BASE_CURRENCY, DEFAULT_TIMEZONE } from '../config.js';
import { getChapter } from '../dal/docs.js';
import { listDoses } from '../dal/medications.js';
import {
  patchAgentTurnState,
  patchTurnTrace,
  readAgentTurnState,
  startTurnTrace,
  writeLastModelFailure,
  type PendingConfirmationCall,
  type TurnDeadlineCause,
  type TurnTracePatch,
} from '../dal/misc.js';
import { listTasks } from '../dal/tasks.js';
import { recordTurnJournal } from '../dal/inbox.js';
import { getUser } from '../dal/users.js';
import { listActiveSkills, recordFailure, recordSkillRun, type FailureReason } from '../evolution.js';
import { splitDirectives } from '../learning.js';
import { chat, type ChatMessage } from '../gemini.js';
import { normalizeLocale, t, type LocaleCode } from '../i18n.js';
import { getOverlay } from '../overlay.js';
import { loadUserPrefs, type UserPrefs } from '../prefs.js';
import {
  GENERAL_TOOL_SURFACE,
  LOAD_TOOL_DOMAIN_NAME,
  createTopicThreadStore,
  normalizeTopicThreadId,
  resolveTopicProfile,
  resolveTopicRole,
  type ToolSurfaceProfile,
  type TopicRole,
} from '../topics.js';
export { LOAD_TOOL_DOMAIN_NAME };
import { dateKey, truncate } from '../utils.js';
import { CUSTOM_INSTRUCTIONS_SLUG } from './constants.js';
import {
  clearThread,
  loadThread,
  saveThread,
} from '../dal/agentState.js';
import {
  buildSystemPrompt,
  READ_ONLY_DIRECTIVE,
  computeWorkloadMetrics,
  detectMode,
  evaluateExecutiveOverload,
  type AgentMode,
  type AgentProfile,
} from './prompts.js';
import {
  isToolCallReadOnly,
  listTools,
  normalizeToolName,
  requiresConfirmation,
  runTool,
  toolSummaries,
  type Tool,
  type ToolContext,
  type ToolOutcome,
} from './registry.js';
import {
  observationMeta,
  sanitizeThread,
  CONFIRM_PROMPT_KEY,
  dropUnfinishedTail,
  toChatMessages,
  toProviderMessages,
  toolCallsMeta,
  toolCallsOf,
  toolResultOf,
  type ThreadToolCall,
} from './sanitize.js';
import { TOOL_GROUPS, registerAllTools, type ToolDomain } from './tools/index.js';

// Регистрация идемпотентна (replaceTool, не registerTool).
// Без этого вызова реестр пуст и движок молча работает без инструментов.
registerAllTools();

// ---------------------------------------------------------------------------
// Контракты с внешним миром
// ---------------------------------------------------------------------------

/** Запрос к LLM: движок не знает, какой клиент под ним. */
export interface AgentChatRequest {
  /** Чей ключ тратить и в чью историю писать. */
  userId?: number;
  /** Провайдер чата; `undefined` — провайдер продукта (`config.chatProvider`). */
  provider?: ProviderId;
  /** Предпочтительная стартовая модель цепочки; `undefined` — дефолт провайдера. */
  model?: string;
  /** Системный промпт прогона (собирается на каждый шаг — дата «сегодня»). */
  systemPrompt: string;
  /** История в формате чата: системного сообщения здесь нет. */
  messages: readonly ChatMessage[];
  /** Инструменты прогона для нативного function calling. */
  tools?: readonly ProviderToolSpec[];
  /** Метка в `llm_usage.purpose`. */
  purpose: 'agent';
  temperature?: number;
  maxTokens?: number;
}

/** Ответ модели: текст и, если модель попросила, нативные вызовы инструментов. */
export interface AgentChatReply {
  content: string;
  toolCalls: ProviderToolCall[];
  /** Причина остановки генерации провайдером (`'stop'`, `'length'`, `'max_tokens'`, …). */
  finishReason?: string | null;
  /**
   * Модель, которая ответила фактически. В цепочке Gemini вторая модель — это
   * уже запасная, поэтому имя нужно крошке хода и диагностике.
   */
  model?: string | null;
}

/**
 * Инъекция «модели»: принимает запрос, отдаёт ответ.
 *
 * Строка — старый контракт текстового ReAct (исторические тесты и модели,
 * игнорирующие `tools`); объект — нативный function calling.
 */
export type AgentChatResult = AgentChatReply | string;

export type AgentChatFn = (request: AgentChatRequest) => Promise<AgentChatResult>;

/** Хранилище треда диалога. `null` в опциях — работа без персистентности. */
export interface AgentThreadStore {
  load(userId: number): Promise<AgentMessage[]>;
  save(userId: number, thread: readonly AgentMessage[]): Promise<void>;
  clear(userId: number): Promise<void>;
}

/** Запрос к модели по умолчанию — общий чат `lib/gemini.ts`. */
const defaultChat: AgentChatFn = async (request) => {
  const result = await chat([{ role: 'system', content: request.systemPrompt }, ...request.messages], {
    userId: request.userId,
    provider: request.provider,
    model: request.model,
    purpose: request.purpose,
    temperature: request.temperature,
    maxTokens: request.maxTokens,
    ...(request.tools && request.tools.length > 0 ? { tools: request.tools } : {}),
  });
  return {
    content: result.content ?? '',
    toolCalls: result.toolCalls ?? [],
    finishReason: result.finishReason,
    model: result.model ?? null,
  };
};

/** Тред в БД (`agent_state`). */
export const dbThreadStore: AgentThreadStore = {
  load: (userId) => loadThread(userId),
  async save(userId, thread) {
    await saveThread(userId, thread);
  },
  async clear(userId) {
    await clearThread(userId);
  },
};

// ---------------------------------------------------------------------------
// Результаты прогона
// ---------------------------------------------------------------------------

/** Почему цикл остановился. */
export type AgentStopReason = 'final' | 'step_limit' | 'empty_reply' | 'llm_error' | 'confirm';

/**
 * Стадия прогона для живой индикации (`handlers/progress.ts`): перед обращением
 * к модели и перед выполнением инструмента. Движок ничего не знает про Telegram,
 * поэтому наружу уходит только факт стадии и имя тулзы.
 */
export interface AgentProgressEvent {
  stage: 'model' | 'tool';
  /** Номер шага цикла (0 — первый). */
  step: number;
  /** Имя инструмента для стадии `tool`. */
  tool?: string;
}

/**
 * Хук живой индикации.
 *
 * Возврат `true` означает «строка прогресса открыта»: движок повторит стадию
 * `model` после возврата модели, чтобы индикатор продлил строку. Любой другой
 * ответ (в том числе `undefined`) — строки нет, лишних стадий движок не шлёт:
 * быстрый ход остаётся с прежним потоком событий.
 */
export type AgentProgressHook = (
  event: AgentProgressEvent,
) => void | boolean | Promise<void | boolean>;

/** Один шаг цикла: что модель подумала и что из этого вышло. */
export interface AgentStep {
  index: number;
  thought: string | null;
  action: { name: string; args: Record<string, unknown> } | null;
  observation: string | null;
  /** `false` — инструмент не найден или упал (наблюдение содержит ошибку). */
  ok: boolean;
  /** Данные результата вызова инструмента (если возвращены). */
  data?: unknown;
}

export interface AgentRunResult {
  /** Текст для пользователя (без разметки протокола). */
  reply: string;
  /** Режим, в котором шёл прогон (`auto` разворачивается в конкретный). */
  mode: AgentMode;
  steps: AgentStep[];
  stopReason: AgentStopReason;
  /** Итоговый (санитизированный) тред — то, что ушло в хранилище. */
  thread: AgentMessage[];
  /**
   * Id включённых скиллов, которые были в промпте этого прогона. Внутреннее
   * поле для замера: наружу не показывается, за прогон считается один раз.
   */
  appliedSkillIds: number[];
}

export interface RunAgentOptions {
  /** Telegram id пользователя (натуральный ключ). */
  userId: number;
  /** Реплика пользователя. */
  text: string;
  /** `'auto'` (по умолчанию) — режим определяет `detectMode`. */
  mode?: AgentMode | 'auto';
  /** Предел шагов ReAct-цикла (1…20, по умолчанию 8 — как `recursion_limit`). */
  maxSteps?: number;
  /** Инструменты прогона; по умолчанию — весь реестр. */
  tools?: readonly Tool[];
  /** Хранилище треда; `null` — без персистентности. */
  store?: AgentThreadStore | null;
  /** Клиент LLM; по умолчанию — `lib/gemini.ts`. */
  chatFn?: AgentChatFn;
  /** Профиль пользователя; по умолчанию читается из БД (`loadAgentProfile`). */
  profile?: Partial<AgentProfile> | null;
  /** Момент прогона (для промпта и контекста инструментов). */
  now?: Date;
  /**
   * Часы прогона в миллисекундах; по умолчанию системные. Отдельно от `now`:
   * `now` задаёт момент для промпта, а часы меряют, сколько ход уже идёт.
   * В тестах подменяются, чтобы шаг вышел за дедлайн.
   */
  clock?: () => number;
  /**
   * Мягкий дедлайн хода в миллисекундах (по умолчанию `TURN_BUDGET_MS`).
   * После него движок не зовёт ни модель, ни инструменты, а сразу отдаёт
   * детерминированный ответ: платформа убивает изолят по лимиту времени, и
   * убитый ход не успевает ни ответить, ни погасить индикатор. `0` — без предела.
   */
  turnBudgetMs?: number;
  /**
   * Доступ к записи в этом ходе. `'read-only'` оставляет только тулзы класса
   * `read`: светская реплика («привет», «спасибо») не имеет права менять данные
   * владельца, даже если модель выбрала write-инструмент. По умолчанию `'full'`.
   */
  toolAccess?: 'full' | 'read-only';
  /**
   * Живая индикация стадий («печатает…» и строка прогресса). Хук необязателен,
   * а его ошибки проглатываются: падение индикатора не должно рвать ход.
   * `true` в ответе — строка открыта, её нужно продлить на возврате модели.
   */
  onProgress?: AgentProgressHook;
  /** Разговорный режим (/talk): пробрасывает директиву свободного диалога в промпт. */
  talkMode?: boolean;
  /** Переопределение AI-провайдера на прогон (опционально). */
  provider?: ProviderId;
  /** Переопределение температуры на прогон (опционально). */
  temperature?: number;
  /** Фоновый режим (кастомная рутина): без треда чата, без `destroy`-тулз и без подтверждений. */
  background?: boolean;
  /** Дополнительная директива в хвост системного промпта для фоновой рутины. */
  backgroundDirective?: string;
  /** Идентификатор ветки Forum Topics (`null`/undefined — General). */
  threadId?: number | null;
  /** Профильная роль ветки (если уже определена вызывающим хендлером). */
  topicRole?: TopicRole | null;
  /** Пропустить запись реплик этого прогона в журнал `messages` (например, системный `/triage`). */
  skipJournal?: boolean;
}

// ---------------------------------------------------------------------------
// Константы
// ---------------------------------------------------------------------------

/** Предел ходов LLM по умолчанию — батч тулз в одном ответе тратит 1 ход. */
export const DEFAULT_MAX_STEPS = 8;

/** Верхняя граница ходов LLM, чтобы никто не выкрутил лимит в сотни итераций. */
export const MAX_STEPS_CAP = 20;

/** Жёсткий потолок суммарных вызовов инструментов за один прогон. */
export const MAX_TOOL_CALLS_PER_RUN = 30;

/**
 * Мягкий дедлайн хода: платформа убивает изолят примерно через 30–40 с, поэтому
 * к 22-й секунде (бюджет минус `REPLY_RESERVE_MS`) движок обязан отдавать ответ,
 * а не звать модель. Бюджет 26 с, а не 20: измеренная норма — 3–4 с на раунд с
 * инструментами и 14–17 с на синтез, поэтому 20 с оставляли обычному ходу
 * «инструменты → ответ» меньше секунды запаса.
 */
export const TURN_BUDGET_MS = 26_000;

/**
 * Резерв бюджета на конец хода: сохранение треда, гашение индикатора и отправка
 * ответа в Telegram. Дедлайн считается с этим запасом, иначе ответ собирается,
 * но не успевает уйти до того, как платформа убьёт изолят (живой сбой 22.11.2026
 * в 14:19: единственный вызов модели занял ~28 с, и ответ уже не отправился).
 */
export const REPLY_RESERVE_MS = 4_000;

/**
 * Нижняя оценка длительности следующего вызова модели (5 с). При `TURN_BUDGET_MS = 26_000`
 * и `REPLY_RESERVE_MS = 4_000` это даёт быстрым 3–4 с вызовам ~17 с на несколько шагов,
 * а при реально долгом вызове (12–17 с) `Math.max(slowestModelCallMs, MODEL_CALL_FLOOR_MS)`
 * всё равно сразу останавливает цикл до выхода за окно изолята.
 */
export const MODEL_CALL_FLOOR_MS = 5_000;

/**
 * Порог медленного хода для живой строки «⏳ …»: индикатор
 * (`handlers/progress.ts`) открывает её на этом моменте, если у пользователя нет
 * медленной истории ходов, а движок повторяет стадию `model` после возврата
 * модели, когда строка уже открыта. Без этого повторения ход, у которого
 * единственный вызов оказался долгим и финальным, не даёт ни одной стадии после
 * окна показа (живой замер 22.11.2026: ответ на 14,5 с, строки нет вообще), а без
 * стадии на возврате заранее открытая строка не продлевается.
 */
export const PROGRESS_SHOW_AFTER_MS = 8_000;

/** Сколько подряд одинаковых ходов (tool+args) считаем зацикливанием. */
export const MAX_CONSECUTIVE_DUPLICATE_TURNS = 3;

const FINAL_SYNTHESIS_DIRECTIVE = `[ФИНАЛЬНЫЙ ХОД — СИНТЕЗ БЕЗ ИНСТРУМЕНТОВ]
Бюджет вызовов инструментов исчерпан. Больше не вызывай инструменты и не выводи Action / Action Input.
Дай пользователю цельный, честный и структурированный финальный ответ на основе уже собранных данных.
Если чего-то не хватило — коротко отметь в конце, что можно проверить следующим сообщением.`;

const CONTINUATION_USER_PROMPT =
  'Твой предыдущий ответ оборвался по лимиту длины. Продолжи строго с места обрыва, без приветствия и без повторения уже написанного, и заверши мысль.';

/** Слаг главы с пользовательскими директивами (upstream: `custom_instructions`). */
export { CUSTOM_INSTRUCTIONS_SLUG };

/** Ответ на пустой ответ модели. */
export const EMPTY_REPLY_TEXT = 'Не получилось сформулировать ответ. Сформулируйте вопрос иначе, и я попробую снова.';

/** Ответ при сбое модели. */
export const LLM_ERROR_TEXT = 'Не удалось получить ответ от модели. Попробуйте ещё раз через минуту.';

/**
 * `reply` — заглушка сбоя модели, а не ответ по существу.
 *
 * Нужна отправляющей стороне: заглушку нельзя ставить рядом с ответом, который
 * в том же ходе собрал детерминированный путь (сводка, задача, заметка) — см.
 * `lib/reply_turn.ts`.
 */
export function isLlmErrorReply(reply: string): boolean {
  return reply.trim() === LLM_ERROR_TEXT;
}

/**
 * Сколько тред живёт без нового хода. Больше часа — незакрытая инструкция
 * (просьба, вызовы, вопрос подтверждения) новому ходу не наследуется.
 *
 * Час, а не минуты: закрываемый сценарий — «мне скучно» на следующий день после
 * старой просьбы, и это часы. Граница экспортируется, поэтому подстройка — одна
 * константа, а не поиск по коду.
 */
export const THREAD_STALE_AFTER_MS = 60 * 60_000;

/**
 * Ответ «да» на вопрос подтверждения — якорный whitelist, а не поиск слова:
 * «да, но не сейчас» согласием не считается. Знаки и эмодзи по краям снимаются
 * («да.», «ок!», «да 👍»).
 */
export const AFFIRMATIVE_REPLY_RE =
  /^(?:да|ага|ок|окей|давай|подтверждаю|выполняй|выполни|удаляй|конечно|yes|yep|ok|okay|confirm|do it|go ahead)$/i;

/** Открылся ли ход репликой-согласием (движок исполняет подтверждение сам). */
export function isAffirmativeReply(text: string): boolean {
  const cleaned = String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return AFFIRMATIVE_REPLY_RE.test(cleaned);
}

/** Подпись подтверждения в схеме деструктивного инструмента. */
export const CONFIRM_ARG_DESCRIPTION =
  'Явное подтверждение пользователя. Ставь true только если он прямо согласился выполнить действие.';

/** Наблюдение модели: деструктивное действие не выполнено без подтверждения. */
export function confirmationObservation(name: string): string {
  return `Требуется подтверждение пользователя: ${name}. Действие не выполнено.`;
}

/**
 * Вопрос пользователю, когда деструктивный вызов пришёл без подтверждения.
 *
 * Строки — из локалей (`agent.confirm_prompt`): пользователь с `locale=en` не
 * должен получать русский вопрос. Аргументы печатаются как есть, кроме самого
 * `confirm`, — по ним видно, что именно будет удалено.
 */
const TOOL_LABELS: Readonly<Record<string, Record<LocaleCode, string>>> = {
  delete_task: { ru: 'удаление задачи', en: 'delete task', sr: 'brisanje zadatka', ja: 'タスクの削除' },
  delete_note: { ru: 'удаление заметки', en: 'delete note', sr: 'brisanje beleške', ja: 'メモの削除' },
  delete_liability: {
    ru: 'удаление обязательства',
    en: 'delete liability',
    sr: 'brisanje obaveze',
    ja: '支払いの削除',
  },
  delete_account: { ru: 'удаление счёта', en: 'delete account', sr: 'brisanje računa', ja: '口座の削除' },
  delete_medication: {
    ru: 'удаление препарата',
    en: 'delete medication',
    sr: 'brisanje leka',
    ja: '薬の削除',
  },
  delete_transaction: {
    ru: 'удаление операции',
    en: 'delete transaction',
    sr: 'brisanje transakcije',
    ja: '取引の削除',
  },
  delete_budget: { ru: 'удаление бюджета', en: 'delete budget', sr: 'brisanje budžeta', ja: '予算の削除' },
  clear_trash: { ru: 'очистка корзины', en: 'empty trash', sr: 'pražnjenje korpe', ja: 'ゴミ箱を空にする' },
  reset_finance_history: {
    ru: 'сброс финансовой истории',
    en: 'reset finance history',
    sr: 'reset finansijske istorije',
    ja: '取引履歴のリセット',
  },
  reset_or_rollback_settings: {
    ru: 'сброс настроек',
    en: 'reset settings',
    sr: 'reset podešavanja',
    ja: '設定のリセット',
  },
  update_settings: {
    ru: 'изменение настроек',
    en: 'update settings',
    sr: 'izmena podešavanja',
    ja: '設定の更新',
  },
  manage_routines: {
    ru: 'управление рутинами',
    en: 'manage routines',
    sr: 'upravljanje rutinama',
    ja: 'ルーティンの管理',
  },
  manage_presets: {
    ru: 'управление пресетами',
    en: 'manage presets',
    sr: 'upravljanje presetima',
    ja: 'プリセットの管理',
  },
  manage_rules: {
    ru: 'управление правилами',
    en: 'manage rules',
    sr: 'upravljanje pravilima',
    ja: 'ルールの管理',
  },
  manage_personas: {
    ru: 'управление стилями',
    en: 'manage styles',
    sr: 'upravljanje stilovima',
    ja: 'スタイルの管理',
  },
  manage_skills: {
    ru: 'управление скиллами',
    en: 'manage skills',
    sr: 'upravljanje veštinama',
    ja: 'スキルの管理',
  },
  manage_categories: {
    ru: 'управление категориями',
    en: 'manage categories',
    sr: 'upravljanje kategorijama',
    ja: 'カテゴリの管理',
  },
  manage_docs: {
    ru: 'управление базой знаний',
    en: 'manage knowledge docs',
    sr: 'upravljanje bazom znanja',
    ja: 'ドキュメントの管理',
  },
  manage_backlog: {
    ru: 'управление бэклогом',
    en: 'manage backlog',
    sr: 'upravljanje backlogom',
    ja: 'バックログの管理',
  },
  manage_session: {
    ru: 'управление сессией',
    en: 'manage session',
    sr: 'upravljanje sesijom',
    ja: 'セッションの管理',
  },
  add_tasks_batch: {
    ru: 'добавление списка задач',
    en: 'add tasks batch',
    sr: 'dodavanje liste zadataka',
    ja: 'タスクの一括追加',
  },
  restore_from_trash: {
    ru: 'восстановление из корзины',
    en: 'restore from trash',
    sr: 'vraćanje iz korpe',
    ja: 'ゴミ箱から復元',
  },
  load_tool_domain: {
    ru: 'подключение инструментов раздела',
    en: 'loading domain tools',
    sr: 'učitavanje alata odeljka',
    ja: 'セクションのツール読み込み',
  },
};

const FALLBACK_ACTION_LABEL: Record<LocaleCode, string> = {
  ru: 'действие',
  en: 'action',
  sr: 'radnja',
  ja: '操作',
};

export function humanizeToolName(name: string, locale?: LocaleCode | null): string {
  const loc = normalizeLocale(locale, 'ru');
  const entry = TOOL_LABELS[name];
  if (entry) return entry[loc];
  return FALLBACK_ACTION_LABEL[loc];
}

function pickConfirmTarget(...candidates: unknown[]): string {
  for (const raw of candidates) {
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed) return trimmed;
    } else if (typeof raw === 'number' && Number.isFinite(raw)) {
      return String(raw);
    }
  }
  return '';
}

function formatConfigConfirmDetail(name: string, args: Record<string, unknown>): string | null {
  if (name === 'update_settings') {
    const parts: string[] = [];
    if (args.model_provider !== undefined) {
      const providerLabel =
        typeof args.model_provider === 'string' && args.model_provider.trim()
          ? args.model_provider.trim()
          : 'по умолчанию';
      parts.push(`провайдер → ${providerLabel}`);
    }
    if (args.preferred_model !== undefined) {
      const modelLabel =
        typeof args.preferred_model === 'string' && args.preferred_model.trim()
          ? args.preferred_model.trim()
          : 'по умолчанию';
      parts.push(`модель → ${modelLabel}`);
    }
    return parts.length > 0 ? ` (${parts.join(', ')})` : null;
  }
  if (name === 'reset_or_rollback_settings') {
    const section = typeof args.section === 'string' && args.section.trim() ? args.section.trim() : 'all';
    return ` (сброс настроек: ${section})`;
  }
  if (name === 'manage_skills') {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    const target = pickConfirmTarget(args.skill_id, args.builtin_id, args.key);
    return action ? ` (${action}${target ? `: ${target}` : ''})` : null;
  }
  if (name === 'manage_routines') {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    const target = pickConfirmTarget(args.name, args.id);
    const access =
      typeof args.tool_access === 'string' && args.tool_access.trim().toLowerCase() === 'allow_writes'
        ? ', права записи allow_writes (без destroy)'
        : '';
    return action ? ` (${action}${target ? `: ${target}` : ''}${access})` : null;
  }
  if (
    name === 'manage_presets' ||
    name === 'manage_personas' ||
    name === 'manage_docs' ||
    name === 'manage_backlog' ||
    name === 'manage_categories'
  ) {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    const target = pickConfirmTarget(
      args.id,
      args.slug,
      args.name,
      args.item_id,
      args.category_id,
      args.target,
    );
    return action ? ` (${action}${target ? `: ${target}` : ''})` : null;
  }
  return null;
}

export function confirmationPrompt(
  name: string,
  args: Record<string, unknown>,
  locale?: LocaleCode | null,
): string {
  const payload = withoutConfirm(args);
  const customDetail = formatConfigConfirmDetail(name, payload);
  const extracted = customDetail ? '' : extractConfirmLabel(payload);
  const detail = customDetail ?? (extracted ? `: ${extracted}` : '');
  return t(locale, 'agent.confirm_prompt', {
    name: humanizeToolName(name, locale),
    detail,
  });
}

function isTrashDestroy(tool: Tool | null): boolean {
  return tool?.effect.kind === 'destroy' && tool.effect.recovery === 'trash';
}

function formatIdTarget(value: unknown): string | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? `#${value}` : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? `#${trimmed}` : null;
  }
  return null;
}

function truncateTrashLabel(label: string, maxLen = 80): string {
  if (label.length <= maxLen) return label;
  return `${label.slice(0, maxLen - 3)}...`;
}

function extractConfirmLabel(payload: Record<string, unknown>): string {
  for (const key of [
    'query',
    'title',
    'name',
    'liability_name',
    'account_name',
    'medication_name',
    'category_name',
    'new_name',
  ]) {
    const val = payload[key];
    if (typeof val === 'string' && val.trim()) {
      return truncateTrashLabel(val.trim(), 80);
    }
  }
  for (const idKey of [
    'task_id',
    'note_id',
    'account_id',
    'liability_id',
    'medication_id',
    'budget_id',
    'transaction_id',
    'id',
  ]) {
    const formatted = formatIdTarget(payload[idKey]);
    if (formatted !== null) return truncateTrashLabel(formatted, 80);
  }
  return '';
}

function formatTrashTarget(call: PendingConfirmationCall, locale?: LocaleCode | null): string {
  const action = humanizeToolName(call.name, locale);
  const label = extractConfirmLabel(withoutConfirm(call.args));
  return label ? `${action}: ${label}` : action;
}

function formatTrashTargets(
  batch: readonly PendingConfirmationCall[],
  locale?: LocaleCode | null,
): string {
  const preview = batch.slice(0, 5).map((call) => formatTrashTarget(call, locale));
  const rest = batch.length - preview.length;
  return rest > 0 ? `${preview.join(', ')} (+${rest})` : preview.join(', ');
}

export function batchTrashConfirmationPrompt(
  batch: readonly PendingConfirmationCall[],
  locale?: LocaleCode | null,
): string {
  return t(locale, 'agent.confirm_batch_trash', {
    count: batch.length,
    targets: formatTrashTargets(batch, locale),
  });
}

export function nextTrashConfirmationPrompt(
  batch: readonly PendingConfirmationCall[],
  locale?: LocaleCode | null,
): string {
  return t(locale, 'agent.confirm_next_trash', {
    targets: formatTrashTargets(batch, locale),
  });
}

// ---------------------------------------------------------------------------
// Профиль пользователя
// ---------------------------------------------------------------------------

/**
 * Профиль для промпта: всё персональное приходит из БД, а не из кода
 * (ADR-002). `personaStyle` в схеме пользователя пока не хранится — его может
 * передать вызывающий код (`options.profile`); без него стиль не навязывается.
 */
export async function loadAgentProfile(userId: number, now: Date = new Date()): Promise<AgentProfile> {
  const [user, custom, skills, prefs] = await Promise.all([
    getUser(userId),
    getChapter(userId, CUSTOM_INSTRUCTIONS_SLUG),
    // Скиллы — часть профиля прогона, а не отдельный источник: включаются тем
    // же чтением один раз. Сбой загрузки не должен лишать пользователя ответа.
    listActiveSkills(userId).catch(() => []),
    loadUserPrefs(userId).catch((): UserPrefs => ({})),
  ]);

  const timezone = user?.timezone?.trim() || DEFAULT_TIMEZONE;
  const localDateStr = dateKey(now, timezone);

  const [todoTasks, doses] = await Promise.all([
    listTasks(userId, { status: 'todo', parentId: null, autoAdvance: false, limit: 500 }).catch(() => []),
    listDoses(userId, localDateStr).catch(() => []),
  ]);

  const { activeTodoCount, overdueTaskCount, missedMedsCount } = computeWorkloadMetrics(
    todoTasks,
    doses,
    timezone,
    now,
  );

  const parsedDirectives = splitDirectives(custom?.content ?? '');

  return {
    userName: user?.name ?? null,
    timezone,
    baseCurrency: user?.baseCurrency || DEFAULT_BASE_CURRENCY,
    locale: normalizeLocale(user?.language, getOverlay().manifest.defaultLocale),
    personaStyle: parsedDirectives.style || null,
    customInstructions: parsedDirectives.instructions || null,
    assistantName: prefs.assistantName ?? null,
    customPersonas: prefs.brain?.customPersonas ?? null,
    disabledBuiltinSkills: prefs.brain?.disabledBuiltinSkills ?? null,
    activeSkills: skills,
    lowStimulationMode: Boolean(user?.lowStimulationMode),
    overloadShieldEnabled: prefs.adhd?.overloadShield?.enabled,
    overdueTaskCount,
    activeTodoCount,
    missedMedsCount,
  };
}

// ---------------------------------------------------------------------------
// Разбор ответа модели
// ---------------------------------------------------------------------------

export interface ParsedAgentReply {
  kind: 'final' | 'action';
  /** Чистый текст финального ответа. */
  final: string | null;
  /** Рассуждение перед действием (для логов и graceful-ответа). */
  thought: string | null;
  action: { name: string; args: Record<string, unknown> } | null;
}

const FINAL_MARKER = /final\s*answer\s*[:：]/i;
const ACTION_MARKER = /(?:^|\n)[ \t>*#-]*action[ \t]*[:：][ \t]*([^\n]+)/i;
const ACTION_INPUT_MARKER = /action[ \t]*input[ \t]*[:：][ \t]*([\s\S]*)/i;
const THOUGHT_MARKER = /thought[ \t]*[:：][ \t]*/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Снимает markdown-обёртку и висячие маркеры протокола с финального текста. */
function cleanFinal(text: string): string {
  let value = text.trim();
  if (value.startsWith('```')) {
    value = value.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
  }
  return value;
}

/** Разбор `Action Input`: JSON, JSON внутри текста либо `{ input: raw }`. */
export function parseActionArgs(raw: string | null | undefined): Record<string, unknown> {
  const source = typeof raw === 'string' ? raw.trim() : '';
  if (!source) return {};

  const text = cleanFinal(source);
  const candidates = [text];
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1));

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (isRecord(parsed)) return parsed;
    } catch {
      // пробуем следующий вариант
    }
  }
  return { input: text };
}

/** Вытаскивает рассуждение: текст до маркера действия/ответа. */
function extractThought(text: string, markerIndex: number): string | null {
  const head = text.slice(0, markerIndex === -1 ? text.length : markerIndex).trim();
  if (!head) return null;
  const thoughtMatch = THOUGHT_MARKER.exec(head);
  const body = thoughtMatch ? head.slice(thoughtMatch.index + thoughtMatch[0].length) : head;
  const cleaned = cleanFinal(body);
  return cleaned || null;
}

/**
 * Разбирает ответ модели в терминах ReAct-протокола.
 *
 * Приоритет — `Final Answer`: модель иногда дописывает рассуждение с примером
 * `Action:` выше финала, и принимать пример за вызов нельзя. Дальше — `Action`
 * + `Action Input`. JSON-объект целиком (`{"action": …, "action_input": …}`)
 * тоже принимается: некоторые модели игнорируют текстовый протокол. Всё
 * остальное считается финальным ответом — молча ронять реплику нельзя.
 */
export function parseAgentReply(reply: string | null | undefined): ParsedAgentReply {
  const text = typeof reply === 'string' ? reply.trim() : '';
  if (!text) return { kind: 'final', final: '', thought: null, action: null };

  // 1. JSON-объект вместо протокола.
  if (text.startsWith('{') && text.endsWith('}')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (isRecord(parsed)) {
      const actionName =
        typeof parsed.action === 'string'
          ? parsed.action
          : typeof parsed.name === 'string'
            ? parsed.name
            : '';
      if (actionName.trim()) {
        const rawArgs = parsed.action_input ?? parsed.args ?? parsed.input;
        const args = isRecord(rawArgs) ? rawArgs : parseActionArgs(typeof rawArgs === 'string' ? rawArgs : '');
        return {
          kind: 'action',
          final: null,
          thought: typeof parsed.thought === 'string' ? cleanFinal(parsed.thought) : null,
          action: { name: actionName.trim(), args },
        };
      }
      const finalValue =
        parsed.final_answer ?? parsed.final ?? parsed.answer ?? parsed.response ?? parsed.text;
      if (typeof finalValue === 'string' && finalValue.trim()) {
        return {
          kind: 'final',
          final: cleanFinal(finalValue),
          thought: typeof parsed.thought === 'string' ? cleanFinal(parsed.thought) : null,
          action: null,
        };
      }
    }
  }

  // 2. Текстовый протокол: Final Answer важнее Action.
  const finalMatch = FINAL_MARKER.exec(text);
  if (finalMatch) {
    const markerIndex = finalMatch.index;
    const finalText = cleanFinal(text.slice(markerIndex + finalMatch[0].length));
    const before = text.slice(0, markerIndex);
    return {
      kind: 'final',
      final: finalText || cleanFinal(before),
      thought: extractThought(text, markerIndex),
      action: null,
    };
  }

  const actionMatch = ACTION_MARKER.exec(text);
  if (actionMatch) {
    const name = (actionMatch[1] ?? '').trim().replace(/^[`"']+|[`"']+$/g, '');
    const tail = text.slice(actionMatch.index + actionMatch[0].length);
    const inputMatch = ACTION_INPUT_MARKER.exec(tail);
    return {
      kind: 'action',
      final: null,
      thought: extractThought(text, actionMatch.index),
      action: { name, args: parseActionArgs(inputMatch?.[1] ?? '') },
    };
  }

  return { kind: 'final', final: cleanFinal(text), thought: null, action: null };
}

// ---------------------------------------------------------------------------
// Сериализация прогонов одного пользователя
// ---------------------------------------------------------------------------

/** Очередь прогонов по ключу (пользователь или пользователь:ветка): второй запрос ждёт первый (без таймеров). */
const userLocks = new Map<string, Promise<unknown>>();

async function withUserLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
  const previous = userLocks.get(lockKey) ?? Promise.resolve();
  const run = previous.then(task, task);
  const guard = run.then(
    () => undefined,
    () => undefined,
  );
  userLocks.set(lockKey, guard);
  void guard.then(() => {
    if (userLocks.get(lockKey) === guard) userLocks.delete(lockKey);
  });
  return run;
}

/** Ошибка похожа на испорченную историю (upstream: `INVALID_CHAT_HISTORY`, 400)? */
export function isRecoverableHistoryError(message: string): boolean {
  const text = String(message ?? '');
  if (!text) return false;
  return /INVALID_CHAT_HISTORY|invalid[_\s-]?chat[_\s-]?history|messages?\s+(?:must|should)|tool[_\s-]?(?:call|result)|400|bad request/i.test(
    text,
  );
}

// ---------------------------------------------------------------------------
// Прогон
// ---------------------------------------------------------------------------

function normalizeMaxSteps(value: number | undefined): number {
  const requested = Number.isFinite(value) ? Math.floor(value as number) : DEFAULT_MAX_STEPS;
  return Math.min(MAX_STEPS_CAP, Math.max(1, requested));
}

function assertUserId(userId: number): number {
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error(`agent.engine: invalid user_id "${String(userId)}"`);
  }
  return userId;
}

const TOPIC_DOMAIN_HINTS: Readonly<Record<ToolDomain, string>> = {
  tasks: 'задачи и напоминания',
  notes: 'заметки и инбокс',
  diary: 'дневник и запись рефлексии',
  triage: 'разбор и приоритизация задач',
  finance:
    'счета (создание, изменение, удаление, установка баланса), траты, доходы, переводы, обмены, курсы валют, бюджет, анализ трат, обязательства (добавить, изменить, удалить, привязать), отмена и сброс операций',
  medications: 'аптечка и приём лекарств',
  runway: 'прогноз финансового запаса',
  trash: 'корзина и восстановление',
  system_docs: 'документация системы',
  reasoning: 'сводка жизни, редактирование директив, черновик скилла, журнал ходов',
  config:
    'настройки бота, рутины, пресеты, правила, персоны, активация скиллов, категории, документация, бэклог, сброс сессии',
};

function toProviderToolSpec(tool: Tool): ProviderToolSpec {
  // Без схемы инструмент остаётся вызываемым: пустой объект валиден.
  const parameters = tool.schema ?? { type: 'object', properties: {} };
  if (!requiresConfirmation(tool.effect) && typeof tool.confirmWhen !== 'function') {
    return { name: tool.name, description: tool.description, parameters };
  }
  // Тулза с необратимым/массовым/условным эффектом получает поле подтверждения в
  // самой схеме, чтобы модель видела требование, а не узнавала о нём из
  // ошибки. Уже объявленное бизнес-правило тулзы не перезаписывается.
  const properties = isRecord(parameters.properties) ? parameters.properties : {};
  return {
    name: tool.name,
    description: tool.description,
    parameters: {
      ...parameters,
      properties: {
        ...properties,
        confirm: properties.confirm ?? { type: 'boolean', description: CONFIRM_ARG_DESCRIPTION },
      },
    },
  };
}

export interface TopicToolSurface {
  initialTools: Tool[];
  hiddenDomains: ToolDomain[];
  hiddenByDomain: Map<ToolDomain, Tool[]>;
}

/**
 * Формирует стабильный базовый срез тулз для ветки или General
 * (строго в каноническом порядке `allowedTools` / `agentTools`) и карту
 * скрытых доменов для ленивой догрузки через `load_tool_domain`.
 */
export function buildTopicToolSurface(
  allowedTools: readonly Tool[],
  profile: ToolSurfaceProfile,
): TopicToolSurface {
  const initialNames = new Set<string>(profile.extraToolNames ?? []);
  for (const domain of profile.toolDomains) {
    const group = TOOL_GROUPS[domain as ToolDomain];
    if (!group) continue;
    for (const tool of group) initialNames.add(tool.name);
  }

  const initialTools = allowedTools.filter((tool) => initialNames.has(tool.name));
  const initialSet = new Set(initialTools.map((tool) => tool.name));
  const hiddenByDomain = new Map<ToolDomain, Tool[]>();

  for (const domain of Object.keys(TOOL_GROUPS) as ToolDomain[]) {
    const domainNames = new Set(TOOL_GROUPS[domain].map((tool) => tool.name));
    const hiddenInDomain = allowedTools.filter(
      (tool) => domainNames.has(tool.name) && !initialSet.has(tool.name),
    );
    if (hiddenInDomain.length > 0) {
      hiddenByDomain.set(domain, hiddenInDomain);
    }
  }

  return {
    initialTools,
    hiddenDomains: Array.from(hiddenByDomain.keys()),
    hiddenByDomain,
  };
}

/**
 * Извлекает домены, успешно подключённые через `load_tool_domain` в живой
 * истории треда, в хронологическом порядке первого успешного вызова.
 * Неуспешные или неподтверждённые наблюдения пропускаются (fail-closed).
 */
export function extractLoadedDomainsFromThread(thread: readonly AgentMessage[]): ToolDomain[] {
  const seen = new Set<ToolDomain>();
  const result: ToolDomain[] = [];

  for (let i = 0; i < thread.length; i += 1) {
    const msg = thread[i]!;
    if (msg.role !== 'assistant') continue;
    const calls = toolCallsOf(msg);
    if (calls.length === 0) continue;

    const okByCallId = new Map<string, boolean>();
    for (let j = i + 1; j < thread.length; j += 1) {
      const obs = toolResultOf(thread[j]!);
      if (!obs) break;
      okByCallId.set(obs.id, obs.ok);
    }

    for (const call of calls) {
      if (call.name !== LOAD_TOOL_DOMAIN_NAME) continue;
      if (okByCallId.get(call.id) !== true) continue;
      const domain = String(call.args?.domain ?? '').trim().toLowerCase() as ToolDomain;
      if (!Object.hasOwn(TOOL_GROUPS, domain) || seen.has(domain)) continue;
      seen.add(domain);
      result.push(domain);
    }
  }

  return result;
}

interface LoadToolDomainController {
  tool: Tool;
  activateDomain: (domain: ToolDomain) => Tool[];
}

function createLoadToolDomainController(
  surface: TopicToolSurface,
  tools: Tool[],
  toolSpecs: ProviderToolSpec[],
  readOnly: boolean,
): LoadToolDomainController {
  const loadedDomains = new Set<ToolDomain>();
  const domainSummary = surface.hiddenDomains
    .map((domain) => `${domain} (${TOPIC_DOMAIN_HINTS[domain]})`)
    .join('; ');

  const activateDomain = (domain: ToolDomain): Tool[] => {
    if (!surface.hiddenByDomain.has(domain) || loadedDomains.has(domain)) {
      return [];
    }
    loadedDomains.add(domain);
    const existingNames = new Set(tools.map((t) => t.name));
    const candidates = surface.hiddenByDomain.get(domain) ?? [];
    const added: Tool[] = [];
    for (const candidate of candidates) {
      if (readOnly && candidate.effect.kind !== 'read') continue;
      if (existingNames.has(candidate.name)) continue;
      existingNames.add(candidate.name);
      tools.push(candidate);
      toolSpecs.push(toProviderToolSpec(candidate));
      added.push(candidate);
    }
    return added;
  };

  const tool: Tool = {
    name: LOAD_TOOL_DOMAIN_NAME,
    description:
      'Подключает дополнительные инструменты раздела на текущий диалог, если нужной функции нет в текущем списке. ' +
      'Сначала вызови эту функцию с нужным domain, затем сразу вызови открывшийся инструмент на следующем шаге. ' +
      'Никогда не упоминай это внутреннее имя в ответе пользователю.',
    effect: { kind: 'read' },
    schema: {
      type: 'object',
      properties: {
        domain: {
          type: 'string',
          enum: [...surface.hiddenDomains],
          description: `Раздел инструментов: ${domainSummary}`,
        },
      },
      required: ['domain'],
    },
    run(args) {
      const domain = String(args.domain ?? '').trim().toLowerCase() as ToolDomain;
      if (!surface.hiddenByDomain.has(domain)) {
        if (Object.hasOwn(TOOL_GROUPS, domain)) {
          return {
            ok: true,
            content: `Инструменты раздела «${domain}» уже доступны в текущем списке.`,
          };
        }
        return {
          ok: false,
          content: `Неизвестный раздел инструментов: «${String(args.domain ?? '')}». Доступные разделы: ${surface.hiddenDomains.join(', ')}.`,
        };
      }

      if (loadedDomains.has(domain)) {
        const already = (surface.hiddenByDomain.get(domain) ?? []).map((t) => t.name);
        return {
          ok: true,
          content: `Раздел «${domain}» уже подключён (${already.join(', ') || '—'}).`,
          data: { domain, added: [] },
        };
      }

      const added = activateDomain(domain);
      return {
        ok: true,
        content:
          added.length > 0
            ? `Подключены инструменты раздела «${domain}»: ${added.map((t) => t.name).join(', ')}. Вызови нужный инструмент следующим шагом.`
            : `Все доступные инструменты раздела «${domain}» уже подключены.`,
        data: { domain, added: added.map((t) => t.name) },
      };
    },
  };

  return { tool, activateDomain };
}

/** Ответ, когда шаги кончились: отдаём последнее наблюдение/мысль, а не ошибку. */
function stepLimitReply(steps: readonly AgentStep[]): string {
  const lastObservation = [...steps].reverse().find((step) => step.observation)?.observation;
  const lastThought = [...steps].reverse().find((step) => step.thought)?.thought;
  const detail = lastObservation
    ? `Последнее, что удалось выяснить: ${lastObservation}`
    : lastThought
      ? `Последнее рассуждение: ${lastThought}`
      : '';
  const base = `Действие оказалось слишком длинным — я остановился на лимите шагов и не довёл его до конца.`;
  return detail ? `${base}\n\n${detail}` : base;
}

/**
 * Ответ, когда ход уперся в мягкий дедлайн: честно про сделанное и собранное.
 *
 * Детерминированный и короткий — его надо успеть отправить до того, как
 * платформа убьёт изолят. Поэтому причиной остановки остаётся `step_limit`,
 * а не `llm_error`: модели на этом пути уже не было.
 *
 * Выполненные изменения данных перечисляются отдельно и никогда не выдаются за
 * «собранное»: инцидент 22.11.2026 показал пользователю удаление заметки в
 * строке «Успел собрать вот это», без перечня и без намёка на откат. Данные для
 * честного перечня уже лежат в `steps`, сети и модели здесь нет.
 */
const SINGLE_WRITE_DEADLINE_LIMIT = 1000;
const MULTI_WRITE_DEADLINE_LIMIT = 120;

function truncateByWholeLines(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const lines = text.split('\n');
  const kept: string[] = [];
  let length = 0;
  const ellipsis = '\n…';
  const budget = Math.max(1, maxChars - ellipsis.length);
  for (const line of lines) {
    const nextLen = kept.length === 0 ? line.length : length + 1 + line.length;
    if (nextLen > budget) break;
    kept.push(line);
    length = nextLen;
  }
  if (kept.length === 0) {
    return truncate(lines[0] ?? text, maxChars);
  }
  return `${kept.join('\n')}${ellipsis}`;
}

async function recordAgentJournal(params: {
  userId: number;
  skipJournal: boolean;
  userText: string;
  reply: string;
  stopReason: AgentStopReason;
  threadId: number | null;
  stepsCount: number;
}): Promise<void> {
  if (
    params.skipJournal ||
    !params.userText ||
    params.stopReason === 'llm_error' ||
    params.stopReason === 'empty_reply'
  ) {
    return;
  }
  const baseMeta: Record<string, unknown> = {
    source: 'agent',
    ...(params.threadId !== null ? { threadId: params.threadId } : {}),
  };
  await recordTurnJournal({
    userId: params.userId,
    userText: params.userText,
    replyText: params.reply,
    userMeta: baseMeta,
    replyMeta: {
      ...baseMeta,
      stopReason: params.stopReason,
      ...(params.stepsCount > 0 ? { stepsCount: params.stepsCount } : {}),
    },
  });
}

function deadlineReply(
  steps: readonly AgentStep[],
  tools: readonly Tool[],
  locale?: LocaleCode | null,
): string {
  const base = t(locale, 'agent.deadline_base');

  const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
  const executed = steps.filter((step) => step.action !== null && step.ok === true);
  const writes = executed.filter((step) => {
    const tool = step.action ? toolsByName.get(step.action.name) : undefined;
    return tool !== undefined && !isToolCallReadOnly(tool, step.action?.args ?? {});
  });
  const tail = t(locale, writes.length > 0 ? 'agent.deadline_tail' : 'agent.deadline_read_tail');

  const parts: string[] = [base];

  if (writes.length > 0) {
    if (writes.length === 1) {
      const step = writes[0]!;
      const fallback = step.action ? humanizeToolName(step.action.name, locale) : '';
      const raw = (step.observation ?? fallback).trim();
      const body = raw.includes('\n')
        ? truncateByWholeLines(raw, SINGLE_WRITE_DEADLINE_LIMIT)
        : `• ${truncate(raw, SINGLE_WRITE_DEADLINE_LIMIT)}`;
      parts.push(`${t(locale, 'agent.deadline_done_header')}\n${body}`);
    } else {
      const shown = writes
        .slice(0, 3)
        .map((step) => {
          const fallback = step.action ? humanizeToolName(step.action.name, locale) : '';
          return `• ${truncate((step.observation ?? fallback).trim(), MULTI_WRITE_DEADLINE_LIMIT)}`;
        });
      parts.push(`${t(locale, 'agent.deadline_done_header')}\n${shown.join('\n')}`);
      if (writes.length > shown.length) {
        parts.push(t(locale, 'agent.deadline_more', { count: writes.length - shown.length }));
      }
    }

    const effects = writes
      .map((step) => (step.action ? toolsByName.get(step.action.name)?.effect : undefined))
      .filter((effect): effect is NonNullable<typeof effect> => effect !== undefined);
    if (effects.some((effect) => effect.kind === 'destroy' && effect.recovery === 'trash')) {
      parts.push(t(locale, 'agent.deadline_trash_hint'));
    }
    if (
      effects.some(
        (effect) => effect.kind === 'destroy' && effect.recovery === undefined && effect.bulk !== true,
      )
    ) {
      parts.push(t(locale, 'agent.deadline_irreversible_hint'));
    }
  } else {
    const lastObservation = [...steps].reverse().find((step) => step.observation)?.observation;
    const gathered = lastObservation ? truncate(lastObservation.trim(), 400).trim() : '';
    if (gathered) {
      parts.push(`${t(locale, 'agent.deadline_gathered_header')}\n${gathered}`);
    }
  }

  parts.push(tail);
  return parts.join('\n\n');
}

/** Детерминированная каноническая сериализация JSON (устойчива к порядку ключей). */
function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

/** Подпись одного хода вызовов инструментов для обнаружения зацикливания. */
function turnCallSignature(
  calls: ReadonlyArray<{ name: string; args?: Record<string, unknown> }>,
): string {
  return calls.map((call) => `${call.name}:${canonicalJson(call.args ?? {})}`).join('|');
}

/** История для финального хода синтеза без `tools`: текстовые наблюдения вместо `tool_calls`. */
function toSynthesisMessages(messages: readonly AgentMessage[]): ChatMessage[] {
  const normalized = messages.map((message) => {
    if (message.role !== 'assistant' || message.content.trim()) return message;
    const calls = toolCallsOf(message);
    if (calls.length === 0) return message;
    const summary = calls
      .map((call) => `Вызов ${call.name}(${canonicalJson(call.args ?? {})})`)
      .join('\n');
    return { ...message, content: summary };
  });
  return toChatMessages(normalized);
}

function toolObservation(
  outcome: ToolOutcome,
  name: string,
): { content: string; ok: boolean } {
  const content = typeof outcome.content === 'string' && outcome.content.trim()
    ? outcome.content.trim()
    : outcome.ok
      ? 'Готово.'
      : `Инструмент «${name}» не вернул результата.`;
  return { content, ok: outcome.ok !== false };
}

function isTruncatedFinishReason(reason: string | null | undefined): boolean {
  const normalized = typeof reason === 'string' ? reason.trim().toLowerCase() : '';
  return normalized === 'length' || normalized === 'max_tokens';
}

/** Склеивает оборванную первую часть ответа с продолжением без дублей и лишних пробелов. */
export function joinContinuation(head: string, tail: string): string {
  const left = head;
  const right = tail.trimEnd();
  if (!right) return left;
  if (!left) return right.trimStart();
  if (/^[\s.,!?;:»)"'\]—–-]/.test(right)) return `${left}${right}`;
  if (
    /[«(["'—–-]$/.test(left) ||
    (/[\p{L}\p{N}]$/u.test(left) && /^[\p{Ll}\p{N}]/u.test(right))
  ) {
    return `${left}${right}`;
  }
  return `${left} ${right}`;
}

/** Приводит ответ модели к `{ content, toolCalls, finishReason }`; строка — старый контракт. */
function normalizeChatReply(reply: AgentChatResult): AgentChatReply {
  if (typeof reply === 'string') return { content: reply, toolCalls: [], finishReason: null };
  return {
    content: typeof reply?.content === 'string' ? reply.content : '',
    toolCalls: Array.isArray(reply?.toolCalls) ? reply.toolCalls : [],
    finishReason: typeof reply?.finishReason === 'string' ? reply.finishReason : null,
  };
}

/** Инструмент с эффектом, требующим подтверждения, без явного `confirm: true` не выполняется. */
function needsConfirmation(tool: Tool | null, args: Record<string, unknown>): boolean {
  if (!tool) return false;
  if (args.confirm === true) return false;
  if (requiresConfirmation(tool.effect)) return true;
  return typeof tool.confirmWhen === 'function' && tool.confirmWhen(args);
}

/** Сколько прошло с прошлого хода; `null` — отметки нет или она битая. */
function idleSince(lastTurnAt: string | null, nowMs: number): number | null {
  if (!lastTurnAt) return null;
  const parsed = Date.parse(lastTurnAt);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, nowMs - parsed);
}

/** Аргументы подтверждения без самого `confirm`: ровно их видел владелец в вопросе. */
function withoutConfirm(args: Record<string, unknown>): Record<string, unknown> {
  const payload = { ...args };
  delete payload.confirm;
  return payload;
}

/**
 * Хвост треда ждёт ответа на вопрос подтверждения: вопрос в `meta` без финала
 * после него. Нужен, когда право на исполнение уже протухло и
 * `readAgentTurnState` честно отдаёт `null`: вопрос остался, но «да» на него
 * больше не разрешение, и модель эту сцену видеть не должна.
 */
function threadAwaitsConfirm(messages: readonly AgentMessage[]): boolean {
  const closed = dropUnfinishedTail(messages);
  if (closed.length >= messages.length) return false;
  return messages
    .slice(closed.length)
    .some((message) => typeof message.meta?.[CONFIRM_PROMPT_KEY] === 'string');
}

/** Инструменты без побочных эффектов: смежные вызовы в одном ходе безопасны для Promise.all. */
export const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'list_tasks',
  'search_notes',
  'get_inbox_digest',
  'read_daily_diary',
  'triage_tasks',
  'query_spending',
  'can_i_afford',
  'get_fin_balances',
  'get_budget_plan',
  'get_fx_rates',
  'get_liabilities',
  'list_transactions',
  'get_medications_today',
  'get_runway_forecast',
  'view_trash',
  'consult_system_docs',
  'synthesize_life_context',
  'get_custom_directives',
  'read_turn_log',
  'list_skills',
  'read_skill',
  'get_settings',
]);

/** Имя модели из ответа: строковый контракт модель не называет. */
function answeredModel(raw: AgentChatResult): string | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const model = raw.model;
  return typeof model === 'string' && model.trim() ? model.trim() : null;
}

function isParallelSafeReadCall(call: ThreadToolCall, tools: readonly Tool[]): boolean {
  const validName = normalizeToolName(call.name);
  if (!validName || validName === LOAD_TOOL_DOMAIN_NAME) return false;
  const target = tools.find((t) => t.name === validName) ?? null;
  if (!target || needsConfirmation(target, call.args ?? {})) return false;
  return READ_ONLY_TOOL_NAMES.has(validName) || isToolCallReadOnly(target, call.args ?? {});
}

const BACKGROUND_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
  'manage_routines',
  'reset_or_rollback_settings',
]);

/**
 * Полный прогон агента: реплика пользователя → ответ.
 *
 * Никогда не бросает на ошибках модели (они превращаются в `stopReason`), но
 * бросает на невалидном `userId` — это ошибка программиста, а не пользователя.
 */
export async function runAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const userId = assertUserId(options.userId);
  const text = typeof options.text === 'string' ? options.text.trim() : '';
  const now = options.now ?? new Date();
  const chatFn = options.chatFn ?? defaultChat;
  const isBackground = options.background === true;
  const skipJournal = isBackground || options.skipJournal === true;
  const effectiveThreadId = isBackground ? null : normalizeTopicThreadId(options.threadId);
  const store = isBackground
    ? null
    : options.store === undefined
      ? createTopicThreadStore(effectiveThreadId)
      : options.store === null
        ? null
        : options.store;
  const clock = options.clock ?? (() => Date.now());
  const startedAt = clock();
  const turnBudgetMs =
    typeof options.turnBudgetMs === 'number' && Number.isFinite(options.turnBudgetMs)
      ? Math.max(0, Math.floor(options.turnBudgetMs))
      : TURN_BUDGET_MS;
  const unlimited = turnBudgetMs <= 0;
  const lockKey = effectiveThreadId !== null ? `${userId}:t${effectiveThreadId}` : String(userId);

  return withUserLock(lockKey, async () => {
    const [profile, userPrefs, dbUser] = await Promise.all([
      options.profile ? Promise.resolve(options.profile) : loadAgentProfile(userId, now),
      loadUserPrefs(userId).catch((): UserPrefs => ({})),
      getUser(userId).catch(() => null),
    ]);
    const maxSteps = normalizeMaxSteps(
      options.maxSteps ?? (typeof userPrefs.ai?.maxSteps === 'number' ? userPrefs.ai.maxSteps : undefined),
    );
    const effectiveProvider = options.provider ?? dbUser?.modelProvider ?? undefined;
    const effectiveModel =
      typeof userPrefs.ai?.preferredModel === 'string' && userPrefs.ai.preferredModel.trim()
        ? userPrefs.ai.preferredModel.trim()
        : undefined;
    const effectiveTemperature =
      typeof options.temperature === 'number' && Number.isFinite(options.temperature)
        ? options.temperature
        : typeof userPrefs.ai?.temperature === 'number' && Number.isFinite(userPrefs.ai.temperature)
          ? userPrefs.ai.temperature
          : undefined;
    const effectiveTopicRole: TopicRole | null = isBackground
      ? null
      : options.topicRole !== undefined
        ? (options.topicRole ?? null)
        : effectiveThreadId !== null
          ? resolveTopicRole(userPrefs, effectiveThreadId)
          : null;
    const topicProfile = effectiveTopicRole ? resolveTopicProfile(effectiveTopicRole) : null;
    const topicDirective = topicProfile
      ? topicProfile.directiveByLocale[normalizeLocale(profile.locale, 'ru')]
      : null;
    // Профиль заморожен на прогон: внутри цикла он не перечитывается, поэтому
    // включение скилла посреди прогона видно только следующему прогону.
    const appliedSkills = [...(profile.activeSkills ?? [])];
    const resolvedMode: AgentMode =
      options.mode && options.mode !== 'auto'
        ? options.mode
        : topicProfile
          ? topicProfile.mode
          : detectMode(text);
    const readOnly = options.toolAccess === 'read-only' || topicProfile?.toolAccess === 'read-only';
    const declaredTools = options.tools ?? listTools();
    // Read-only ход: право на запись отнимается физически — write-тулз нет ни в
    // спеках модели, ни в диспетчере вызовов, поэтому «незапрошенный» write
    // невозможен даже при ошибке модели.
    // Фоновый режим дополнительно вырезает любые `destroy`-тулзы и самоизменение рутин/сбросы.
    const filteredByAccess = readOnly
      ? declaredTools.filter((tool) => tool.effect.kind === 'read')
      : declaredTools;
    const allowedTools = isBackground
      ? filteredByAccess.filter(
          (tool) => tool.effect.kind !== 'destroy' && !BACKGROUND_FORBIDDEN_TOOLS.has(tool.name),
        )
      : filteredByAccess;
    const ctx: ToolContext = {
      userId,
      timezone: profile.timezone?.trim() || DEFAULT_TIMEZONE,
      baseCurrency: profile.baseCurrency || DEFAULT_BASE_CURRENCY,
      now,
    };

    let stored = store ? sanitizeThread(await store.load(userId)) : [];
    // Состояние прошлого хода: когда он закончился и ждёт ли ответа действие.
    // В фоновом режиме интерактивный тред и подтверждения не затрагиваются.
    const turnState = isBackground
      ? { lastTurnAt: null, confirmation: null }
      : await readAgentTurnState(userId, clock(), effectiveThreadId);
    const idleMs = idleSince(turnState.lastTurnAt, clock());
    const staleThread = idleMs !== null && idleMs >= THREAD_STALE_AFTER_MS;
    if (staleThread) {
      // Час без хода: просьба, наблюдения и вопрос подтверждения часовой
      // давности не наследуются — иначе «мне скучно» поднимает старое удаление,
      // которого владелец уже не помнит.
      stored = dropUnfinishedTail(stored);
    }
    // «Да» исполняет движок, а не модель, — но только если тулза всё ещё есть в
    // текущем списке и всё ещё требует подтверждения (или это отложенный батч
    // удаления в корзину). Иначе право сгорает: тред мог переехать в другой
    // тулсет (read-only ход, удалённая тулза).
    const rawConfirmation = turnState.confirmation;
    const rawBatch =
      rawConfirmation?.batch && rawConfirmation.batch.length > 0 ? rawConfirmation.batch : null;
    const validatedBatch = rawBatch
      ? rawBatch.map((item): PendingConfirmationCall | null => {
          const tool =
            allowedTools.find((candidate) => candidate.name === normalizeToolName(item.name)) ?? null;
          if (!tool) return null;
          const cleanArgs = withoutConfirm(item.args);
          if (!needsConfirmation(tool, cleanArgs) && !isTrashDestroy(tool)) return null;
          return { name: tool.name, args: cleanArgs };
        })
      : null;
    const validBatch =
      validatedBatch && validatedBatch.every((item): item is PendingConfirmationCall => item !== null)
        ? validatedBatch
        : null;
    const confirmationTool =
      rawConfirmation && !rawBatch
        ? (allowedTools.find((tool) => tool.name === normalizeToolName(rawConfirmation.name)) ?? null)
        : null;
    const pendingConfirm =
      !isBackground &&
      rawConfirmation &&
      !staleThread &&
      isAffirmativeReply(text) &&
      (rawBatch
        ? validBatch !== null
        : Boolean(
            confirmationTool &&
              needsConfirmation(confirmationTool, withoutConfirm(rawConfirmation.args)),
          ))
        ? rawBatch && validBatch
          ? { name: validBatch[0]!.name, args: validBatch[0]!.args, batch: validBatch }
          : { name: confirmationTool!.name, args: withoutConfirm(rawConfirmation.args) }
        : null;
    /** Просроченное (или потерявшее право) подтверждение встретило «да». */
    let staleYes = false;
    // Право может протухнуть до того, как о нём прочитают: `kv` тогда отдаёт
    // `null`, а вопрос остался в треде — «да» на него всё равно не разрешение.
    const awaitingConfirm =
      !isBackground && (turnState.confirmation !== null || threadAwaitsConfirm(stored));
    if (awaitingConfirm) {
      // Ждущий вопрос — не закрытая просьба: в историю он не идёт никогда, ни
      // при живом подтверждении, ни когда права на исполнение уже нет.
      stored = dropUnfinishedTail(stored);
      if (!pendingConfirm && text) {
        // Любая другая реплика — владелец занят другим: право на исполнение
        // сгорает, и «вспомнить» его моделью больше нельзя.
        await patchAgentTurnState(userId, { confirmation: null }, clock(), effectiveThreadId);
        // «Да» после TTL модель не исполняет: висячая сцена с вызовом ей не
        // отдаётся, иначе она сама повторит тулзу с `confirm: true`.
        staleYes = isAffirmativeReply(text);
      }
    }
    if (!text) {
      return {
        reply: '',
        mode: resolvedMode,
        steps: [],
        stopReason: 'empty_reply',
        thread: stored,
        appliedSkillIds: [],
      };
    }

    if (staleYes) {
      // Детерминированный отказ: право истекло, и «да» больше не разрешение.
      // Модель здесь не зовётся — иначе она восстановит вызов из треда сама.
      const reply = t(profile.locale, 'agent.confirm_expired');
      const thread = sanitizeThread(
        [
          ...stored,
          { role: 'user', content: text },
          { role: 'assistant', content: reply },
        ],
        { compactOldToolResults: true },
      );
      if (store) {
        try {
          await store.save(userId, thread);
        } catch {
          // сбой записи не должен отнимать у пользователя готовый ответ
        }
      }
      await patchAgentTurnState(
        userId,
        { lastTurnAt: new Date(clock()).toISOString() },
        clock(),
        effectiveThreadId,
      );
      await recordAgentJournal({
        userId,
        skipJournal,
        userText: text,
        reply,
        stopReason: 'step_limit',
        threadId: effectiveThreadId,
        stepsCount: 0,
      });
      return {
        reply,
        mode: resolvedMode,
        steps: [],
        stopReason: 'step_limit',
        thread,
        appliedSkillIds: [],
      };
    }

    const tools: Tool[] = [];
    const toolSpecs: ProviderToolSpec[] = [];
    let loadDomainTool: Tool | null = null;
    if (options.tools === undefined && !isBackground) {
      const surfaceProfile: ToolSurfaceProfile = topicProfile ?? GENERAL_TOOL_SURFACE;
      const surface = buildTopicToolSurface(allowedTools, surfaceProfile);
      tools.push(...surface.initialTools);
      toolSpecs.push(...surface.initialTools.map(toProviderToolSpec));
      if (surface.hiddenDomains.length > 0) {
        const controller = createLoadToolDomainController(surface, tools, toolSpecs, readOnly);
        loadDomainTool = controller.tool;
        tools.push(loadDomainTool);
        toolSpecs.push(toProviderToolSpec(loadDomainTool));
        if (!staleThread) {
          for (const domain of extractLoadedDomainsFromThread(stored)) {
            controller.activateDomain(domain);
          }
        }
      }
    } else {
      tools.push(...allowedTools);
      toolSpecs.push(...allowedTools.map(toProviderToolSpec));
    }
    const allKnownTools: readonly Tool[] = loadDomainTool
      ? [...allowedTools, loadDomainTool]
      : allowedTools;

    let working: AgentMessage[] = [...stored, { role: 'user', content: text }];
    const executiveOverload = evaluateExecutiveOverload({
      lowStimulationMode: Boolean(profile.lowStimulationMode || topicProfile?.lowStimulationMode),
      timezone: profile.timezone?.trim() || DEFAULT_TIMEZONE,
      now,
      overdueTaskCount: profile.overdueTaskCount,
      activeTodoCount: profile.activeTodoCount,
      missedMedsCount: profile.missedMedsCount,
      userText: text,
      thresholds: userPrefs.adhd?.overloadShield,
    });
    const steps: AgentStep[] = [];
    let reply = '';
    let stopReason: AgentStopReason = 'step_limit';
    let healed = false;
    let iteration = 0;
    let totalToolCalls = 0;
    let trashDestroyCount = 0;
    let lastTurnSignature: string | null = null;
    let consecutiveSameTurn = 0;
    let pendingConfirmation: {
      name: string;
      args: Record<string, unknown>;
      batch?: readonly PendingConfirmationCall[];
      isNextTrash?: boolean;
    } | null = null;
    /** Хвост причины отказа модели — уходит в журнал вместе с `llm_error`. */
    let llmErrorDetail: string | null = null;
    /** Дедлайн уже сработал: синтез и инструменты после него не зовутся. */
    let deadlineHit = false;
    /** Почему сработал дедлайн: бюджет до вызова модели или пропущенные инструменты. */
    let deadlineCause: TurnDeadlineCause | null = null;
    /** Сколько длился самый долгий tool-шаг модели (thinking+tools), мс. */
    let slowestToolCallMs = 0;
    /** Сколько длился самый долгий чисто текстовый вызов модели, мс. */
    let slowestTextCallMs = 0;
    /** Сколько вызовов модели ход уже сделал: у первого ограничения нет. */
    let modelCallsStarted = 0;
    /** Сколько ход уже идёт. */
    const elapsedMs = (): number => clock() - startedAt;

    /**
     * Крошка хода в `kv`: где именно умер медленный ход. Пишет движок, индикатор
     * дописывает `handlers/progress.ts`. В фоне не затираем интерактивную крошку.
     */
    const traceTurn = async (patch: TurnTracePatch): Promise<void> => {
      if (!isBackground) await patchTurnTrace(userId, patch);
    };
    if (!isBackground) await startTurnTrace(userId);
    /**
     * Бюджет исчерпан с учётом резерва на конец хода: инструменты уже не зовём,
     * ответ собираем и отправляем тем временем, которое осталось окна платформы.
     */
    const pastDeadline = (): boolean =>
      !unlimited && elapsedMs() + REPLY_RESERVE_MS >= turnBudgetMs;
    /**
     * Есть ли смысл начинать ещё один вызов модели: он не должен вывести ход за
     * бюджет вместе с резервом на отправку. Ориентир — самый долгий вызов этого
     * типа (tool-шаг или текстовый), но не меньше `MODEL_CALL_FLOOR_MS`.
     *
     * Первый вызов — исключение: без него хода нет, а бюджет мог съесть не он,
     * а ожидание в очереди лока (`withUserLock`). Такой ход хотя бы попробует
     * ответить по существу, если до дедлайна ещё есть время.
     */
    const modelCallFitsBudget = (): boolean =>
      unlimited ||
      (modelCallsStarted === 0 && !pastDeadline()) ||
      elapsedMs() +
        Math.max(toolSpecs.length > 0 ? slowestToolCallMs : slowestTextCallMs, MODEL_CALL_FLOOR_MS) +
        REPLY_RESERVE_MS <=
        turnBudgetMs;
    /** Запас для чисто текстового шага без tools (синтез / добор обрыва). */
    const textCallFitsBudget = (): boolean =>
      unlimited ||
      elapsedMs() + Math.max(slowestTextCallMs, MODEL_CALL_FLOOR_MS) + REPLY_RESERVE_MS <=
        turnBudgetMs;
    /** Неожиданные отказы инструментов: имя тулзы = часть сигнатуры. */
    const unexpectedTools = new Set<string>();

    /**
     * Стадия прогона наружу: ошибки индикации не рвут ход.
     * `true` — индикатор ответил, что строка прогресса открыта.
     */
    const notifyProgress = async (event: AgentProgressEvent): Promise<boolean> => {
      if (!options.onProgress) return false;
      try {
        return (await options.onProgress(event)) === true;
      } catch {
        // индикация — украшение, а не часть прогона
        return false;
      }
    };

    /**
     * Граница «модель вернулась»: открытую строку индикатор продлевает правкой
     * или «печатает…» (`handlers/progress.ts`), и без этой метки строка,
     * открытая заранее — по медленной истории ходов или на тяжёлом инструменте,
     * — висела бы без продления весь остаток хода. Ход без строки лишних
     * стадий не получает: быстрый вызов остаётся прежним потоком событий.
     */
    const extendIfVisible = async (step: number, indicatorOpen: boolean): Promise<void> => {
      if (!indicatorOpen && elapsedMs() < PROGRESS_SHOW_AFTER_MS) return;
      await notifyProgress({ stage: 'model', step });
    };

    if (pendingConfirm) {
      // «Да» исполняет движок: ровно тот вызов (или batch вызовов), который видел
      // владелец. Модель к решению не допускается — иначе она может подменить
      // инструмент или аргументы, а «да» относится к показанному вопросу.
      // Парность вызова и наблюдения сохраняется, поэтому `sanitizeThread` её
      // не «починит» синтезированным успехом.
      const replayItems: readonly PendingConfirmationCall[] =
        pendingConfirm.batch && pendingConfirm.batch.length > 0
          ? pendingConfirm.batch
          : [{ name: pendingConfirm.name, args: pendingConfirm.args }];
      const replayBaseId = `call_confirm_${clock()}`;
      const replayCalls: ThreadToolCall[] = replayItems.map((item, idx) => ({
        id: replayItems.length === 1 ? replayBaseId : `${replayBaseId}_${idx + 1}`,
        name: item.name,
        args: { ...item.args, confirm: true },
      }));
      working.push({ role: 'assistant', content: '', meta: toolCallsMeta(replayCalls) });
      let allReplayOk = true;
      for (const call of replayCalls) {
        const args = call.args ?? {};
        await notifyProgress({ stage: 'tool', step: 1, tool: call.name });
        await traceTurn({ stage: 'tool', tool: call.name });
        const outcome = await runTool(call.name, args, ctx, allowedTools);
        const replayedTool = allowedTools.find((tool) => tool.name === call.name) ?? null;
        if (outcome.ok && isTrashDestroy(replayedTool)) {
          trashDestroyCount += 1;
        }
        if (!outcome.ok) allReplayOk = false;
        if (outcome.unexpected === true) unexpectedTools.add(call.name);
        const observation = toolObservation(outcome, call.name);
        working.push({
          role: 'user',
          content: observation.content,
          meta: observationMeta({ id: call.id, name: call.name, ok: observation.ok }),
        });
        steps.push({
          index: steps.length,
          thought: null,
          action: { name: call.name, args },
          observation: observation.content,
          ok: observation.ok,
          data: outcome.data,
        });
        totalToolCalls += 1;
      }
      if (allReplayOk) {
        // Подпись хода: повтор того же вызова моделью ниже считается повтором,
        // а не первым вызовом, и вторая исполненная тулза невозможна.
        lastTurnSignature = turnCallSignature(
          replayCalls.map((call) => ({ name: call.name, args: call.args ?? {} })),
        );
        consecutiveSameTurn = 1;
      }
      // Подтверждение одноразовое: исполненное или отказавшее — оно больше не
      // ждёт ответа. Дальше модель видит результат и отвечает словами.
      await patchAgentTurnState(userId, { confirmation: null }, clock(), effectiveThreadId);
    }

    const registerTurnSignature = (
      calls: ReadonlyArray<{ name: string; args?: Record<string, unknown> }>,
    ): boolean => {
      const signature = turnCallSignature(calls);
      consecutiveSameTurn = signature === lastTurnSignature ? consecutiveSameTurn + 1 : 1;
      lastTurnSignature = signature;
      return consecutiveSameTurn >= MAX_CONSECUTIVE_DUPLICATE_TURNS;
    };

    const completeIfTruncated = async (
      partialReply: string,
      finishReason: string | null | undefined,
      activeSystemPrompt: string,
    ): Promise<string> => {
      if (!isTruncatedFinishReason(finishReason) || !partialReply.trim()) return partialReply;
      // Добор обрыва — ещё один вызов модели: после дедлайна отдаём как есть.
      // Такой ход помечается дедлайном: обрыв по бюджету — не штатное «final»,
      // иначе он в крошке выглядит нормальным, а `deadlineTurns` не растёт.
      if (!textCallFitsBudget()) {
        deadlineHit = true;
        deadlineCause = 'budget';
        return partialReply;
      }
      try {
        const prepared = sanitizeThread(
          [...working, { role: 'assistant', content: partialReply }],
          { trim: false },
        );
        const indicatorOpen = await notifyProgress({ stage: 'model', step: iteration });
        await traceTurn({ stage: 'model-start', modelStarted: true });
        const contStartedAt = clock();
        const contRaw = await chatFn({
          userId,
          ...(effectiveProvider ? { provider: effectiveProvider } : {}),
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(effectiveTemperature !== undefined ? { temperature: effectiveTemperature } : {}),
          systemPrompt: activeSystemPrompt,
          messages: [
            ...toSynthesisMessages(prepared),
            { role: 'user', content: CONTINUATION_USER_PROMPT },
          ],
          purpose: 'agent',
        });
        slowestTextCallMs = Math.max(slowestTextCallMs, clock() - contStartedAt);
        await traceTurn({ stage: 'model-end', model: answeredModel(contRaw) });
        await extendIfVisible(iteration, indicatorOpen);
        const contNative = normalizeChatReply(contRaw);
        const contCalls = contNative.toolCalls.filter(
          (call) => typeof call.name === 'string' && call.name.trim(),
        );
        const contAnswer = contNative.content.trim();
        if (contCalls.length === 0 && contAnswer) {
          const contParsed = parseAgentReply(contAnswer);
          if (contParsed.kind === 'final') {
            const contText = (contParsed.final || cleanFinal(contAnswer)).trim();
            if (contText) return joinContinuation(partialReply, contText);
          }
        }
      } catch {
        // Если добор обрыва не удался — отдаём то, что уже успели получить.
      }
      return partialReply;
    };

    while (iteration < maxSteps && totalToolCalls < MAX_TOOL_CALLS_PER_RUN) {
      // Мягкий дедлайн: платформа убьёт изолят раньше, чем модель ответит, и
      // пользователь не получит ничего. Поэтому до вызова модели отдаём то, что
      // уже собрано, и гасим индикатор штатным путём.
      if (!modelCallFitsBudget()) {
        deadlineHit = true;
        deadlineCause = 'budget';
        stopReason = 'step_limit';
        reply = deadlineReply(steps, allKnownTools, profile.locale);
        break;
      }
      const prepared = sanitizeThread(working, { trim: false });
      const baseSystemPrompt = buildSystemPrompt({
        locale: profile.locale,
        profile: {
          ...profile,
          assistantName: profile.assistantName ?? userPrefs.assistantName ?? null,
          customPersonas: profile.customPersonas ?? userPrefs.brain?.customPersonas ?? null,
          disabledBuiltinSkills:
            profile.disabledBuiltinSkills ?? userPrefs.brain?.disabledBuiltinSkills ?? null,
          lowStimulationMode: executiveOverload.lowStimulationMode,
          overloadShieldEnabled:
            profile.overloadShieldEnabled ?? userPrefs.adhd?.overloadShield?.enabled,
        },
        mode: resolvedMode,
        focus: null,
        tools: toolSummaries(tools),
        compactToolCatalog: toolSpecs.length > 0,
        includeToolCatalog: toolSpecs.length === 0,
        maxSteps,
        now,
        executiveOverload,
        talkMode: Boolean(options.talkMode),
        topicDirective,
      });
      // Read-only ход проговаривает ограничение модели: тулсета для записи нет,
      // и модель обязана сказать об этом честно, а не имитировать действие.
      const bgTail = options.backgroundDirective?.trim()
        ? `\n\n${options.backgroundDirective.trim()}`
        : '';
      const systemPrompt = `${baseSystemPrompt}${readOnly ? `\n\n${READ_ONLY_DIRECTIVE}` : ''}${bgTail}`;

      const indicatorOpen = await notifyProgress({ stage: 'model', step: iteration });
      await traceTurn({ stage: 'model-start', modelStarted: true });
      let raw: AgentChatResult;
      let callDurationMs = 0;
      try {
        const callStartedAt = clock();
        modelCallsStarted += 1;
        raw = await chatFn({
          userId,
          ...(effectiveProvider ? { provider: effectiveProvider } : {}),
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(effectiveTemperature !== undefined ? { temperature: effectiveTemperature } : {}),
          systemPrompt,
          messages: toProviderMessages(prepared),
          tools: [...toolSpecs],
          purpose: 'agent',
        });
        callDurationMs = clock() - callStartedAt;
        await traceTurn({ stage: 'model-end', model: answeredModel(raw) });
        // Стадию отдаём наружу и после возврата модели: длинный вызов (14–17 с)
        // идёт без промежуточных стадий, и без этой метки ход, у которого вызов
        // оказался финальным, не открыл бы строку «⏳ …» ни разу. Окно показа
        // отсчитывает сам индикатор, движок сообщает только границу; открытую
        // строку эта же граница продлевает.
        await extendIfVisible(iteration, indicatorOpen);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!healed && isRecoverableHistoryError(message)) {
          healed = true;
          working = [{ role: 'user', content: text }];
          if (store) {
            try {
              await store.clear(userId);
            } catch {
              // сброс истории — вспомогательный шаг: не мешаем повтору запроса
            }
          }
          continue;
        }
        stopReason = 'llm_error';
        reply = LLM_ERROR_TEXT;
        llmErrorDetail = message;
        // Причина отказа едет в `kv`: по ней строится ответ при недоступной
        // модели (`summary.modelOutageReply`), и по ней видно, чинить ключ или
        // ждать квоту. Пишем в своём try — телеметрия не должна валить ход.
        try {
          const status = (error as { status?: number }).status ?? 0;
          const rawBody = (error as { body?: unknown }).body;
          const providerBody =
            typeof rawBody === 'string' && rawBody.trim() ? rawBody.slice(0, 500) : null;
          await writeLastModelFailure(userId, {
            status: Number.isFinite(status) ? status : 0,
            at: new Date().toISOString(),
            detail: message.slice(0, 200),
            providerBody,
          });
        } catch {
          // журнал отказов — вспомогательный шаг
        }
        break;
      }

      const native = normalizeChatReply(raw);
      const answer = native.content.trim();
      const nativeCalls = native.toolCalls.filter((call) => typeof call.name === 'string' && call.name.trim());
      if (!answer && nativeCalls.length === 0) {
        slowestTextCallMs = Math.max(slowestTextCallMs, callDurationMs);
        stopReason = 'empty_reply';
        reply = EMPTY_REPLY_TEXT;
        break;
      }

      // Нативный function calling: модель попросила инструменты — выполняем их.
      if (nativeCalls.length > 0) {
        slowestToolCallMs = Math.max(slowestToolCallMs, callDurationMs);
        const remainingToolCalls = Math.max(0, MAX_TOOL_CALLS_PER_RUN - totalToolCalls);
        const calls: ThreadToolCall[] = nativeCalls
          .slice(0, remainingToolCalls)
          .map((call, index) => ({
            id: call.id?.trim() || `call_${steps.length + index + 1}`,
            name: normalizeToolName(call.name) || call.name.trim(),
            args: call.args ?? {},
            ...(call.extraContent ? { extraContent: call.extraContent } : {}),
          }));

        if (registerTurnSignature(calls)) {
          break;
        }

        working.push({
          role: 'assistant',
          content: answer,
          ...(calls.length > 0 ? { meta: toolCallsMeta(calls) } : {}),
        });

        const recordOutcome = (call: ThreadToolCall, outcome: ToolOutcome): void => {
          if (outcome.unexpected === true) unexpectedTools.add(call.name);
          const observation = toolObservation(outcome, call.name);

          working.push({
            role: 'user',
            content: observation.content,
            meta: observationMeta({ id: call.id, name: call.name, ok: observation.ok }),
          });
          steps.push({
            index: steps.length,
            thought: answer || null,
            action: { name: call.name, args: call.args ?? {} },
            observation: observation.content,
            ok: observation.ok,
            data: outcome.data,
          });
          totalToolCalls += 1;
        };

        // Внутри LLM-циклов confirm: true от модели для isTrashDestroy никогда не
        // доверяется: подтверждённый батч/следующее удаление исполняется только
        // детерминированно до while-цикла после явного «да» владельца.
        const trashCalls = calls.filter((call) => {
          const validName = normalizeToolName(call.name);
          const target = tools.find((tool) => tool.name === validName) ?? null;
          return isTrashDestroy(target);
        });
        const bulkTrashTriggered =
          trashCalls.length >= 2 ||
          (trashCalls.length >= 1 && trashDestroyCount >= 1);

        let i = 0;
        if (!isBackground && bulkTrashTriggered) {
          const batch: PendingConfirmationCall[] = trashCalls.map((c) => ({
            name: normalizeToolName(c.name) || c.name,
            args: withoutConfirm(c.args ?? {}),
          }));
          for (const call of calls) {
            const validName = normalizeToolName(call.name);
            const target = tools.find((tool) => tool.name === validName) ?? null;
            const observation = isTrashDestroy(target)
              ? confirmationObservation(call.name)
              : 'Не выполнено: требуется подтверждение массового удаления.';
            working.push({
              role: 'user',
              content: observation,
              meta: observationMeta({ id: call.id, name: call.name, ok: false }),
            });
            steps.push({
              index: steps.length,
              thought: answer || null,
              action: { name: call.name, args: call.args ?? {} },
              observation,
              ok: false,
            });
            totalToolCalls += 1;
          }
          pendingConfirmation = {
            name: batch[0]!.name,
            args: batch[0]!.args,
            batch,
            isNextTrash: trashDestroyCount >= 1,
          };
          i = calls.length;
        }

        while (i < calls.length) {
          // Действия после дедлайна не выполняем, но парность сохраняем: на каждый
          // невыполненный вызов пишем честное наблюдение с ok: false. Иначе
          // repairToolPairing синтезирует «Действие успешно зафиксировано.», и
          // тред соврёт модели о невыполненном действии.
          if (pastDeadline()) {
            deadlineHit = true;
            deadlineCause = 'tools-skipped';
            for (let k = i; k < calls.length; k += 1) {
              const skipped = calls[k]!;
              working.push({
                role: 'user',
                content: 'Не выполнено: ход превысил лимит времени.',
                meta: observationMeta({ id: skipped.id, name: skipped.name, ok: false }),
              });
            }
            break;
          }
          const current = calls[i]!;
          if (isParallelSafeReadCall(current, tools)) {
            const batch: ThreadToolCall[] = [];
            while (i < calls.length && isParallelSafeReadCall(calls[i]!, tools)) {
              batch.push(calls[i]!);
              i += 1;
            }
            // Имена в крошку пишутся до параллельного запуска и по одному: запись
            // в `kv` — read-merge-write, параллельные записи потеряли бы имена.
            for (const c of batch) {
              await traceTurn({ stage: 'tool', tool: normalizeToolName(c.name)! });
            }
            const outcomes = await Promise.all(
              batch.map(async (c) => {
                const name = normalizeToolName(c.name)!;
                await notifyProgress({ stage: 'tool', step: iteration, tool: name });
                return runTool(name, c.args ?? {}, ctx, tools);
              }),
            );
            for (let k = 0; k < batch.length; k += 1) {
              recordOutcome(batch[k]!, outcomes[k]!);
            }
            continue;
          }

          const call = current;
          i += 1;
          const validName = normalizeToolName(call.name);
          const args = call.args ?? {};
          const target = tools.find((tool) => tool.name === validName) ?? null;

          // Гардрейл: деструктивное действие без явного «да» не выполняется —
          // прогон останавливается и спрашивает пользователя (в фоне — сразу отказ, confirm:true игнорируется).
          const confirmCheckArgs = isBackground ? withoutConfirm(args) : args;
          const seqTrashBlocked = isTrashDestroy(target) && trashDestroyCount >= 1;
          if (needsConfirmation(target, confirmCheckArgs) || seqTrashBlocked) {
            if (isBackground) {
              recordOutcome(call, {
                ok: false,
                content:
                  'Не выполнено: в фоновой рутине запрещены действия, требующие подтверждения пользователя.',
              });
              continue;
            }
            const observation = confirmationObservation(call.name);
            working.push({
              role: 'user',
              content: observation,
              meta: observationMeta({ id: call.id, name: call.name, ok: false }),
            });
            steps.push({
              index: steps.length,
              thought: answer || null,
              action: { name: call.name, args },
              observation,
              ok: false,
            });
            totalToolCalls += 1;
            pendingConfirmation = seqTrashBlocked
              ? {
                  name: validName || call.name,
                  args,
                  batch: [{ name: validName || call.name, args: withoutConfirm(args) }],
                  isNextTrash: true,
                }
              : { name: call.name, args };
            break;
          }

          const outcome: ToolOutcome = validName
            ? await (async () => {
                await notifyProgress({ stage: 'tool', step: iteration, tool: validName });
                await traceTurn({ stage: 'tool', tool: validName });
                return runTool(validName, args, ctx, tools);
              })()
            : {
                ok: false,
                unexpected: true,
                content: `Имя инструмента не распознано: «${call.name || 'пусто'}». Доступные инструменты: ${tools.map((tool) => tool.name).join(', ') || '—'}.`,
              };
          if (outcome.ok && isTrashDestroy(target)) {
            trashDestroyCount += 1;
          }
          recordOutcome(call, outcome);
        }

        if (deadlineHit) {
          stopReason = 'step_limit';
          reply = deadlineReply(steps, allKnownTools, profile.locale);
          break;
        }

        if (pendingConfirmation) {
          stopReason = 'confirm';
          reply =
            pendingConfirmation.batch && pendingConfirmation.batch.length > 0
              ? pendingConfirmation.isNextTrash
                ? nextTrashConfirmationPrompt(pendingConfirmation.batch, profile.locale)
                : batchTrashConfirmationPrompt(pendingConfirmation.batch, profile.locale)
              : confirmationPrompt(pendingConfirmation.name, pendingConfirmation.args, profile.locale);
          // Метка в `meta`: вопрос — не финальный ответ, иначе срез незакрытого
          // хвоста принял бы его за закрытую просьбу.
          working.push({
            role: 'assistant',
            content: reply,
            meta: { [CONFIRM_PROMPT_KEY]: pendingConfirmation.name },
          });
          // Право на исполнение переезжает из треда в `kv`: следующее «да»
          // исполнит ровно этот вызов, решать модели нечего.
          await patchAgentTurnState(
            userId,
            {
              confirmation: {
                name: pendingConfirmation.name,
                args: withoutConfirm(pendingConfirmation.args),
                createdAt: new Date(clock()).toISOString(),
                ...(pendingConfirmation.batch && pendingConfirmation.batch.length > 0
                  ? { batch: pendingConfirmation.batch }
                  : {}),
              },
            },
            clock(),
            effectiveThreadId,
          );
          break;
        }
        iteration += 1;
        continue;
      }

      const parsed = parseAgentReply(answer);
      if (parsed.kind === 'final') {
        slowestTextCallMs = Math.max(slowestTextCallMs, callDurationMs);
        const baseReply = parsed.final || cleanFinal(answer);
        const completed = await completeIfTruncated(baseReply, native.finishReason, systemPrompt);
        working.push({
          role: 'assistant',
          content: completed !== baseReply ? completed : answer,
        });
        steps.push({
          index: steps.length,
          thought: parsed.thought,
          action: null,
          observation: null,
          ok: true,
        });
        reply = completed;
        stopReason = 'final';
        iteration += 1;
        break;
      }

      slowestToolCallMs = Math.max(slowestToolCallMs, callDurationMs);
      const rawName = parsed.action?.name ?? '';
      const name = normalizeToolName(rawName);
      const args = parsed.action?.args ?? {};
      const call: ThreadToolCall = { id: `call_${steps.length + 1}`, name: name || rawName || 'unknown', args };

      // Дедлайн: инструмент не зовём — отвечаем собранным. Проверка стоит до
      // записи шага, чтобы в треде не осталось вызова без наблюдения. Причина
      // именно `tools-skipped`: модель ответила, а не успевали инструменты.
      if (pastDeadline()) {
        deadlineHit = true;
        deadlineCause = 'tools-skipped';
        stopReason = 'step_limit';
        reply = deadlineReply(steps, allKnownTools, profile.locale);
        break;
      }

      if (registerTurnSignature([{ name: call.name, args }])) {
        break;
      }

      working.push({
        role: 'assistant',
        content: answer,
        meta: toolCallsMeta([call]),
      });

      const available = tools.map((tool) => tool.name).join(', ') || '—';
      const target = tools.find((tool) => tool.name === name) ?? null;
      const confirmCheckArgs = isBackground ? withoutConfirm(args) : args;
      const seqTrashBlocked = isTrashDestroy(target) && trashDestroyCount >= 1;
      if (needsConfirmation(target, confirmCheckArgs) || seqTrashBlocked) {
        if (isBackground) {
          const observation =
            'Не выполнено: в фоновой рутине запрещены действия, требующие подтверждения пользователя.';
          working.push({
            role: 'user',
            content: observation,
            meta: observationMeta({ id: call.id, name: call.name, ok: false }),
          });
          steps.push({
            index: steps.length,
            thought: parsed.thought,
            action: { name: call.name, args },
            observation,
            ok: false,
          });
          totalToolCalls += 1;
          iteration += 1;
          continue;
        }
        const observation = confirmationObservation(call.name);
        working.push({
          role: 'user',
          content: observation,
          meta: observationMeta({ id: call.id, name: call.name, ok: false }),
        });
        steps.push({
          index: steps.length,
          thought: parsed.thought,
          action: { name: call.name, args },
          observation,
          ok: false,
        });
        totalToolCalls += 1;
        stopReason = 'confirm';
        const seqBatch = seqTrashBlocked
          ? [{ name: name || call.name, args: withoutConfirm(args) }]
          : undefined;
        reply = seqBatch
          ? nextTrashConfirmationPrompt(seqBatch, profile.locale)
          : confirmationPrompt(call.name, args, profile.locale);
        working.push({
          role: 'assistant',
          content: reply,
          meta: { [CONFIRM_PROMPT_KEY]: call.name },
        });
        // Текстовый путь тот же по смыслу: подтверждение живёт в `kv`, а не в
        // надежде на то, что модель в следующий раз повторит вызов.
        await patchAgentTurnState(
          userId,
          {
            confirmation: {
              name: call.name,
              args: withoutConfirm(args),
              createdAt: new Date(clock()).toISOString(),
              ...(seqBatch ? { batch: seqBatch } : {}),
            },
          },
          clock(),
          effectiveThreadId,
        );
        break;
      }

      const outcome: ToolOutcome = name
        ? await (async () => {
            await notifyProgress({ stage: 'tool', step: iteration, tool: name });
            await traceTurn({ stage: 'tool', tool: name });
            return runTool(name, args, ctx, tools);
          })()
        : {
            ok: false,
            unexpected: true,
            content: `Имя инструмента не распознано: «${rawName || 'пусто'}». Доступные инструменты: ${available}.`,
          };
      if (outcome.ok && isTrashDestroy(target)) {
        trashDestroyCount += 1;
      }
      if (outcome.unexpected === true) unexpectedTools.add(call.name);
      const observation = toolObservation(outcome, call.name);

      working.push({
        role: 'user',
        content: observation.content,
        meta: observationMeta({ id: call.id, name: call.name, ok: observation.ok }),
      });
      steps.push({
        index: steps.length,
        thought: parsed.thought,
        action: { name: call.name, args },
        observation: observation.content,
        ok: observation.ok,
        data: outcome.data,
      });
      totalToolCalls += 1;
      iteration += 1;
    }

    // Синтез — единственный путь к настоящему ответу после лимита шагов. При
    // `deadlineHit` (budget) тоже разрешаем один финальный текстовый вызов без
    // tools, если запас >= `MODEL_CALL_FLOOR_MS + REPLY_RESERVE_MS` (и в пределах
    // латентности текстовых шагов): thinking+tools latency туда не переносится.
    const canSynthesize =
      stopReason === 'step_limit' &&
      steps.length > 0 &&
      (deadlineHit ? deadlineCause === 'budget' && textCallFitsBudget() : !pastDeadline());
    if (canSynthesize) {
      try {
        const prepared = sanitizeThread(working, { trim: false });
        const synthesisSystemPrompt = `${buildSystemPrompt({
          locale: profile.locale,
          profile: {
            ...profile,
            assistantName: profile.assistantName ?? userPrefs.assistantName ?? null,
            customPersonas: profile.customPersonas ?? userPrefs.brain?.customPersonas ?? null,
            disabledBuiltinSkills:
              profile.disabledBuiltinSkills ?? userPrefs.brain?.disabledBuiltinSkills ?? null,
            lowStimulationMode: executiveOverload.lowStimulationMode,
            overloadShieldEnabled:
              profile.overloadShieldEnabled ?? userPrefs.adhd?.overloadShield?.enabled,
          },
          mode: resolvedMode,
          focus: null,
          tools: toolSummaries(tools),
          compactToolCatalog: toolSpecs.length > 0,
          includeToolCatalog: toolSpecs.length === 0,
          maxSteps,
          now,
          executiveOverload,
          talkMode: Boolean(options.talkMode),
          topicDirective,
        })}${readOnly ? `\n\n${READ_ONLY_DIRECTIVE}` : ''}${options.backgroundDirective?.trim() ? `\n\n${options.backgroundDirective.trim()}` : ''}\n\n${FINAL_SYNTHESIS_DIRECTIVE}`;

        const synthIndicatorOpen = await notifyProgress({ stage: 'model', step: iteration });
        await traceTurn({ stage: 'model-start', modelStarted: true });
        const synthStartedAt = clock();
        const synthRaw = await chatFn({
          userId,
          ...(effectiveProvider ? { provider: effectiveProvider } : {}),
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(effectiveTemperature !== undefined ? { temperature: effectiveTemperature } : {}),
          systemPrompt: synthesisSystemPrompt,
          messages: toSynthesisMessages(prepared),
          purpose: 'agent',
        });
        slowestTextCallMs = Math.max(slowestTextCallMs, clock() - synthStartedAt);
        await traceTurn({ stage: 'model-end', model: answeredModel(synthRaw) });
        await extendIfVisible(iteration, synthIndicatorOpen);
        const synthNative = normalizeChatReply(synthRaw);
        const synthCalls = synthNative.toolCalls.filter(
          (call) => typeof call.name === 'string' && call.name.trim(),
        );
        const synthAnswer = synthNative.content.trim();
        if (synthCalls.length === 0 && synthAnswer) {
          const synthParsed = parseAgentReply(synthAnswer);
          if (synthParsed.kind === 'final') {
            const baseReply = (synthParsed.final || cleanFinal(synthAnswer)).trim();
            if (baseReply) {
              deadlineHit = false;
              deadlineCause = null;
              reply = await completeIfTruncated(
                baseReply,
                synthNative.finishReason,
                synthesisSystemPrompt,
              );
              stopReason = 'final';
              steps.push({
                index: steps.length,
                thought: synthParsed.thought,
                action: null,
                observation: null,
                ok: true,
              });
              working.push({ role: 'assistant', content: reply });
            }
          }
        }
      } catch {
        // Если синтез не ответил — безопасно откатываемся к stepLimitReply(steps) или deadlineReply.
      }
    }

    if (stopReason === 'step_limit') {
      // На дедлайне ответ уже собран детерминированно — синтеза не было.
      if (!deadlineHit) reply = stepLimitReply(steps);
      working.push({ role: 'assistant', content: reply });
    }

    const threadReset = steps.some(
      (step) =>
        step.ok &&
        step.data &&
        typeof step.data === 'object' &&
        (step.data as { threadReset?: unknown }).threadReset === true,
    );
    const thread = threadReset ? [] : sanitizeThread(working, { compactOldToolResults: true });
    if (store) {
      try {
        if (threadReset) {
          await store.clear(userId);
        } else {
          await store.save(userId, thread);
        }
      } catch {
        // сбой записи не должен отнимать у пользователя готовый ответ
      }
    }

    // Граница хода для экспирации треда: без неё следующая реплика всегда
    // считает старую инструкцию живой. Считается вместе с `turn_trace`, но в
    // своём ключе — диагностика не имеет права влиять на поведение.
    if (!isBackground) {
      await patchAgentTurnState(
        userId,
        { lastTurnAt: new Date(clock()).toISOString() },
        clock(),
        effectiveThreadId,
      );
    }

    // Крошка хода: последняя метка — «ответ собран и тред сохранён». Если её нет
    // в `kv`, а есть только `model-start`, значит ход убит внутри вызова модели.
    // Дедлайн считается отдельным счётчиком и в журнал сбоев не идёт.
    await traceTurn({
      stage: 'send',
      stopReason,
      ...(deadlineHit ? { deadline: deadlineCause ?? 'budget' } : {}),
    });

    // Журнал повторяемости: одна сигнатура на прогон за терминальную причину и
    // по одной на неожиданный отказ инструмента. `final` и `confirm` — не сбои,
    // ожидаемые отказы инструментов сюда не попадают (см. `ToolOutcome.unexpected`).
    // Мягкий дедлайн тоже не сбой: это свойство латентности хода, а не отказ
    // агента — иначе медленная сеть приносила бы владельцу задачу
    // «самодиагностика: лимит шагов» и портила статистику скиллов.
    // Запись не бросает, поэтому результат прогона не меняется.
    const terminalReason: FailureReason | null = deadlineHit
      ? null
      : stopReason === 'llm_error'
        ? 'llm_error'
        : stopReason === 'empty_reply'
          ? 'empty_reply'
          : stopReason === 'step_limit'
            ? 'step_limit'
            : null;
    if (terminalReason) {
      await recordFailure(userId, {
        stage: 'agent',
        reason: terminalReason,
        detail: terminalReason === 'llm_error' ? llmErrorDetail : null,
      });
    }
    for (const toolName of unexpectedTools) {
      await recordFailure(userId, {
        stage: 'agent',
        reason: 'tool_error',
        tool: toolName,
      });
    }

    // Замер применения скиллов: ровно один инкремент на прогон, а не на шаг.
    // `pending`/`rejected` сюда попасть не могут — их нет в профиле.
    const appliedSkillIds = appliedSkills.map((skill) => skill.id);
    if (appliedSkills.length > 0) {
      await recordSkillRun(userId, {
        skills: appliedSkills,
        stopReason,
        steps,
        ...(deadlineHit ? { deadline: true } : {}),
      });
    }

    await recordAgentJournal({
      userId,
      skipJournal,
      userText: text,
      reply,
      stopReason,
      threadId: effectiveThreadId,
      stepsCount: steps.length,
    });

    return { reply, mode: resolvedMode, steps, stopReason, thread, appliedSkillIds };
  });
}

// ---------------------------------------------------------------------------
// Диагностика
// ---------------------------------------------------------------------------

/** Сколько прогонов сейчас в очереди (для тестов и health-проверок). */
export function pendingAgentRuns(): number {
  return userLocks.size;
}
