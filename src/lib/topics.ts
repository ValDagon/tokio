/**
 * Private Chat Forum Topics (Bot API 9.4): 5 профильных комнат + General,
 * изоляция истории/подтверждений/talk-режима по `message_thread_id` и
 * безопасная маршрутизация проактивных пушей.
 */

import { api, BotApiError } from 'sdk';
import {
  clearThread,
  loadThread,
  parseThread,
  saveThread,
  serializeThread,
} from './dal/agentState.js';
import { kvDelete, kvGet, kvSet } from './dal/misc.js';
import type { AgentThreadStore } from './agent/engine.js';
import type { AgentMode } from './agent/prompts.js';
import type { LocaleCode } from './i18n.js';
import type { UserPrefs } from './prefs.js';

export const TOPIC_ROLES = ['inbox', 'focus', 'finance', 'diary', 'partner'] as const;
export type TopicRole = (typeof TOPIC_ROLES)[number];
export type TopicRoutineTarget = TopicRole | 'general';

export const LOAD_TOOL_DOMAIN_NAME = 'load_tool_domain';

export interface TopicBinding {
  threadId: number;
  name: string;
  createdAt?: string;
  welcomedAt?: string;
}

export interface TopicsPrefs {
  bindings?: Partial<Record<TopicRole, TopicBinding>>;
  routeProactivePushes?: boolean;
}

export interface ToolSurfaceProfile {
  toolDomains: readonly string[];
  extraToolNames?: readonly string[];
}

/**
 * Базовая поверхность инструментов для General и непривязанных веток:
 * Daily Core (28 инструментов: tasks, notes, 8 повседневных finance,
 * read_daily_diary, consult_system_docs, 4 правила/скилла) + ленивая догрузка
 * остальных доменов через `load_tool_domain`.
 */
export const GENERAL_TOOL_SURFACE: ToolSurfaceProfile = {
  toolDomains: ['tasks', 'notes'],
  extraToolNames: [
    'add_expense',
    'add_income',
    'add_transfer',
    'add_exchange',
    'get_fin_balances',
    'get_liabilities',
    'mark_liability_paid',
    'list_transactions',
    'read_daily_diary',
    'consult_system_docs',
    'get_custom_directives',
    'remember_rule',
    'list_skills',
    'read_skill',
  ],
};

export interface TopicRuntimeProfile extends ToolSurfaceProfile {
  role: TopicRole;
  defaultName: string;
  iconColor: number;
  mode: AgentMode;
  toolAccess: 'full' | 'read-only';
  lowStimulationMode: boolean;
  onlyReadTools?: boolean;
  directiveByLocale: Record<LocaleCode, string>;
}

const VALID_TOPIC_ROLES: ReadonlySet<string> = new Set(TOPIC_ROLES);

const TOPIC_ROLE_ALIASES: Readonly<Record<string, TopicRole>> = {
  inbox: 'inbox',
  инбокс: 'inbox',
  входящие: 'inbox',
  focus: 'focus',
  фокус: 'focus',
  задачи: 'focus',
  finance: 'finance',
  finances: 'finance',
  финансы: 'finance',
  деньги: 'finance',
  diary: 'diary',
  дневник: 'diary',
  partner: 'partner',
  партнер: 'partner',
  партнёр: 'partner',
  thought: 'partner',
  thought_partner: 'partner',
  'thought-partner': 'partner',
};

export const TOPIC_PRESETS: Readonly<Record<TopicRole, TopicRuntimeProfile>> = {
  inbox: {
    role: 'inbox',
    defaultName: '📥 Инбокс',
    iconColor: 0x6fb9f0,
    mode: 'action',
    toolAccess: 'full',
    lowStimulationMode: false,
    toolDomains: ['notes', 'tasks', 'triage', 'trash'],
    extraToolNames: ['remember_rule', 'get_custom_directives', 'list_skills', 'read_skill'],
    directiveByLocale: {
      ru: 'Ветка «📥 Инбокс»: быстрый захват мыслей, заметок, фото и документов. Минимум лишних вопросов; триаж по 5 колонкам запускай только по запросу.',
      en: 'Inbox topic: fast capture of thoughts, notes, photos, and documents. Minimize follow-up questions; run 5-column triage only when asked.',
      sr: 'Tema „📥 Prijem“: brzo hvatanje misli, beleški, fotografija i dokumenata. Minimum suvišnih pitanja; trijažu u 5 kolona pokreni samo na zahtev.',
      ja: '「📥 インボックス」トピック: 思考・メモ・写真・書類を素早く記録します。余計な質問は減らし、5列トリアージは求められたときだけ実行します。',
    },
  },
  focus: {
    role: 'focus',
    defaultName: '🎯 Фокус',
    iconColor: 0xffd67e,
    mode: 'action',
    toolAccess: 'full',
    lowStimulationMode: false,
    toolDomains: ['tasks', 'triage', 'notes', 'medications', 'trash'],
    extraToolNames: [
      'read_daily_diary',
      'remember_rule',
      'get_custom_directives',
      'list_skills',
      'read_skill',
    ],
    directiveByLocale: {
      ru: 'Ветка «🎯 Фокус»: правило дня 1+3 (только задачи на сегодня и просроченные, будущее не навязывать). Для крупных или застрявших дел сначала собери контекст по соседним задачам и заметкам: если цель ясна или в заметках/задачах есть детали — сразу покажи превью из 3–5 микрошагов (шаг 1 — 2–5 мин) и спроси подтверждение на сохранение (после «да» сразу сохрани); 1–2 закрытых вопроса задавай только если задача предельно размыта и деталей в базе нет.',
      en: 'Focus topic: 1+3 daily triangle (today and overdue tasks only; keep future backlog out of focus). For large or stuck tasks, first check sibling tasks and notes: if the goal is clear or notes/tasks give details, immediately show a preview of 3–5 micro-steps (step 1: 2–5 min) and ask to confirm saving (save immediately after yes); ask 1–2 closed clarifying questions only when the task is completely vague and DB context is empty.',
      sr: 'Tema „🎯 Fokus“: pravilo dana 1+3 (samo zadaci za danas i zakasneli; buduće ne nameći). Za velike ili zaglavljene zadatke prvo proveri srodne zadatke i beleške: ako je cilj jasan ili beleške/zadaci daju detalje, odmah prikaži pregled 3–5 mikro-koraka (prvi 2–5 min) i pitaj za potvrdu čuvanja; 1–2 zatvorena pitanja postavi samo ako je zadatak potpuno nejasan i u bazi nema detalja.',
      ja: '「🎯 フォーカス」トピック: 1+3ルール（今日と期限切れのみ、先の予定は出さない）。大きなタスクや行き詰まったタスクでは先に関連タスクとメモを確認し、目的が明確かメモ等に詳細があれば、すぐ2〜5分の最初の一歩を含む3〜5個の小ステップを下書き提示して保存確認をとり、完全に曖昧でDBにも情報がない場合のみ1〜2個の短い選択式質問を行います。',
    },
  },
  finance: {
    role: 'finance',
    defaultName: '💳 Финансы',
    iconColor: 0x8eee98,
    mode: 'action',
    toolAccess: 'full',
    lowStimulationMode: false,
    toolDomains: ['finance', 'runway', 'trash'],
    extraToolNames: ['remember_rule', 'get_custom_directives', 'list_skills', 'read_skill'],
    directiveByLocale: {
      ru: 'Ветка «💳 Финансы»: строгая работа со счетами, тратами, чеками, скриншотами балансов и обязательствами. Для общих сумм долгов и просрочек бережно используй <tg-spoiler> и <blockquote expandable>.',
      en: 'Finance topic: handle accounts, expenses, receipts, balance screenshots, and liabilities carefully. Wrap heavy total debt or overdue figures in <tg-spoiler> and <blockquote expandable>.',
      sr: 'Tema „💳 Finansije“: precizan rad sa računima, troškovima, računima i obavezama. Za ukupne iznose dugova i kašnjenja koristi <tg-spoiler> i <blockquote expandable>.',
      ja: '「💳 ファイナンス」トピック: 口座・支出・レシート・残高スクショ・支払予定を正確に扱います。総負債や延滞額は <tg-spoiler> と <blockquote expandable> で配慮して表示します。',
    },
  },
  diary: {
    role: 'diary',
    defaultName: '📓 Дневник',
    iconColor: 0xcb86db,
    mode: 'thought_partner',
    toolAccess: 'full',
    lowStimulationMode: true,
    toolDomains: ['diary'],
    extraToolNames: [
      'list_tasks',
      'complete_task',
      'add_note',
      'search_notes',
      'remember_rule',
      'get_custom_directives',
      'list_skills',
      'read_skill',
    ],
    directiveByLocale: {
      ru: 'Ветка «📓 Дневник»: бережный, спокойный и безоценочный тон (low-stimulation). Помогай фиксировать мысли, победы и уровень энергии через дневник и заметки.',
      en: 'Diary topic: calm, low-stimulation, non-judgmental tone. Help capture reflections, small wins, and energy levels in the diary and notes.',
      sr: 'Tema „📓 Dnevnik“: miran, niskostimulativan i podržavajući ton bez osuđivanja. Pomozi oko beleženja misli, malih pobeda i nivoa energije.',
      ja: '「📓 日記」トピック: 落ち着いた低刺激・非評価的なトーンで、振り返りや小さな達成、エネルギー状態の記録を支えます。',
    },
  },
  partner: {
    role: 'partner',
    defaultName: '🧠 Thought Partner',
    iconColor: 0xfb6f5f,
    mode: 'thought_partner',
    toolAccess: 'read-only',
    lowStimulationMode: false,
    onlyReadTools: true,
    toolDomains: [],
    extraToolNames: [
      'get_fin_balances',
      'get_liabilities',
      'get_runway_forecast',
      'query_spending',
      'list_tasks',
      'search_notes',
      'get_inbox_digest',
      'read_daily_diary',
      'synthesize_life_context',
      'consult_system_docs',
      'get_custom_directives',
      'list_skills',
      'read_skill',
      'get_medications_today',
      'get_settings',
      'list_transactions',
    ],
    directiveByLocale: {
      ru: 'Ветка «🧠 Thought Partner»: режим только чтения (read-only). Веди сократический диалог и стратегический разбор с опорой на реальные факты из базы, не меняя данные.',
      en: 'Thought Partner topic: strict read-only mode. Hold a Socratic strategic dialogue grounded in real database facts without modifying any records.',
      sr: 'Tema „🧠 Thought Partner“: strogi read-only režim. Vodi sokratski strateški dijalog oslonjen na stvarne činjenice iz baze, bez izmena podataka.',
      ja: '「🧠 Thought Partner」トピック: 厳密な読み取り専用（read-only）モードです。データベースの事実に基づき、記録を変更せずにソクラテス式の対話と戦略整理を行います。',
    },
  },
};

export function normalizeTopicThreadId(threadId: number | null | undefined): number | null {
  return typeof threadId === 'number' && Number.isInteger(threadId) && threadId > 0
    ? threadId
    : null;
}

export function isTopicRole(value: unknown): value is TopicRole {
  return typeof value === 'string' && VALID_TOPIC_ROLES.has(value);
}

export function parseTopicRole(raw: unknown): TopicRole | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  return TOPIC_ROLE_ALIASES[normalized] ?? null;
}

export function resolveTopicRole(
  prefs: UserPrefs | null | undefined,
  threadId: number | null | undefined,
): TopicRole | null {
  const tid = normalizeTopicThreadId(threadId);
  if (tid === null) return null;
  const bindings = prefs?.topics?.bindings;
  if (!bindings) return null;
  for (const role of TOPIC_ROLES) {
    const binding = bindings[role];
    if (binding && normalizeTopicThreadId(binding.threadId) === tid) {
      return role;
    }
  }
  return null;
}

export function resolveTopicProfile(role: TopicRole): TopicRuntimeProfile {
  return TOPIC_PRESETS[role];
}

export function resolveThreadIdForRole(
  prefs: UserPrefs | null | undefined,
  role: TopicRoutineTarget,
): number | null {
  if (role === 'general') return null;
  if (prefs?.topics?.routeProactivePushes === false) return null;
  const binding = prefs?.topics?.bindings?.[role];
  return normalizeTopicThreadId(binding?.threadId);
}

export function topicThreadKvKey(userId: number, threadId: number): string {
  const uid = Number(userId);
  if (!Number.isInteger(uid) || uid <= 0) {
    throw new Error(`topics.topicThreadKvKey: invalid user_id "${String(userId)}"`);
  }
  const tid = normalizeTopicThreadId(threadId);
  if (tid === null) {
    throw new Error(`topics.topicThreadKvKey: invalid thread_id "${String(threadId)}"`);
  }
  return `agent_thread:v1:${uid}:${tid}`;
}

/**
 * Изолированное хранилище диалога по ветке:
 *  - `null` (General) — таблица `agent_state` (полная обратная совместимость);
 *  - `threadId > 0` — ключ `agent_thread:v1:<uid>:<threadId>` в `kv`.
 */
export function createTopicThreadStore(threadId: number | null | undefined): AgentThreadStore {
  const tid = normalizeTopicThreadId(threadId);
  if (tid === null) {
    return {
      load: (userId) => loadThread(userId),
      async save(userId, thread) {
        await saveThread(userId, thread);
      },
      async clear(userId) {
        await clearThread(userId);
      },
    };
  }
  return {
    async load(userId) {
      const raw = await kvGet(topicThreadKvKey(userId, tid));
      return parseThread(raw);
    },
    async save(userId, thread) {
      await kvSet(topicThreadKvKey(userId, tid), serializeThread(thread));
    },
    async clear(userId) {
      await kvDelete(topicThreadKvKey(userId, tid));
    },
  };
}

interface BotApiErrorLike {
  code: number;
  description: string;
}

function asBotApiError(error: unknown): BotApiErrorLike | null {
  if (error instanceof BotApiError) return error as unknown as BotApiErrorLike;
  if (typeof error !== 'object' || error === null) return null;
  const candidate = error as Partial<BotApiErrorLike>;
  if (typeof candidate.code === 'number' && typeof candidate.description === 'string') {
    return candidate as BotApiErrorLike;
  }
  return null;
}

export function isTopicThreadNotFoundError(error: unknown): boolean {
  const apiErr = asBotApiError(error);
  if (!apiErr || apiErr.code !== 400) return false;
  const description = apiErr.description.toLowerCase();
  return (
    description.includes('message thread not found') ||
    description.includes('topic_closed') ||
    description.includes('forum topic')
  );
}

export function isTopicsDisabledError(error: unknown): boolean {
  const apiErr = asBotApiError(error);
  if (!apiErr || apiErr.code !== 400) return false;
  const description = apiErr.description.toLowerCase();
  return (
    description.includes('topics') ||
    description.includes('forum') ||
    description.includes('not a forum') ||
    description.includes('chat_not_modified') ||
    description.includes('bad request')
  );
}

export type TopicSendFn = (params: Record<string, unknown>) => Promise<unknown>;

const defaultTopicSend: TopicSendFn = (params) => api.sendMessage(params) as Promise<unknown>;

/**
 * Безопасная отправка сообщения в целевую ветку (для проактивных пушей).
 * Никогда не наследует `currentReplyThreadId()` активного апдейта.
 * При `400 message thread not found` / `topic_closed` повторяет отправку в General.
 */
export async function sendTopicMessage(
  chatId: number,
  threadId: number | null | undefined,
  payload: Record<string, unknown>,
  sendFn: TopicSendFn = defaultTopicSend,
): Promise<unknown> {
  const tid = normalizeTopicThreadId(threadId);
  const { message_thread_id: _ignored, chat_id: _ignoredChat, ...cleanPayload } = payload;
  if (tid === null) {
    return sendFn({ chat_id: chatId, ...cleanPayload });
  }
  try {
    return await sendFn({
      chat_id: chatId,
      ...cleanPayload,
      message_thread_id: tid,
    });
  } catch (err) {
    if (isTopicThreadNotFoundError(err)) {
      return sendFn({ chat_id: chatId, ...cleanPayload });
    }
    throw err;
  }
}

export interface BotOrServiceMessageLike {
  from?: { is_bot?: boolean };
  text?: string;
  caption?: string;
  voice?: unknown;
  photo?: unknown[];
  document?: unknown;
  forum_topic_created?: unknown;
  forum_topic_closed?: unknown;
  forum_topic_reopened?: unknown;
  forum_topic_edited?: unknown;
  general_forum_topic_hidden?: unknown;
  general_forum_topic_unhidden?: unknown;
}

/**
 * Тихий фильтр сообщений от ботов (в т.ч. собственного `forum_topic_created`
 * после `createForumTopic`) и сервисных событий топиков без контента.
 */
export function isIgnoredBotOrServiceMessage(
  message: BotOrServiceMessageLike | null | undefined,
): boolean {
  if (!message) return false;
  if (message.from?.is_bot === true) return true;

  const hasForumServiceEvent =
    message.forum_topic_created != null ||
    message.forum_topic_closed != null ||
    message.forum_topic_reopened != null ||
    message.forum_topic_edited != null ||
    message.general_forum_topic_hidden != null ||
    message.general_forum_topic_unhidden != null;
  if (!hasForumServiceEvent) return false;

  const hasUserContent =
    Boolean(message.text) ||
    Boolean(message.caption) ||
    message.voice != null ||
    (Array.isArray(message.photo) && message.photo.length > 0) ||
    message.document != null;
  return !hasUserContent;
}
