/**
 * Маршрутизация апдейтов Telegram — порт `handlers.py` (handle_start …
 * handle_text_message) и callback-обработчиков.
 *
 * Что здесь есть:
 *  - `routeMessage` — ворота доступа, онбординг, пересланные сообщения,
 *    bare-word команды (подписи reply-клавиатуры и русские алиасы), слэш-команды
 *    со всеми алиасами, `/ask`, сброс контекста, fast-path бэклога эволюции и
 *    последний шаг — приём текста в инбокс;
 *  - `routeCallback` — `onboard:currency:*`, `backup:download`, `triage:inbox`
 *    плюс точки расширения для Т15;
 *  - швы (`setTextIngestHandler`, `setAgentRunner`, `setTriageHandler`,
 *    `setBackupSender`, `setConsolidationRunner`, `registerCallback`) — здесь
 *    только контракты; настоящие сервисы инбокса и триажа подключаются в Т15.
 *
 * Осознанные отличия от upstream (ADR-002, ADR-003):
 *  - никаких хардкод-данных пользователя: ни банков, ни городов, ни валют
 *    конкретного человека; адрес Mini App — только из `WEBAPP_URL`;
 *  - бэкап — JSON-файл (`stringifyBackup`), а не zip-архив: архиватор в изоляте
 *    недоступен, а JSON — самодостаточный формат восстановления;
 *  - классификатора намерений в TS нет: весь свободный текст уходит в инбокс;
 *  - `RetryAfter` обрабатывается без сна (в изоляте нет setTimeout) — см.
 *    `formatting.ts`;
 *  - дефолтный «инбокс» — честное сообщение «приём пока не подключён», а не
 *    фальшивое «сохранено».
 */

import { api, InputFile } from 'sdk';

import { CUSTOM_INSTRUCTIONS_SLUG, MAX_REPLY_CONTEXT_CHARS, formatAgentQueryWithReply } from '../lib/agent/constants';
import { isLlmErrorReply, runAgent } from '../lib/agent/engine';
import { exportUserData, stringifyBackup } from '../lib/backup';
import { runNightlyConsolidation } from '../lib/consolidation';
import { getChapter } from '../lib/dal/docs';
import { deleteTransaction, getLiability, rollbackLiabilityPayment } from '../lib/dal/finances';
import {
  kvDelete,
  kvGet,
  kvGetJson,
  kvSet,
  kvSetJson,
  liabilityReviewKey,
  patchAgentTurnState,
  type LiabilityReviewDecision,
} from '../lib/dal/misc';
import { getMedication, skipMedication, takeMedication } from '../lib/dal/medications';
import { deleteNote, getNote, listNotes } from '../lib/dal/notes';
import {
  completeTask,
  createTask,
  deleteTask,
  getTask,
  listTasks,
  updateTask,
  type TaskPatch,
} from '../lib/dal/tasks';
import {
  buildMorningDigest,
  parseLiabilityReviewCallback,
  updateLiabilityReviewCard,
  type LiabilityReviewAction,
  type LiabilityReviewCallback,
} from '../lib/digest';
import { deliverLiabilityReview } from '../lib/reminders';
import {
  SKILL_CORRELATION_NOTE,
  activateSkill,
  formatSkillCard,
  getItem as getEvolutionItem,
  handleEvolutionCommand,
  listAllUserSkills,
  listItems,
  parseSkillSpec,
  rejectSkill,
} from '../lib/evolution';
import {
  LEARN_USAGE_TEXT,
  formatLearnedRuleReply,
  listRuleLines,
  parseLearnCommand,
  rememberRule,
  splitDirectives,
} from '../lib/learning';
import {
  applyBalanceChoice,
  applyLiabilityReviewChoice,
  claimPhotoRecovery,
  LIABILITY_REVIEW_FAILED_TOAST,
  LIABILITY_REVIEW_STALE_TOAST,
  LIABILITY_REVIEW_TAKEN_TOAST,
  claimVoiceRecovery,
  disableTalkMode,
  enableTalkMode,
  handleDocumentMessage,
  handlePhotoMessage,
  handleVoiceMessage,
  isTalkModeActive,
  retryPhotoRecovery,
  retryVoiceRecovery,
} from './ingest';
import {
  CURRENT_RELEASE_CUTOFF_ISO,
  CURRENT_RELEASE_ID,
  balanceSummary,
  debtsSummary,
  diagnosticsReply,
  helpText,
  medsSummary,
  quickSummary,
  tasksSummary,
  whatsNewBroadcastKey,
  whatsNewSeenKey,
  whatsNewText,
} from '../lib/summary';
import type { NoteRow } from '../lib/types';
import { loadUserPrefs, saveUserPrefs, type UserPrefs } from '../lib/prefs';
import {
  TOPIC_PRESETS,
  TOPIC_ROLES,
  createTopicThreadStore,
  isIgnoredBotOrServiceMessage,
  isTopicThreadNotFoundError,
  isTopicsDisabledError,
  normalizeTopicThreadId,
  parseTopicRole,
  resolveThreadIdForRole,
  resolveTopicProfile,
  resolveTopicRole,
  sendTopicMessage,
  type TopicRole,
} from '../lib/topics';
import { nowIso, truncate, zonedParts } from '../lib/utils';

import { escapeAmpLtGt, markdownToTelegramHtml, safeAnswer, safeEdit, signalChatAction } from './formatting';
import { startTurnProgress } from './progress';
import {
  buildAgentDeepLinkKeyboard,
  buildSkillsInlineKeyboard,
  buildUndoWithAppKeyboard,
  getBackupInlineKeyboard,
  getCommandsKeyboard,
  getDashboardInlineKeyboard,
  getMainKeyboard,
  getOpenAppInlineKeyboard,
  getTriageInlineKeyboard,
  KEYBOARD_BALANCE,
  KEYBOARD_DEBTS,
  KEYBOARD_DIGEST,
  KEYBOARD_HELP,
  KEYBOARD_INBOX,
  KEYBOARD_MEDS,
  KEYBOARD_NEW,
  KEYBOARD_STATUS,
  KEYBOARD_TASKS,
  OPEN_APP_LABEL,
  type InlineKeyboardButton,
  type InlineKeyboardMarkup,
} from './keyboards';
// [public-only] Мастер онбординга и BYOK — фичи публичной редакции (HANDOFF §7.1).
import {
  applyMenuButton,
  checkAccess,
  createPresetAccounts,
  createSampleNote,
  createSampleTask,
  ensureUserProfile,
  exitOnboarding,
  loadUserLocale,
  parseBaseCurrencyChoice,
  resolveUserLocale,
  restartOnboarding,
  seedDemoWorkspace,
  sendOnboardingIntro,
  sendOnboardingPrompt,
  sendStartGreeting,
  sendWizardStep,
  setBaseCurrency,
  skipOnboarding,
  type OnboardingStep,
} from './onboarding';
import { getConfig } from '../lib/config';
import { getUser, listAllUsers, updateUser } from '../lib/dal/users';
import { getAllKeyboardLabels, normalizeLocale, SUPPORTED_LOCALES, t, type LocaleCode } from '../lib/i18n';
import {
  getAssistantName,
  getDefaultPersonaStyle,
  getOverlay,
  getOverlaySkills,
  isAutoWhatsNewEnabled,
  isTopicsUiHintsEnabled,
} from '../lib/overlay';
import { currentReplyThreadId, deferReplyNotice, endReplyTurn } from '../lib/reply_turn';
import { checkSpendLimit, SPEND_LIMIT_EXCEEDED_MESSAGE } from '../lib/billing';
import { decryptByok, encryptByok, hasSecureRandom, looksLikeApiKey } from '../lib/crypto';
import { normalizeApiKey } from '../lib/gemini';

import type { CallbackQuery, Message } from './message';

// ---------------------------------------------------------------------------
// Тексты
// ---------------------------------------------------------------------------

/** `/backup`: сообщение-статус перед сбором файла. */
export const BACKUP_STATUS_TEXT = '📦 Собираю архив бэкапа со всеми данными...';

/** `/backup`: сбор не удался (см. `send_backup_to_telegram` → `False`). */
export const BACKUP_FAILED_TEXT = '⚠️ Не удалось сформировать бэкап. Попробуй позже.';

/** `/consolidate`: сообщение-статус перед прогоном. */
export const CONSOLIDATE_STATUS_TEXT = '🧹 Запускаю разбор и консолидацию мыслей...';

/** `/triage` и `triage:inbox`: сообщение-статус перед разбором. */
export const TRIAGE_STATUS_TEXT = '🧠 Начинаю интеллектуальный разбор инбокса...';

/** `/triage`: разбирать нечего. */
export const TRIAGE_EMPTY_TEXT = '📥 **Инбокс пуст!**\n\nВсе мысли и задачи уже разобраны 🎉';

/** `/triage`, пока сервис инбокса не подключён (Т15). */
export const TRIAGE_UNAVAILABLE_TEXT =
  '🧠 Разбор инбокса будет доступен после подключения сервиса инбокса.';

/** Свободный текст, пока приём заметок не подключён (Т15). */
export const INGEST_UNAVAILABLE_TEXT =
  '📥 Инбокс пока не подключён — приём заметок включится вместе с сервисом инбокса.';

/** `/new` и фразы сброса контекста. */
export const RESET_TEXT =
  '🧹 **Контекст беседы сброшен!** Начинаем диалог с чистого листа.\n\n' +
  'Все твои задачи, финансы и заметки в базе данных сохранены и актуальны. Чем займёмся?';

/** Неизвестная слэш-команда. */
export const UNKNOWN_COMMAND_TEXT =
  '❓ Неизвестная команда. Введи /help чтобы увидеть список доступных команд или просто напиши мне сообщение.';

/** `/ask` без аргумента. */
export const ASK_HINT_TEXT =
  '💬 Напиши вопрос после команды, например:\n`/ask почему вырос расход за прошлую неделю?`';

/** «Открыть дашборд», когда `WEBAPP_URL` не задан. */
export const DASHBOARD_UNAVAILABLE_TEXT =
  '🚀 Дашборд пока не подключён: адрес Mini App не задан в окружении.';

/** Связывает ведущий эмодзи и стрелку с текстом кнопки через неразрывный пробел. */
function glueButtonLabel(label: string): string {
  return label.replace(/^(\S+)\s+/, '$1\u00A0').replace(/\s+›$/, '\u00A0›');
}

function formatMenuRows(locale: LocaleCode, rows: ReadonlyArray<ReadonlyArray<string>>): string[] {
  return rows.map((row) => row.map((key) => glueButtonLabel(t(locale, key))).join(' · '));
}

/** `/menu`: короткий перечень экранов двухслойной клавиатуры на языке пользователя. */
export function buildMenuText(locale: LocaleCode = 'ru'): string {
  const mainRows = formatMenuRows(locale, [
    ['keyboards.newSession', 'keyboards.skills', 'keyboards.status'],
    ['keyboards.diagnostics', 'keyboards.triage', 'keyboards.commands'],
  ]);
  const commandRows = formatMenuRows(locale, [
    ['keyboards.balance', 'keyboards.debts', 'keyboards.tasks'],
    ['keyboards.inbox', 'keyboards.digest', 'keyboards.meds'],
    ['keyboards.backlog', 'keyboards.backup', 'keyboards.byok'],
    ['keyboards.lang', 'keyboards.help'],
  ]);
  return [
    t(locale, 'keyboards.menuHeader'),
    '',
    ...mainRows,
    '',
    t(locale, 'keyboards.menuCommandsLayer', { commands: glueButtonLabel(t(locale, 'keyboards.commands')) }),
    ...commandRows,
    '',
    t(locale, 'keyboards.menuFooter'),
  ].join('\n');
}

/** `/menu`: совместимая константа для русской локали. */
export const MENU_TEXT = buildMenuText('ru');

/** Текст `/backlog`, когда очередь пуста (паритет с upstream). */
export const BACKLOG_EMPTY_TEXT =
  '📋 **Бэклог авто-эволюции пуст.**\n\n' +
  'Чтобы добавить идею или баг-репорт без расхода токенов, напиши:\n' +
  '• `идея: добавить фильтр по счетам`\n' +
  '• `баг: не сработала кнопка отмены`\n' +
  'Либо надиктуй голосом!';

/** Шапка `/backlog` с непустой очередью. */
export const BACKLOG_HEADER = '📋 **Бэклог авто-эволюции:**\n';

/** Подпись под списком `/backlog`. */
export const BACKLOG_FOOTER =
  '\n_Задачи из этого бэклога можно разбирать и реализовывать по приоритету._';

/** Шапка списка `/inbox`. */
export function inboxHeader(count: number): string {
  return `📥 <b>Входящие (ожидают разбора): ${count} шт.</b>\n`;
}

/** `/inbox`, когда разбирать нечего. */
export const INBOX_EMPTY_TEXT =
  '📥 <b>Инбокс пуст.</b>\n\nВсе мысли и заметки разобраны! Наговаривай или пиши новые в любой момент.';

/** Подпись под списком `/inbox`. */
export const INBOX_FOOTER = '\n<i>Нажми кнопку ниже для мгновенного разбора нейросетью:</i>';

// ---------------------------------------------------------------------------
// Швы (контракты для следующих задач)
// ---------------------------------------------------------------------------

/** Контекст приёма свободного текста в инбокс. */
export interface IngestContext {
  userId: number;
  chatId: number;
  /** Обрезанный текст сообщения. */
  text: string;
  /** Сообщение переслано из другого чата/канала. */
  forwarded: boolean;
  /** `message_id` исходного сообщения (для дедупликации в инбоксе). */
  messageId?: number;
  /** Цитата источника (например, транскрипция голосового). */
  prefixQuote?: string;
  /** Контекст сообщения, на которое отвечает пользователь (`quote` / `reply_to_message`). */
  replyContext?: string;
  /** Тип источника: текст, голос, фото. */
  source?: 'text' | 'voice' | 'photo';
  /** Момент старта пайплайна до STT/подготовки, мс (для расчёта оставшегося бюджета хода). */
  startedAtMs?: number;
  /** Ветка Forum Topics (`null`/undefined — General). */
  threadId?: number | null;
}

export type TextIngestHandler = (ctx: IngestContext) => Promise<void>;

/** Контекст запуска live-агента (`/ask`). */
export interface AgentRunContext {
  userId: number;
  chatId: number;
  text: string;
}

/** Возвращает готовый ответ для чата. */
export type AgentRunner = (ctx: AgentRunContext) => Promise<string>;

/** Результат разбора инбокса: сколько разобрали и готовый HTML-отчёт. */
export interface TriageOutcome {
  count: number;
  /** HTML-текст отчёта (шапка, действия, подпись). */
  text: string;
}

/** `null` — сервис разбора недоступен. */
export type TriageHandler = (userId: number) => Promise<TriageOutcome | null>;

/** `false` — бэкап собрать не удалось; исключение — сбой по дороге. */
export type BackupSender = (userId: number, chatId: number) => Promise<boolean>;

/** Ночная консолидация: нужен только текст для `✨ {message}`. */
export type ConsolidationRunner = (userId: number) => Promise<{ message: string }>;

export interface CallbackContext {
  userId: number;
  chatId: number;
  messageId: number;
  /** Полные `callback_data`. */
  data: string;
  firstName?: string;
  /** Ветка Forum Topics, из которой нажата кнопка (`null` для General). */
  threadId?: number | null;
}

export type CallbackHandler = (ctx: CallbackContext) => Promise<void>;

interface RouterSeams {
  ingest: TextIngestHandler | null;
  agent: AgentRunner | null;
  triage: TriageHandler | null;
  backup: BackupSender | null;
  consolidation: ConsolidationRunner | null;
  callbacks: Map<string, CallbackHandler>;
  callbacksByPrefix: Map<string, CallbackHandler>;
}

const seams: RouterSeams = {
  ingest: null,
  agent: null,
  triage: null,
  backup: null,
  consolidation: null,
  callbacks: new Map(),
  callbacksByPrefix: new Map(),
};

/** Подменяет приём текста (Т15). `null` — вернуть нейтральную заглушку. */
export function setTextIngestHandler(handler: TextIngestHandler | null): void {
  seams.ingest = handler;
}

/** Возвращает текущий обработчик приёма текста. */
export function getIngestHandler(): TextIngestHandler | null {
  return seams.ingest;
}

/** Подменяет live-агента `/ask`. `null` — вернуть `runAgent`. */
export function setAgentRunner(runner: AgentRunner | null): void {
  seams.agent = runner;
}

/** Подменяет разбор инбокса (Т15). `null` — вернуть «пока недоступно». */
export function setTriageHandler(handler: TriageHandler | null): void {
  seams.triage = handler;
}

/** Подменяет отправителя бэкапа. `null` — вернуть встроенный JSON-бэкап. */
export function setBackupSender(sender: BackupSender | null): void {
  seams.backup = sender;
}

/** Подменяет консолидацию. `null` — вернуть `runNightlyConsolidation`. */
export function setConsolidationRunner(runner: ConsolidationRunner | null): void {
  seams.consolidation = runner;
}

/**
 * Регистрирует обработчик callback-данных.
 *
 * `data`, оканчивающиеся на `:` (`nav:`), регистрируются как префикс: такой
 * обработчик получает всё, что начинается с этой строки, если точного
 * совпадения не нашлось.
 */
export function registerCallback(data: string, handler: CallbackHandler): void {
  if (!data) return;
  if (data.endsWith(':')) {
    seams.callbacksByPrefix.set(data, handler);
    return;
  }
  seams.callbacks.set(data, handler);
}

/** Снимает все подмены и возвращает поведение по умолчанию (тесты). */
export function resetRouterSeams(): void {
  seams.ingest = null;
  seams.agent = null;
  seams.triage = null;
  seams.backup = null;
  seams.consolidation = null;
  seams.callbacks.clear();
  seams.callbacksByPrefix.clear();
}

// ---------------------------------------------------------------------------
// Мелкие помощники
// ---------------------------------------------------------------------------

/**
 * Отправляет заглушки сбоя модели, отложенные за ход.
 *
 * Вызывается в конце `handlers/message.ts` (закрывает ход). Отложенная заглушка
 * уходит только если за ход не было ни одного другого ответа: детерминированный
 * путь (сводка, задача, заметка, напоминание) уже ответил пользователю.
 */
export async function flushReplyNotices(): Promise<void> {
  for (const notice of endReplyTurn()) {
    await safeAnswer(notice.chatId, notice.text, {
      replyMarkup: getMainKeyboard(),
      threadId: notice.threadId ?? null,
    });
  }
}

/** Сообщение ошибки так же, как Python печатает `{e}`. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function messageIdOf(result: unknown): number | null {
  if (typeof result !== 'object' || result === null) return null;
  const id = (result as { message_id?: unknown }).message_id;
  return typeof id === 'number' ? id : null;
}

async function sendTyping(chatId: number): Promise<void> {
  // Сигнал не ждём: зависший `sendChatAction` иначе съедает ход, а отменить его
  // в изоляте нечем — см. `signalChatAction` в `formatting.ts`.
  signalChatAction(chatId, 'typing');
}

async function answerCallback(
  callbackId: string,
  text?: string,
  options: { showAlert?: boolean } = {},
): Promise<void> {
  const params: Record<string, unknown> = { callback_query_id: callbackId };
  if (typeof text === 'string' && text.length > 0) params.text = text;
  if (options.showAlert === true) params.show_alert = true;
  try {
    await api.answerCallbackQuery(params);
  } catch {
    // Всплывающее окно — украшение: его сбой не должен ломать обработчик.
  }
}

/**
 * Bot API 10.4: подтверждение нажатия кнопки как эфемерное сообщение
 * (`ephemeral_message_parameters.callback_query_id`) — видно только нажавшему и
 * исчезает само, чат не засоряется. Если сервер/клиент отклонил параметр,
 * откатываемся на обычный ответ (toast `answerCallbackQuery`).
 *
 * Не использовать для подтверждения отката платежа: он остаётся обычным ответом,
 * чтобы след сохранялся в логе.
 */
async function confirmCallback(
  callbackId: string,
  chatId: number,
  text: string,
  threadId: number | null = currentReplyThreadId(),
): Promise<void> {
  const tid = normalizeTopicThreadId(threadId);
  try {
    await api.sendMessage({
      chat_id: chatId,
      text,
      ephemeral_message_parameters: { callback_query_id: callbackId },
      ...(tid !== null ? { message_thread_id: tid } : {}),
    });
  } catch {
    await answerCallback(callbackId, text);
    return;
  }
  // Гасим спиннер на кнопке (ответ без текста).
  await answerCallback(callbackId);
}

/** Python `str.splitlines()` без завершающего пустого элемента. */
const LINE_BREAK_PATTERN = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/;

export function splitLines(text: string): string[] {
  if (text === '') return [];
  return text.split(LINE_BREAK_PATTERN);
}

/** Переслано ли сообщение (любое из полей forward_*). */
export function isForwarded(message: Message): boolean {
  return Boolean(
    message.forward_origin ||
      message.forward_date ||
      message.forward_from ||
      message.forward_from_chat,
  );
}

/**
 * Достаёт текст цитаты (`quote.text`) или исходного сообщения (`reply_to_message`)
 * при ответе пользователя (reply), обрезая до `MAX_REPLY_CONTEXT_CHARS`.
 */
export function extractReplyContext(message: Message): string | undefined {
  const quoteText = typeof message.quote?.text === 'string' ? message.quote.text.trim() : '';
  const reply = message.reply_to_message;
  const replyText = typeof reply?.text === 'string' ? reply.text.trim() : '';
  const replyCaption = typeof reply?.caption === 'string' ? reply.caption.trim() : '';
  const mediaMarker =
    Array.isArray(reply?.photo) && reply.photo.length > 0
      ? '[фото]'
      : reply?.voice
        ? '[голосовое]'
        : reply?.document
          ? reply.document.file_name?.trim()
            ? `[документ: ${reply.document.file_name.trim()}]`
            : '[документ]'
          : '';
  const raw = quoteText || replyText || replyCaption || mediaMarker;
  if (!raw) return undefined;
  return truncate(raw, MAX_REPLY_CONTEXT_CHARS);
}

// ---------------------------------------------------------------------------
// Встроенный бэкап (JSON вместо zip)
// ---------------------------------------------------------------------------

/**
 * Собирает снимок данных и отправляет его документом.
 *
 * Подпись повторяет `send_backup_to_telegram` (счётчики и размер), но вместо
 * zip-архива уходит один JSON — он и есть полный формат восстановления.
 */
export async function sendJsonBackup(userId: number, chatId: number): Promise<boolean> {
  try {
    const backup = await exportUserData(userId);
    const bytes = new TextEncoder().encode(stringifyBackup(backup));
    const date = new Date().toISOString().slice(0, 10);
    const sizeKb = Number((bytes.byteLength / 1024).toFixed(1));
    const counts = backup.counts;

    const caption = [
      '📦 **Внеочередной бэкап данных**',
      '',
      `• 🎯 Задач: **${counts.tasks ?? 0}**`,
      `• 📝 Заметок: **${counts.notes ?? 0}**`,
      `• 💳 Транзакций: **${counts.transactions ?? 0}**`,
      `• 💰 Счетов: **${counts.accounts ?? 0}**`,
      `• 📑 Обязательств: **${counts.liabilities ?? 0}**`,
      `• 💊 Препаратов: **${counts.medications ?? 0}**`,
      '',
      `📁 Размер файла: \`${sizeKb} KB\``,
      '_Внутри: полный JSON для восстановления._',
    ].join('\n');

    await api.sendDocument({
      chat_id: chatId,
      document: new InputFile(bytes, `${getOverlay().manifest.brand.backupPrefix}-${date}.json`, { type: 'application/json' }),
      caption,
      parse_mode: 'Markdown',
    });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Команды
// ---------------------------------------------------------------------------

type CommandHandler = (userId: number, chatId: number) => Promise<void>;

async function handleStart(userId: number, chatId: number): Promise<void> {
  await sendStartGreeting(chatId, { withIntro: false, locale: await loadUserLocale(userId) });
}

async function handleBackup(userId: number, chatId: number): Promise<void> {
  signalChatAction(chatId, 'upload_document');
  const statusId = messageIdOf(await safeAnswer(chatId, BACKUP_STATUS_TEXT));

  try {
    const sender = seams.backup ?? sendJsonBackup;
    const success = await sender(userId, chatId);
    if (success) {
      if (statusId !== null) {
        try {
          await api.deleteMessage({ chat_id: chatId, message_id: statusId });
        } catch {
          // Статус не удалился — не беда, файл уже ушёл.
        }
      }
      return;
    }
    if (statusId !== null) await safeEdit(chatId, statusId, BACKUP_FAILED_TEXT);
  } catch (error) {
    if (statusId !== null) {
      await safeEdit(chatId, statusId, `⚠️ Ошибка при создании бэкапа: ${errorText(error)}`);
    }
  }
}

async function handleStatus(userId: number, chatId: number): Promise<void> {
  await sendTyping(chatId);
  try {
    await safeAnswer(chatId, await quickSummary(userId), { replyMarkup: getMainKeyboard() });
  } catch (error) {
    await safeAnswer(chatId, `⚠️ Не удалось сформировать сводку: ${errorText(error)}`, {
      replyMarkup: getMainKeyboard(),
    });
  }
}

async function handleBalance(userId: number, chatId: number): Promise<void> {
  await sendTyping(chatId);
  try {
    await safeAnswer(chatId, await balanceSummary(userId), { replyMarkup: getMainKeyboard() });
  } catch (error) {
    await safeAnswer(chatId, `⚠️ Не удалось получить балансы: ${errorText(error)}`, {
      replyMarkup: getMainKeyboard(),
    });
  }
}

async function handleDebts(userId: number, chatId: number): Promise<void> {
  await sendTyping(chatId);
  try {
    await safeAnswer(chatId, await debtsSummary(userId), { replyMarkup: getMainKeyboard() });
  } catch (error) {
    await safeAnswer(chatId, `⚠️ Не удалось получить обязательства: ${errorText(error)}`, {
      replyMarkup: getMainKeyboard(),
    });
  }
}

async function handleTasks(userId: number, chatId: number): Promise<void> {
  await sendTyping(chatId);
  try {
    await safeAnswer(chatId, await tasksSummary(userId), { replyMarkup: getMainKeyboard() });
  } catch (error) {
    await safeAnswer(chatId, `⚠️ Не удалось получить задачи: ${errorText(error)}`, {
      replyMarkup: getMainKeyboard(),
    });
  }
}

async function handleMeds(userId: number, chatId: number): Promise<void> {
  await sendTyping(chatId);
  const locale = await loadUserLocale(userId);
  try {
    await safeAnswer(chatId, await medsSummary(userId), {
      replyMarkup: getMainKeyboard(locale),
      keepReplyKeyboard: true,
    });
  } catch (error) {
    await safeAnswer(chatId, `⚠️ Не удалось получить расписание лекарств: ${errorText(error)}`, {
      replyMarkup: getMainKeyboard(locale),
      keepReplyKeyboard: true,
    });
  }
}

/**
 * Сводка по запросу: к тексту добавляется строка с местным временем запроса.
 *
 * Плановая сводка (`lib/reminders.ts`) этой строки не несёт, поэтому две
 * одинаковые суммы больше не выглядят как одно и то же сообщение, отправленное
 * дважды: видно, какая из них собрана по запросу.
 */
async function buildOnDemandDigest(userId: number): Promise<string> {
  const user = await getUser(userId);
  const timeZone = user?.timezone ?? 'UTC';
  const parts = zonedParts(new Date(), timeZone);
  const hh = String(parts.hour).padStart(2, '0');
  const mm = String(parts.minute).padStart(2, '0');
  const digest = await buildMorningDigest(userId);
  return `${digest}\n\n🕐 Запрошено вручную в ${hh}:${mm} (${timeZone}).`;
}

async function handleDigest(userId: number, chatId: number): Promise<void> {
  await sendTyping(chatId);
  const locale = await loadUserLocale(userId);
  try {
    await safeAnswer(chatId, await buildOnDemandDigest(userId), {
      replyMarkup: getBackupInlineKeyboard(locale),
    });
  } catch (error) {
    await safeAnswer(chatId, `⚠️ Не удалось составить утреннюю сводку: ${errorText(error)}`, {
      replyMarkup: getMainKeyboard(locale),
    });
    return;
  }

  // Ручная сводка ведёт себя как плановая: отдельным сообщением после неё идёт
  // «Проверка списаний». Её сбой не отменяет уже показанную сводку.
  try {
    await deliverLiabilityReview(userId, { chatId, ignoreQuietHours: true });
  } catch (err) {
    console.warn('digest: liability review failed', userId, err);
  }
}

async function handleHelp(userId: number, chatId: number): Promise<void> {
  const user = await getUser(userId);
  const overlay = getOverlay();
  const locale = normalizeLocale(user?.language, overlay.manifest.defaultLocale);
  const prefs = await loadUserPrefs(userId).catch((): UserPrefs => ({}));
  const rows: InlineKeyboardMarkup['inline_keyboard'] = [];
  if (isTopicsUiHintsEnabled(overlay.manifest.features) && !hasAllTopicBindings(prefs)) {
    rows.push([{ text: t(locale, 'help.btnSetupTopics'), callback_data: 'topics:setup' }]);
  }
  if (isAutoWhatsNewEnabled(overlay.manifest.features)) {
    rows.push([{ text: t(locale, 'help.btnWhatsNew'), callback_data: 'whatsnew:show' }]);
  }
  if (overlay.manifest.features.onboardingWizard) {
    rows.push([{ text: t(locale, 'help.btnRestartOnboarding'), callback_data: 'onboard:restart' }]);
  }
  const supportContact = overlay.manifest.brand.supportContact.trim();
  if (supportContact) {
    const handle = supportContact.replace(/^@/, '');
    rows.push([
      {
        text: t(locale, 'help.btnSupport', { supportContact }),
        url: `https://t.me/${handle}`,
      },
    ]);
  }
  await safeAnswer(chatId, helpText(locale), {
    replyMarkup: rows.length > 0 ? { inline_keyboard: rows } : getMainKeyboard(locale),
    keepReplyKeyboard: rows.length === 0,
  });
}

async function handleLang(userId: number, chatId: number): Promise<void> {
  const user = await getUser(userId);
  const locale = normalizeLocale(user?.language, getOverlay().manifest.defaultLocale);
  const keyboard: InlineKeyboardMarkup = {
    inline_keyboard: [
      [
        { text: t(locale, 'lang.buttonRu'), callback_data: 'lang:ru' },
        { text: t(locale, 'lang.buttonEn'), callback_data: 'lang:en' },
      ],
      [
        { text: t(locale, 'lang.buttonSr'), callback_data: 'lang:sr' },
        { text: t(locale, 'lang.buttonJa'), callback_data: 'lang:ja' },
      ],
    ],
  };
  await safeAnswer(chatId, t(locale, 'lang.prompt'), { replyMarkup: keyboard });
}

// [public-only] `/byok` снимает лимит $2 — есть только в публичной редакции.
async function handleByok(userId: number, chatId: number, keyArg?: string): Promise<void> {
  const locale = await loadUserLocale(userId);
  if (!getOverlay().manifest.features.byokCommand) {
    await safeAnswer(chatId, 'Команда /byok отключена в этой конфигурации.', {
      replyMarkup: getMainKeyboard(locale),
      keepReplyKeyboard: true,
    });
    return;
  }
  const cleanKey = (keyArg || '').trim();
  const lowered = cleanKey.toLowerCase();
  const isClear = ['clear', 'off', 'delete', 'удалить', 'сброс', 'очистить'].includes(lowered);

  if (isClear) {
    await updateUser(userId, { byok: null });
    await safeAnswer(
      chatId,
      '🔓 Персональный ключ удалён. Бот снова работает на общем ключе (лимит $2.00).',
      { replyMarkup: getMainKeyboard(locale), keepReplyKeyboard: true },
    );
    return;
  }

  if (!cleanKey) {
    const user = await getUser(userId);
    const hasKey = user !== null && user.byok !== null && Boolean(user.byok.ciphertext);
    let keyBroken = false;
    if (hasKey && user?.byok) {
      // Ключ хранится зашифрованным: если с момента сохранения сменился
      // MASTER_KEY, расшифровка даёт мусор. Тогда честно говорим об этом, а не
      // «всё подключено» — иначе бот молча тратит общий ключ.
      try {
        const plaintext = await decryptByok(userId, user.byok.ciphertext, user.byok.nonce);
        keyBroken = !looksLikeApiKey(plaintext.trim());
      } catch {
        keyBroken = true;
      }
    }
    const statusText = keyBroken
      ? '⚠️ **Сохранённый ключ не читается** (похоже, сменился MASTER_KEY после сохранения).\nСейчас используется общий ключ с лимитом $2.00. Пришли ключ заново: `/byok ВАШ_КЛЮЧ`, или убери его: `/byok clear`.'
      : hasKey
        ? '✅ **У вас уже подключен персональный ключ Gemini API (BYOK).**\nВсе лимиты расходов сняты.'
        : 'ℹ️ **Персональный ключ пока не подключен.** Используется общий ключ ($2.00 лимит).';
    const text =
      `${statusText}\n\n` +
      '🔑 **Как подключить свой ключ Google Gemini API:**\n' +
      '1. Получите бесплатный ключ в Google AI Studio:\nhttps://aistudio.google.com/app/apikey\n' +
      '2. Отправьте его боту командой:\n`/byok ВАШ_КЛЮЧ`\n' +
      '3. Убрать ключ и вернуться на общий: `/byok clear`\n\n' +
      'Ключ хранится зашифрованным (ChaCha20-Poly1305) и никогда не будет показан в чате. Он снимет все ограничения!';
    await safeAnswer(chatId, text, {
      replyMarkup: getMainKeyboard(locale),
      keepReplyKeyboard: true,
    });
    return;
  }

  const normKey = normalizeApiKey(cleanKey);
  if (!looksLikeApiKey(normKey)) {
    await safeAnswer(
      chatId,
      '⚠️ Некорректный формат ключа Gemini API. Ключ должен начинаться с `AIza...` или `AQ....` и содержать около 39–50 символов.',
      { replyMarkup: getMainKeyboard(locale), keepReplyKeyboard: true },
    );
    return;
  }

  if (!hasSecureRandom()) {
    await safeAnswer(
      chatId,
      '⚠️ Не удалось безопасно сохранить ключ Gemini API: платформа не предоставляет криптографический генератор случайных чисел. Текущий ключ не изменён.',
      { replyMarkup: getMainKeyboard(locale), keepReplyKeyboard: true },
    );
    return;
  }

  const config = await getConfig();
  const masterKey = config.masterKey || 'public-bot-master-key-32-chars-long';
  const sealed = await encryptByok(userId, normKey, { masterKey });
  await updateUser(userId, { byok: sealed });

  await safeAnswer(
    chatId,
    '🎉 **Ключ Google Gemini API успешно сохранён и зашифрован!**\n\n' +
      'Все лимиты расходов сняты. Запросы теперь выполняются напрямую через ваш персональный ключ.',
    { replyMarkup: getMainKeyboard(locale), keepReplyKeyboard: true },
  );
}

/**
 * `/menu` — показывает компактный Главный экран (Слой 1, 2×3) с кнопкой перехода
 * в «⌨️ Команды ›».
 */
async function handleMenu(userId: number, chatId: number): Promise<void> {
  const locale = await loadUserLocale(userId);
  await applyMenuButton(chatId, locale);
  await safeAnswer(chatId, buildMenuText(locale), {
    replyMarkup: getMainKeyboard(locale),
    keepReplyKeyboard: true,
  });
}

async function handleCommandsKeyboard(userId: number, chatId: number): Promise<void> {
  const locale = await loadUserLocale(userId);
  await safeAnswer(chatId, t(locale, 'keyboards.commandsPrompt'), {
    replyMarkup: getCommandsKeyboard(locale),
    keepReplyKeyboard: true,
  });
}

async function handleMainKeyboard(userId: number, chatId: number): Promise<void> {
  const locale = await loadUserLocale(userId);
  await safeAnswer(chatId, t(locale, 'keyboards.mainPrompt'), {
    replyMarkup: getMainKeyboard(locale),
    keepReplyKeyboard: true,
  });
}

/**
 * `/diagnostics` — что сломалось и сколько раз. Читает нормализованный журнал
 * (MU-3) и последний отказ модели по пользователю (`llm_last_failure:<uid>`,
 * старый глобальный ключ — только как короткий фолбэк); ничего не пишет.
 */
async function handleDiagnostics(userId: number, chatId: number): Promise<void> {
  await sendTyping(chatId);
  const locale = await loadUserLocale(userId);
  try {
    await safeAnswer(chatId, await diagnosticsReply(userId), {
      replyMarkup: getMainKeyboard(locale),
      keepReplyKeyboard: true,
    });
  } catch (error) {
    await safeAnswer(chatId, `⚠️ Не удалось прочитать журнал сбоев: ${errorText(error)}`, {
      replyMarkup: getMainKeyboard(locale),
      keepReplyKeyboard: true,
    });
  }
}

async function handleConsolidate(userId: number, chatId: number): Promise<void> {
  await sendTyping(chatId);
  const statusId = messageIdOf(await safeAnswer(chatId, CONSOLIDATE_STATUS_TEXT));

  try {
    const runner = seams.consolidation ?? ((id: number) => runNightlyConsolidation(id));
    const result = await runner(userId);
    if (statusId !== null) await safeEdit(chatId, statusId, `✨ ${result.message}`);
  } catch (error) {
    if (statusId !== null) {
      await safeEdit(chatId, statusId, `⚠️ Ошибка при консолидации: ${errorText(error)}`);
    }
  }
}

async function handleReset(
  userId: number,
  chatId: number,
  threadId: number | null = currentReplyThreadId(),
): Promise<void> {
  const tid = normalizeTopicThreadId(threadId);
  await createTopicThreadStore(tid).clear(userId);
  await patchAgentTurnState(userId, { confirmation: null }, Date.now(), tid);
  const locale = await loadUserLocale(userId);
  await safeAnswer(chatId, RESET_TEXT, {
    replyMarkup: getMainKeyboard(locale),
    keepReplyKeyboard: true,
    threadId: tid,
  });
}

async function handleBacklog(userId: number, chatId: number): Promise<void> {
  const locale = await loadUserLocale(userId);
  const items = await listItems(userId, { status: 'pending' });
  if (items.length === 0) {
    await safeAnswer(chatId, BACKLOG_EMPTY_TEXT, {
      replyMarkup: getMainKeyboard(locale),
      keepReplyKeyboard: true,
    });
    return;
  }

  const lines = [BACKLOG_HEADER];
  for (let index = 0; index < Math.min(items.length, 10); index += 1) {
    const item = items[index] as { category?: string; title?: string };
    const icon = item.category === 'bug' ? '🐛' : '💡';
    lines.push(`${index + 1}. ${icon} **${item.title ?? ''}**`);
  }
  lines.push(BACKLOG_FOOTER);

  await safeAnswer(chatId, lines.join('\n'), {
    replyMarkup: getMainKeyboard(locale),
    keepReplyKeyboard: true,
  });
}

/** Неразобранные заметки: DAL не умеет фильтровать по `processed_at` — фильтруем здесь. */
async function unprocessedNotes(userId: number, limit: number): Promise<NoteRow[]> {
  const notes = await listNotes(userId, { column: 'raw', limit: 50 });
  return notes.filter((note) => note.processedAt === null).slice(0, limit);
}

async function handleInbox(userId: number, chatId: number): Promise<void> {
  try {
    const items = await unprocessedNotes(userId, 10);
    if (items.length === 0) {
      await safeAnswer(chatId, INBOX_EMPTY_TEXT, {
        replyMarkup: getMainKeyboard(),
        isHtml: true,
      });
      return;
    }

    const lines = [inboxHeader(items.length)];
    for (let index = 0; index < items.length; index += 1) {
      const note = items[index] as NoteRow;
      const clean = (note.cleanText || note.rawText || '').trim();
      const escapedClean = escapeAmpLtGt(clean);
      const cleanLines = splitLines(clean);
      const firstLine = cleanLines.length > 0 ? (cleanLines[0] as string).trim() : 'Заметка';
      const escapedFirst = escapeAmpLtGt(firstLine);

      if (cleanLines.length > 1) {
        lines.push(`${index + 1}. 📝 <b>${escapedFirst}</b> (всего ${cleanLines.length} строк):`);
        lines.push(`<blockquote expandable>${escapedClean}</blockquote>`);
      } else {
        lines.push(`${index + 1}. 📝 ${escapedClean}`);
      }
    }
    lines.push(INBOX_FOOTER);

    await safeAnswer(chatId, lines.join('\n'), {
      replyMarkup: getTriageInlineKeyboard(),
      isHtml: true,
    });
  } catch (error) {
    await safeAnswer(chatId, `⚠️ Не удалось получить инбокс: ${errorText(error)}`, {
      replyMarkup: getMainKeyboard(),
    });
  }
}

function toSafeEditMarkdownHtml(markdown: string): string {
  const capped = truncate(markdown, 3200);
  const html = markdownToTelegramHtml(capped);
  if (html.length <= 3900) return html;
  return truncateSafeEscapedHtml(escapeAmpLtGt(capped), 3500);
}

async function defaultAgentTriage(
  userId: number,
  chatId: number,
  threadId: number | null = currentReplyThreadId(),
): Promise<TriageOutcome> {
  const tid = normalizeTopicThreadId(threadId);
  const pending = await unprocessedNotes(userId, 20);
  if (pending.length === 0) {
    return { count: 0, text: TRIAGE_EMPTY_TEXT };
  }

  const prompt =
    'Вызови read_skill("inbox-triage") и разбери необработанные входящие заметки пользователя. ' +
    'Явные дела переведи в задачи (add_task), идеи/заметки рассортируй (move_note), не удаляй фото и чеки без сверки. ' +
    'Верни короткую спокойную сводку разбора.';

  if (seams.agent) {
    const reply = await seams.agent({ userId, chatId, text: prompt });
    if (isLlmErrorReply(reply)) throw new Error(reply);
    return { count: pending.length, text: toSafeEditMarkdownHtml(reply) };
  }

  const spend = await checkSpendLimit(userId);
  if (!spend.allowed) {
    throw new Error(SPEND_LIMIT_EXCEEDED_MESSAGE);
  }

  const result = await runAgent({
    userId,
    text: prompt,
    threadId: tid,
    store: createTopicThreadStore(tid),
    skipJournal: true,
  });
  if (isLlmErrorReply(result.reply)) throw new Error(result.reply);
  return { count: pending.length, text: toSafeEditMarkdownHtml(result.reply) };
}

async function handleTriage(userId: number, chatId: number): Promise<void> {
  const tid = currentReplyThreadId();
  await sendTyping(chatId);
  const statusId = messageIdOf(await safeAnswer(chatId, TRIAGE_STATUS_TEXT));

  try {
    const outcome = seams.triage
      ? await seams.triage(userId)
      : await defaultAgentTriage(userId, chatId, tid);
    if (!outcome) {
      if (statusId !== null) await safeEdit(chatId, statusId, TRIAGE_UNAVAILABLE_TEXT);
      return;
    }
    if (statusId === null) return;
    if (outcome.count === 0) {
      await safeEdit(chatId, statusId, TRIAGE_EMPTY_TEXT);
      return;
    }
    await safeEdit(chatId, statusId, outcome.text, {
      isHtml: true,
      replyMarkup: getOpenAppInlineKeyboard(),
    });
  } catch (error) {
    if (statusId !== null) {
      await safeEdit(chatId, statusId, `⚠️ Ошибка при разборе инбокса: ${errorText(error)}`);
    }
  }
}

/** `/learn <правило>`: правило уходит в SQLite-директивы (рантайм-зеркало MEMORY.md). */
async function handleLearn(userId: number, chatId: number, text: string): Promise<void> {
  const rule = parseLearnCommand(text);
  if (!rule) {
    await safeAnswer(chatId, LEARN_USAGE_TEXT, { replyMarkup: getMainKeyboard() });
    return;
  }

  try {
    const result = await rememberRule(userId, rule);
    await safeAnswer(chatId, formatLearnedRuleReply(result), { replyMarkup: getMainKeyboard() });
  } catch (error) {
    await safeAnswer(chatId, `⚠️ Не удалось запомнить правило: ${errorText(error)}`, {
      replyMarkup: getMainKeyboard(),
    });
  }
}

async function handleAsk(
  userId: number,
  chatId: number,
  query: string,
  replyContext?: string,
  threadId: number | null = currentReplyThreadId(),
): Promise<void> {
  const tid = normalizeTopicThreadId(threadId);
  const effectiveQuery = query
    ? formatAgentQueryWithReply(query, replyContext)
    : replyContext
      ? formatAgentQueryWithReply('Разбери это сообщение и помоги по сути.', replyContext)
      : '';
  if (!effectiveQuery) {
    await safeAnswer(chatId, ASK_HINT_TEXT, { replyMarkup: getMainKeyboard(), threadId: tid });
    return;
  }

  const spend = await checkSpendLimit(userId);
  if (!spend.allowed) {
    await safeAnswer(chatId, SPEND_LIMIT_EXCEEDED_MESSAGE, {
      replyMarkup: getMainKeyboard(),
      threadId: tid,
    });
    return;
  }

  const progress = startTurnProgress({ chatId, userId, threadId: tid });
  await progress.begin();
  try {
    if (seams.agent) {
      const reply = await seams.agent({ userId, chatId, text: effectiveQuery });
      // Сбой модели откладываем до конца хода: если в том же ходе ушёл настоящий
      // ответ (сводка, напоминание), извинение уже не нужно (lib/reply_turn.ts).
      // Индикатор при этом просто исчезает: строка не висит и не спорит с ответом.
      if (isLlmErrorReply(reply)) {
        if (deferReplyNotice(chatId, reply, tid)) return;
        if (await progress.fail(reply)) return;
        await safeAnswer(chatId, reply, { replyMarkup: getMainKeyboard(), threadId: tid });
        return;
      }
      await safeAnswer(chatId, reply, { replyMarkup: getMainKeyboard(), threadId: tid });
      return;
    }

    const [locale, userPrefs] = await Promise.all([
      loadUserLocale(userId),
      loadUserPrefs(userId).catch((): UserPrefs => ({})),
    ]);
    const topicRole = resolveTopicRole(userPrefs, tid);
    const topicProfile = topicRole ? resolveTopicProfile(topicRole) : null;
    const result = await runAgent({
      userId,
      text: effectiveQuery,
      onProgress: progress.onProgress,
      threadId: tid,
      store: createTopicThreadStore(tid),
      ...(topicRole ? { topicRole } : {}),
      ...(topicProfile ? { mode: topicProfile.mode, toolAccess: topicProfile.toolAccess } : {}),
    });
    if (isLlmErrorReply(result.reply)) {
      if (deferReplyNotice(chatId, result.reply, tid)) return;
      if (await progress.fail(result.reply)) return;
      await safeAnswer(chatId, result.reply, {
        replyMarkup: buildAgentDeepLinkKeyboard(result.steps, locale) ?? getMainKeyboard(locale),
        threadId: tid,
      });
      return;
    }
    await safeAnswer(chatId, result.reply, {
      replyMarkup: buildAgentDeepLinkKeyboard(result.steps, locale) ?? getMainKeyboard(locale),
      threadId: tid,
    });
  } catch (error) {
    const text = `⚠️ Ошибка агента: ${errorText(error)}`;
    if (await progress.fail(text)) return;
    await safeAnswer(chatId, text, { replyMarkup: getMainKeyboard(), threadId: tid });
  } finally {
    // Строка гасится на любом выходе; после `fail()` она уже закрыта.
    await progress.finish();
  }
}

/**
 * `/skills` — петля скиллов для владельца: посмотреть полный текст, включить,
 * отклонить. Сокращений нет: только явные подкоманды, чтобы включение
 * сгенерированного текста никогда не было случайным.
 */
export const SKILLS_USAGE_TEXT = [
  'Как пользоваться скиллами:',
  '/skills — список с числами',
  '/skills show <id> — полный текст',
  '/skills activate <id> — включить (только владелец)',
  '/skills reject <id> — отклонить черновик',
].join('\n');

export type SkillsAction = 'list' | 'show' | 'activate' | 'reject';

export interface SkillsCommand {
  action: SkillsAction;
  id: number | null;
}

const SKILLS_SUBCOMMANDS: Record<string, Exclude<SkillsAction, 'list'>> = {
  show: 'show',
  показать: 'show',
  activate: 'activate',
  включить: 'activate',
  reject: 'reject',
  отклонить: 'reject',
};

/** Разбор `/skills …`. `null` — подкоманда неизвестна (нужна подсказка). */
export function parseSkillsCommand(text: string): SkillsCommand | null {
  const tokens = String(text ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length <= 1) return { action: 'list', id: null };

  const sub = rstripChars((tokens[1] ?? '').toLowerCase(), '?!.,;:');
  const action = SKILLS_SUBCOMMANDS[sub];
  if (!action) return null;

  const rawId = rstripChars((tokens[2] ?? '').toLowerCase(), '?!.,;:');
  const id = Number.parseInt(rawId, 10);
  return { action, id: Number.isFinite(id) && id > 0 ? id : null };
}

const SKILL_STATUS_KEYS: Record<string, string> = {
  pending: 'skills.statusPending',
  active: 'skills.statusActive',
  superseded: 'skills.statusSuperseded',
  rejected: 'skills.statusRejected',
};

const MAX_SAFE_EDIT_HTML_CHARS = 3400;

function parseStrictPositiveInt(raw: string): number | null {
  const clean = raw.trim();
  if (!/^\d+$/.test(clean)) return null;
  const parsed = Number.parseInt(clean, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Обрезает уже экранированный (`escapeAmpLtGt`) текст, не разрезая `&amp;`/`&lt;`/`&gt;`. */
function truncateSafeEscapedHtml(escaped: string, limit: number): string {
  if (escaped.length <= limit) return escaped;
  let cut = Math.max(0, limit - 2);
  const lastAmp = escaped.lastIndexOf('&', cut);
  if (lastAmp !== -1) {
    const semi = escaped.indexOf(';', lastAmp);
    if (semi === -1 || semi >= cut) cut = lastAmp;
  }
  return `${escaped.slice(0, cut)}\n…`;
}

/** Обрезает строку по границе слова (без висячих запятых и обрывков слов). */
function truncateAtWord(value: string, max: number): string {
  const clean = value.trim().replace(/\s+/g, ' ');
  if (clean.length <= max) return clean;
  const hard = Math.max(1, max - 1);
  let slice = clean.slice(0, hard);
  const spaceIdx = slice.lastIndexOf(' ');
  if (spaceIdx >= Math.floor(hard * 0.5)) {
    slice = slice.slice(0, spaceIdx);
  }
  slice = slice.replace(/[\s,;:\-—]+$/, '');
  return `${slice || clean.slice(0, hard)}…`;
}

async function renderSkillsOverview(
  userId: number,
  locale: LocaleCode,
): Promise<{ html: string; replyMarkup?: InlineKeyboardMarkup }> {
  const builtin = getOverlaySkills();
  const [userSkills, chapter] = await Promise.all([
    listAllUserSkills(userId),
    getChapter(userId, CUSTOM_INSTRUCTIONS_SLUG),
  ]);
  const directives = splitDirectives(chapter?.content ?? '');
  const style = directives.style || getDefaultPersonaStyle();
  const rulesCount = listRuleLines(directives.instructions).length;

  const footer = t(locale, 'skills.agentHint');
  const noteBlock = userSkills.length > 0 ? `<i>${escapeAmpLtGt(SKILL_CORRELATION_NOTE)}</i>` : '';
  const reservedTailLen =
    footer.length + (noteBlock ? noteBlock.length + 2 : 0) + 8;

  const lines: string[] = [
    t(locale, 'skills.header'),
    t(locale, 'skills.profileLine', { style: escapeAmpLtGt(style), rulesCount }),
    '',
    t(locale, 'skills.builtinHeader', { count: builtin.length }),
  ];

  let usedLen = lines.join('\n').length;
  const fitsLine = (line: string): boolean =>
    usedLen + 1 + line.length + reservedTailLen <= MAX_SAFE_EDIT_HTML_CHARS;

  if (builtin.length === 0) {
    lines.push(t(locale, 'skills.builtinEmpty'));
    usedLen += 1 + lines[lines.length - 1]!.length;
  } else {
    for (const s of builtin.slice(0, 8)) {
      const line = `• <code>${escapeAmpLtGt(s.id)}</code> — ${escapeAmpLtGt(truncateAtWord(s.description, 85))}`;
      if (!fitsLine(line)) break;
      lines.push(line);
      usedLen += 1 + line.length;
    }
  }

  lines.push('');
  const userHeader = t(locale, 'skills.userHeader', { count: userSkills.length });
  lines.push(userHeader);
  usedLen += 2 + userHeader.length;

  const pendingIds: number[] = [];
  if (userSkills.length === 0) {
    const emptyLine = t(locale, 'skills.userEmpty');
    lines.push(emptyLine);
  } else {
    for (const entry of userSkills.slice(0, 8)) {
      if (entry.row.status === 'pending') pendingIds.push(entry.row.id);
      const key = entry.spec?.key ?? '?';
      const version = entry.spec ? `v${entry.spec.version}` : 'v?';
      const statusKey = SKILL_STATUS_KEYS[entry.row.status];
      const statusLabel = statusKey ? t(locale, statusKey) : entry.row.status;
      const usageLine = t(locale, 'skills.usageLine', {
        uses: entry.usage.uses,
        views: entry.usage.views,
      });
      const line = `• #${entry.row.id} · <code>${escapeAmpLtGt(key)}</code> ${version} · ${escapeAmpLtGt(statusLabel)} (${escapeAmpLtGt(usageLine)})`;
      if (!fitsLine(line)) continue;
      lines.push(line);
      usedLen += 1 + line.length;
    }
    if (noteBlock) lines.push(noteBlock);
  }

  lines.push('');
  lines.push(footer);

  return {
    html: lines.join('\n'),
    replyMarkup: buildSkillsInlineKeyboard(pendingIds, locale),
  };
}

function buildSkillDetailKeyboard(
  skillId: number,
  status: string,
  locale: LocaleCode,
): InlineKeyboardMarkup {
  const actionRow: InlineKeyboardButton[] = [];
  if (status === 'pending' || status === 'superseded') {
    actionRow.push({
      text: t(locale, 'skills.btnActivate', { id: skillId }),
      callback_data: `skills:activate:${skillId}`,
    });
  }
  if (status === 'pending' || status === 'active') {
    actionRow.push({
      text: t(locale, 'skills.btnReject'),
      callback_data: `skills:reject:${skillId}`,
    });
  }
  const rows: InlineKeyboardButton[][] = [];
  if (actionRow.length > 0) rows.push(actionRow);
  rows.push([{ text: t(locale, 'skills.btnBack'), callback_data: 'skills:home' }]);
  return { inline_keyboard: rows };
}

async function handleSkills(userId: number, chatId: number, text: string): Promise<void> {
  await sendTyping(chatId);
  const locale = await loadUserLocale(userId);
  try {
    const command = parseSkillsCommand(text);
    if (!command) {
      await safeAnswer(chatId, SKILLS_USAGE_TEXT, { replyMarkup: getMainKeyboard(locale) });
      return;
    }

    if (command.action === 'list') {
      const overview = await renderSkillsOverview(userId, locale);
      await safeAnswer(chatId, overview.html, {
        isHtml: true,
        replyMarkup: overview.replyMarkup ?? getMainKeyboard(locale),
      });
      return;
    }

    if (command.id === null) {
      await safeAnswer(chatId, SKILLS_USAGE_TEXT, { replyMarkup: getMainKeyboard(locale) });
      return;
    }

    if (command.action === 'show') {
      const card = await formatSkillCard(userId, command.id);
      if (!card) {
        await safeAnswer(chatId, 'Скилл с таким номером не найден.', {
          replyMarkup: getMainKeyboard(locale),
        });
        return;
      }
      const item = await getEvolutionItem(userId, command.id);
      const replyMarkup = item ? buildSkillDetailKeyboard(command.id, item.status, locale) : getMainKeyboard(locale);
      await safeAnswer(chatId, card, { replyMarkup });
      return;
    }

    if (command.action === 'activate') {
      const result = await activateSkill(userId, command.id);
      if (!result.ok) {
        await safeAnswer(chatId, `⚠️ ${result.error}`, { replyMarkup: getMainKeyboard(locale) });
        return;
      }
      const key = parseSkillSpec(result.item.spec)?.key ?? 'скилл';
      await safeAnswer(
        chatId,
        `✅ Включено: ${key}. Процедура попадёт в промпт со следующего прогона.`,
        { replyMarkup: getMainKeyboard(locale) },
      );
      return;
    }

    const rejected = await rejectSkill(userId, command.id);
    await safeAnswer(
      chatId,
      rejected.ok
        ? `🚫 Скилл #${command.id} отклонён и в промпт не попадает.`
        : `⚠️ ${rejected.error}`,
      { replyMarkup: getMainKeyboard(locale) },
    );
  } catch (error) {
    await safeAnswer(chatId, `⚠️ Ошибка при работе со скиллами: ${errorText(error)}`, {
      replyMarkup: getMainKeyboard(locale),
    });
  }
}

async function handleOpenDashboard(chatId: number): Promise<void> {
  const keyboard = getOpenAppInlineKeyboard();
  if (!keyboard) {
    await safeAnswer(chatId, DASHBOARD_UNAVAILABLE_TEXT, { replyMarkup: getMainKeyboard() });
    return;
  }
  await safeAnswer(chatId, 'Открываю дашборд 👇', { replyMarkup: keyboard });
}

interface NamedCommand {
  handler: CommandHandler;
}

const handleByokSlash: CommandHandler = (u, c) => handleByok(u, c, '');
const handleSkillsSlash: CommandHandler = (u, c) => handleSkills(u, c, '/skills');
const handleLearnSlash: CommandHandler = (u, c) => handleLearn(u, c, '/learn');
const handleTalkSlash: CommandHandler = (u, c) => handleTalk(u, c, '/talk');
const handleTopicsSlash: CommandHandler = (u, c) => handleTopics(u, c, '/topics');
const handleWhatsNewSlash: CommandHandler = (u, c) => handleWhatsNew(u, c, '/whatsnew');

function hasAllTopicBindings(prefs: UserPrefs | null | undefined): boolean {
  const bindings = prefs?.topics?.bindings;
  if (!bindings) return false;
  return TOPIC_ROLES.every((role) => normalizeTopicThreadId(bindings[role]?.threadId) !== null);
}

function buildWhatsNewKeyboard(locale: LocaleCode, allTopicsBound: boolean): InlineKeyboardMarkup {
  const rows: InlineKeyboardMarkup['inline_keyboard'] = [];
  if (!allTopicsBound) {
    rows.push([{ text: t(locale, 'whatsnew.btnSetupTopics'), callback_data: 'topics:setup' }]);
  }
  rows.push([{ text: t(locale, 'whatsnew.btnHelp'), callback_data: 'whatsnew:help' }]);
  return { inline_keyboard: rows };
}

interface RoomWelcomeTarget {
  role: TopicRole;
  threadId: number;
  isNew: boolean;
}

async function setupTopicsForUser(
  userId: number,
  chatId: number,
  locale: LocaleCode,
): Promise<{
  reply: string;
  createdCount: number;
  roomsToWelcome: RoomWelcomeTarget[];
}> {
  const prefs = await loadUserPrefs(userId).catch((): UserPrefs => ({}));
  const bindings = { ...(prefs.topics?.bindings ?? {}) };
  const createdLines: string[] = [];
  const roomsToWelcome: RoomWelcomeTarget[] = [];
  let failedBotFather = false;
  let otherFailed = false;

  for (const role of TOPIC_ROLES) {
    const existing = bindings[role];
    const existingTid = existing ? normalizeTopicThreadId(existing.threadId) : null;
    if (existing && existingTid !== null) {
      if (!existing.welcomedAt) {
        roomsToWelcome.push({ role, threadId: existingTid, isNew: false });
      }
      continue;
    }
    const displayName = t(locale, `topics.role_${role}`);
    try {
      const created = await api.createForumTopic({
        chat_id: chatId,
        name: displayName,
        icon_color: TOPIC_PRESETS[role].iconColor,
      });
      const createdTid = normalizeTopicThreadId(created?.message_thread_id);
      if (createdTid !== null) {
        bindings[role] = { threadId: createdTid, name: displayName, createdAt: nowIso() };
        createdLines.push(`• <b>${escapeAmpLtGt(displayName)}</b> (<code>#${createdTid}</code>)`);
        roomsToWelcome.push({ role, threadId: createdTid, isNew: true });
      } else {
        otherFailed = true;
        break;
      }
    } catch (err) {
      if (isTopicsDisabledError(err)) {
        failedBotFather = true;
      } else {
        otherFailed = true;
      }
      break;
    }
  }

  if (createdLines.length > 0) {
    await saveUserPrefs(userId, {
      ...prefs,
      topics: {
        ...(prefs.topics ?? {}),
        routeProactivePushes: prefs.topics?.routeProactivePushes ?? true,
        bindings,
      },
    });
  }

  let reply: string;
  if (createdLines.length === 0 && !failedBotFather && !otherFailed) {
    reply =
      roomsToWelcome.length > 0
        ? t(locale, 'topics.setupWelcomesSent', { count: roomsToWelcome.length })
        : t(locale, 'topics.setupAlreadyDone');
  } else if (createdLines.length > 0 && !failedBotFather && !otherFailed) {
    reply = t(locale, 'topics.setupCreated', { list: createdLines.join('\n') });
  } else if (failedBotFather && createdLines.length === 0) {
    reply = t(locale, 'topics.botFatherHint');
  } else if (failedBotFather) {
    reply = `${t(locale, 'topics.setupPartial', { list: createdLines.join('\n') })}\n\n${t(locale, 'topics.botFatherHint')}`;
  } else if (createdLines.length > 0) {
    reply = t(locale, 'topics.setupPartial', { list: createdLines.join('\n') });
  } else {
    reply = t(locale, 'topics.botFatherHint');
  }

  return { reply, createdCount: createdLines.length, roomsToWelcome };
}

async function deliverRoomWelcomes(
  userId: number,
  chatId: number,
  locale: LocaleCode,
  rooms: ReadonlyArray<RoomWelcomeTarget>,
): Promise<void> {
  if (rooms.length === 0) return;

  const prefs = await loadUserPrefs(userId).catch((): UserPrefs => ({}));
  const bindings = { ...(prefs.topics?.bindings ?? {}) };
  let changed = false;

  for (const room of rooms) {
    const text = t(locale, `topics.welcome_${room.role}`);
    try {
      await api.sendMessage({
        chat_id: chatId,
        message_thread_id: room.threadId,
        text,
        parse_mode: 'HTML',
      });
      const prev = bindings[room.role];
      bindings[room.role] = {
        threadId: prev?.threadId ?? room.threadId,
        name: prev?.name ?? t(locale, `topics.role_${room.role}`),
        ...(prev?.createdAt ? { createdAt: prev.createdAt } : {}),
        welcomedAt: nowIso(),
      };
      changed = true;
    } catch (err) {
      if (!room.isNew && isTopicThreadNotFoundError(err)) {
        try {
          const displayName = t(locale, `topics.role_${room.role}`);
          const recreated = await api.createForumTopic({
            chat_id: chatId,
            name: displayName,
            icon_color: TOPIC_PRESETS[room.role].iconColor,
          });
          const newTid = normalizeTopicThreadId(recreated?.message_thread_id);
          if (newTid !== null) {
            bindings[room.role] = { threadId: newTid, name: displayName, createdAt: nowIso() };
            changed = true;
            await api.sendMessage({
              chat_id: chatId,
              message_thread_id: newTid,
              text,
              parse_mode: 'HTML',
            });
            bindings[room.role] = {
              ...bindings[room.role]!,
              welcomedAt: nowIso(),
            };
          }
        } catch {
          // не срываем общий ход, если пересоздание комнаты не удалось
        }
      }
      // приветствие внутри комнаты не должно срывать результат настройки
    }
  }

  if (changed) {
    await saveUserPrefs(userId, {
      ...prefs,
      topics: {
        ...(prefs.topics ?? {}),
        routeProactivePushes: prefs.topics?.routeProactivePushes ?? true,
        bindings,
      },
    });
  }
}

interface WhatsNewBroadcastState {
  releaseId: string;
  createdAt: number;
}

const WHATS_NEW_BROADCAST_TTL_MS = 10 * 60_000;

async function handleWhatsNew(
  userId: number,
  chatId: number,
  rawText: string,
  threadId: number | null = currentReplyThreadId(),
): Promise<void> {
  const tid = normalizeTopicThreadId(threadId);
  const locale = await loadUserLocale(userId);
  const trimmed = rawText.trim();
  const firstSpace = trimmed.search(/\s/);
  const arg = (firstSpace === -1 ? '' : trimmed.slice(firstSpace)).trim().toLowerCase();

  if (arg === 'broadcast' || arg === 'send' || arg === 'рассылка') {
    const config = await getConfig();
    if (!config.adminIds.includes(userId)) {
      await safeAnswer(chatId, t(locale, 'whatsnew.broadcastAdminOnly'), {
        replyMarkup: getMainKeyboard(locale),
        threadId: tid,
      });
      return;
    }

    const users = await listAllUsers();
    let eligibleCount = 0;
    for (const candidate of users) {
      if (candidate.onboardingStep === 'new') continue;
      const seen = await kvGet(whatsNewSeenKey(candidate.id));
      if (seen === CURRENT_RELEASE_ID) continue;
      eligibleCount += 1;
    }

    if (eligibleCount === 0) {
      await safeAnswer(chatId, t(locale, 'whatsnew.broadcastEmpty'), {
        replyMarkup: getMainKeyboard(locale),
        threadId: tid,
      });
      return;
    }

    const state: WhatsNewBroadcastState = {
      releaseId: CURRENT_RELEASE_ID,
      createdAt: Date.now(),
    };
    await kvSetJson(whatsNewBroadcastKey(userId), state);
    const preview = t(locale, 'whatsnew.broadcastPreview', {
      count: eligibleCount,
      preview: whatsNewText(locale),
    });
    const confirmKeyboard: InlineKeyboardMarkup = {
      inline_keyboard: [
        [
          {
            text: t(locale, 'whatsnew.btnBroadcastConfirm', { count: eligibleCount }),
            callback_data: 'whatsnew:broadcast_confirm',
          },
          {
            text: t(locale, 'whatsnew.btnBroadcastCancel'),
            callback_data: 'whatsnew:broadcast_cancel',
          },
        ],
      ],
    };
    await safeAnswer(chatId, preview, { replyMarkup: confirmKeyboard, threadId: tid });
    return;
  }

  const prefs = await loadUserPrefs(userId).catch((): UserPrefs => ({}));
  await kvSet(whatsNewSeenKey(userId), CURRENT_RELEASE_ID);
  await safeAnswer(chatId, whatsNewText(locale), {
    replyMarkup: buildWhatsNewKeyboard(locale, hasAllTopicBindings(prefs)),
    threadId: tid,
  });
}

/**
 * Мягкий разовый авто-показ сводки «Что нового» существующим пользователям:
 *  - только `onboardingStep === 'completed'`, регистрация до `CURRENT_RELEASE_CUTOFF_ISO`
 *    и не менее 60 с назад (защита тестовых юзеров с замороженными часами);
 *  - ровно один раз на `CURRENT_RELEASE_ID` (`kv` ключ `whats_new_seen:v1:<uid>`).
 */
export async function deliverWhatsNewQuietly(
  userId: number | undefined,
  chatId: number | undefined,
): Promise<void> {
  if (typeof userId !== 'number' || !Number.isFinite(userId)) return;
  if (typeof chatId !== 'number' || !Number.isFinite(chatId)) return;
  if (!isAutoWhatsNewEnabled()) return;
  try {
    const seen = await kvGet(whatsNewSeenKey(userId));
    if (seen === CURRENT_RELEASE_ID) return;

    const user = await getUser(userId);
    if (!user || user.onboardingStep !== 'completed') return;
    if (!user.createdAt || user.createdAt >= CURRENT_RELEASE_CUTOFF_ISO) return;
    const createdAtMs = Date.parse(user.createdAt);
    if (!Number.isFinite(createdAtMs) || Date.now() - createdAtMs < 60_000) return;

    await kvSet(whatsNewSeenKey(userId), CURRENT_RELEASE_ID);
    const locale = resolveUserLocale(user);
    const prefs = await loadUserPrefs(userId).catch((): UserPrefs => ({}));
    const targetThreadId = resolveThreadIdForRole(prefs, 'inbox');
    await sendTopicMessage(chatId, targetThreadId, {
      text: markdownToTelegramHtml(whatsNewText(locale)),
      parse_mode: 'HTML',
      reply_markup: buildWhatsNewKeyboard(locale, hasAllTopicBindings(prefs)),
    });
  } catch {
    // авто-показ релиза — вспомогательный шаг, не ломающий основной ответ
  }
}

async function handleTalk(
  userId: number,
  chatId: number,
  rawText: string,
  threadId: number | null = currentReplyThreadId(),
): Promise<void> {
  const tid = normalizeTopicThreadId(threadId);
  const locale = await loadUserLocale(userId);
  const firstSpace = rawText.search(/\s/);
  const arg = (firstSpace === -1 ? '' : rawText.slice(firstSpace)).trim().toLowerCase();
  const active = await isTalkModeActive(userId, Date.now(), tid);

  let replyKey: 'enabled' | 'disabled' | 'alreadyOn' | 'alreadyOff' | 'statusOn' | 'statusOff';
  if (arg === 'on' || arg === 'вкл' || arg === 'start' || arg === 'старт') {
    await enableTalkMode(userId, Date.now(), undefined, tid);
    replyKey = active ? 'alreadyOn' : 'enabled';
  } else if (
    arg === 'off' ||
    arg === 'выкл' ||
    arg === 'stop' ||
    arg === 'стоп' ||
    arg === 'exit' ||
    arg === 'выход'
  ) {
    if (active) await disableTalkMode(userId, tid);
    replyKey = active ? 'disabled' : 'alreadyOff';
  } else if (arg === 'status' || arg === 'статус') {
    replyKey = active ? 'statusOn' : 'statusOff';
  } else if (active) {
    await disableTalkMode(userId, tid);
    replyKey = 'disabled';
  } else {
    await enableTalkMode(userId, Date.now(), undefined, tid);
    replyKey = 'enabled';
  }

  await safeAnswer(chatId, t(locale, `talk.${replyKey}`), {
    replyMarkup: getMainKeyboard(locale),
    threadId: tid,
  });
}

async function handleTopics(
  userId: number,
  chatId: number,
  rawText: string,
  threadId: number | null = currentReplyThreadId(),
): Promise<void> {
  const tid = normalizeTopicThreadId(threadId);
  const locale = await loadUserLocale(userId);
  const trimmed = rawText.trim();
  const firstSpace = trimmed.search(/\s/);
  const rest = firstSpace === -1 ? '' : trimmed.slice(firstSpace).trim();
  const parts = rest ? rest.split(/\s+/) : [];
  const sub = (parts[0] ?? 'status').toLowerCase();
  const arg = parts[1] ?? '';

  if (sub === 'setup' || sub === 'создать' || sub === 'настроить') {
    const { reply, roomsToWelcome } = await setupTopicsForUser(userId, chatId, locale);
    await safeAnswer(chatId, reply, {
      isHtml: true,
      replyMarkup: getMainKeyboard(locale),
      threadId: tid,
    });
    await deliverRoomWelcomes(userId, chatId, locale, roomsToWelcome);
    return;
  }

  if (sub === 'welcome' || sub === 'welcomes' || sub === 'приветствие' || sub === 'приветствия') {
    const prefs = await loadUserPrefs(userId).catch((): UserPrefs => ({}));
    const boundRooms: RoomWelcomeTarget[] = [];
    for (const role of TOPIC_ROLES) {
      const boundTid = normalizeTopicThreadId(prefs.topics?.bindings?.[role]?.threadId);
      if (boundTid !== null) {
        boundRooms.push({ role, threadId: boundTid, isNew: false });
      }
    }
    if (boundRooms.length === 0) {
      await safeAnswer(chatId, t(locale, 'topics.welcomeNoRooms'), {
        isHtml: true,
        replyMarkup: getMainKeyboard(locale),
        threadId: tid,
      });
      return;
    }
    await safeAnswer(chatId, t(locale, 'topics.welcomesResent', { count: boundRooms.length }), {
      isHtml: true,
      replyMarkup: getMainKeyboard(locale),
      threadId: tid,
    });
    await deliverRoomWelcomes(userId, chatId, locale, boundRooms);
    return;
  }

  if (sub === 'bind' || sub === 'привязать') {
    if (tid === null) {
      await safeAnswer(chatId, t(locale, 'topics.needTopic'), {
        isHtml: true,
        replyMarkup: getMainKeyboard(locale),
        threadId: null,
      });
      return;
    }
    const role = parseTopicRole(arg);
    if (!role) {
      await safeAnswer(chatId, t(locale, 'topics.invalidRole'), {
        isHtml: true,
        replyMarkup: getMainKeyboard(locale),
        threadId: tid,
      });
      return;
    }

    const prefs = await loadUserPrefs(userId).catch((): UserPrefs => ({}));
    const bindings = { ...(prefs.topics?.bindings ?? {}) };
    for (const existingRole of TOPIC_ROLES) {
      const candidate = bindings[existingRole];
      if (candidate && normalizeTopicThreadId(candidate.threadId) === tid) {
        delete bindings[existingRole];
      }
    }
    const roleLabel = t(locale, `topics.role_${role}`);
    bindings[role] = { threadId: tid, name: roleLabel, createdAt: nowIso() };
    await saveUserPrefs(userId, {
      ...prefs,
      topics: {
        ...(prefs.topics ?? {}),
        routeProactivePushes: prefs.topics?.routeProactivePushes ?? true,
        bindings,
      },
    });
    await safeAnswer(chatId, t(locale, 'topics.bound', { threadId: tid, role: escapeAmpLtGt(roleLabel) }), {
      isHtml: true,
      replyMarkup: getMainKeyboard(locale),
      threadId: tid,
    });
    return;
  }

  if (sub === 'unbind' || sub === 'отвязать') {
    const prefs = await loadUserPrefs(userId).catch((): UserPrefs => ({}));
    const bindings = { ...(prefs.topics?.bindings ?? {}) };
    let role: TopicRole | null = null;
    if (arg) {
      role = parseTopicRole(arg);
      if (!role) {
        await safeAnswer(chatId, t(locale, 'topics.invalidRole'), {
          isHtml: true,
          replyMarkup: getMainKeyboard(locale),
          threadId: tid,
        });
        return;
      }
    } else {
      role = resolveTopicRole(prefs, tid);
    }

    if (!role || !bindings[role]) {
      await safeAnswer(chatId, t(locale, 'topics.notBound'), {
        isHtml: true,
        replyMarkup: getMainKeyboard(locale),
        threadId: tid,
      });
      return;
    }

    delete bindings[role];
    const nextTopics = {
      ...(prefs.topics ?? {}),
      bindings: Object.keys(bindings).length > 0 ? bindings : undefined,
    };
    await saveUserPrefs(userId, {
      ...prefs,
      topics: nextTopics,
    });
    const roleLabel = t(locale, `topics.role_${role}`);
    await safeAnswer(chatId, t(locale, 'topics.unbound', { role: escapeAmpLtGt(roleLabel) }), {
      isHtml: true,
      replyMarkup: getMainKeyboard(locale),
      threadId: tid,
    });
    return;
  }

  // status (по умолчанию)
  const prefs = await loadUserPrefs(userId).catch((): UserPrefs => ({}));
  const currentRole = resolveTopicRole(prefs, tid);
  const currentLine =
    tid === null
      ? t(locale, 'topics.currentGeneral')
      : currentRole
        ? t(locale, 'topics.currentRole', {
            role: escapeAmpLtGt(t(locale, `topics.role_${currentRole}`)),
            threadId: tid,
          })
        : t(locale, 'topics.currentUnbound', { threadId: tid });

  const roleLines = TOPIC_ROLES.map((role) => {
    const binding = prefs.topics?.bindings?.[role];
    const boundTid = normalizeTopicThreadId(binding?.threadId);
    const roleLabel = escapeAmpLtGt(t(locale, `topics.role_${role}`));
    return boundTid !== null
      ? t(locale, 'topics.boundLine', { role: roleLabel, threadId: boundTid })
      : t(locale, 'topics.unboundLine', { role: roleLabel });
  });

  const text = [t(locale, 'topics.header'), currentLine, '', ...roleLines, '', t(locale, 'topics.usage')].join(
    '\n',
  );
  await safeAnswer(chatId, text, {
    isHtml: true,
    replyMarkup: getMainKeyboard(locale),
    threadId: tid,
  });
}

/** Слэш-команды и их алиасы: токен без `/` и без `@botname`. */
const SLASH_COMMANDS: Record<string, NamedCommand> = {
  start: { handler: handleStart },
  menu: { handler: handleMenu },
  меню: { handler: handleMenu },
  backup: { handler: handleBackup },
  export: { handler: handleBackup },
  status: { handler: handleStatus },
  summary: { handler: handleStatus },
  статус: { handler: handleStatus },
  сводка: { handler: handleStatus },
  balance: { handler: handleBalance },
  fin: { handler: handleBalance },
  баланс: { handler: handleBalance },
  счета: { handler: handleBalance },
  debts: { handler: handleDebts },
  liabilities: { handler: handleDebts },
  долги: { handler: handleDebts },
  кредиты: { handler: handleDebts },
  обязательства: { handler: handleDebts },
  tasks: { handler: handleTasks },
  todo: { handler: handleTasks },
  задачи: { handler: handleTasks },
  дела: { handler: handleTasks },
  meds: { handler: handleMeds },
  medications: { handler: handleMeds },
  лекарства: { handler: handleMeds },
  аптечка: { handler: handleMeds },
  digest: { handler: handleDigest },
  дайджест: { handler: handleDigest },
  help: { handler: handleHelp },
  commands: { handler: handleHelp },
  помощь: { handler: handleHelp },
  справка: { handler: handleHelp },
  consolidate: { handler: handleConsolidate },
  diagnostics: { handler: handleDiagnostics },
  диагностика: { handler: handleDiagnostics },
  new: { handler: handleReset },
  reset: { handler: handleReset },
  clear: { handler: handleReset },
  сброс: { handler: handleReset },
  backlog: { handler: handleBacklog },
  evolution: { handler: handleBacklog },
  бэклог: { handler: handleBacklog },
  эволюция: { handler: handleBacklog },
  inbox: { handler: handleInbox },
  буфер: { handler: handleInbox },
  инбокс: { handler: handleInbox },
  входящие: { handler: handleInbox },
  triage: { handler: handleTriage },
  разобрать: { handler: handleTriage },
  разбор: { handler: handleTriage },
  триаж: { handler: handleTriage },
  byok: { handler: handleByokSlash },
  ключ: { handler: handleByokSlash },
  lang: { handler: handleLang },
  language: { handler: handleLang },
  язык: { handler: handleLang },
  jezik: { handler: handleLang },
  言語: { handler: handleLang },
  skills: { handler: handleSkillsSlash },
  скиллы: { handler: handleSkillsSlash },
  learn: { handler: handleLearnSlash },
  запомни: { handler: handleLearnSlash },
  правило: { handler: handleLearnSlash },
  rule: { handler: handleLearnSlash },
  talk: { handler: handleTalkSlash },
  поговорить: { handler: handleTalkSlash },
  разговор: { handler: handleTalkSlash },
  болтать: { handler: handleTalkSlash },
  chat: { handler: handleTalkSlash },
  topics: { handler: handleTopicsSlash },
  топики: { handler: handleTopicsSlash },
  ветки: { handler: handleTopicsSlash },
  комнаты: { handler: handleTopicsSlash },
  whatsnew: { handler: handleWhatsNewSlash },
  новости: { handler: handleWhatsNewSlash },
  обновления: { handler: handleWhatsNewSlash },
  changelog: { handler: handleWhatsNewSlash },
};

// ---------------------------------------------------------------------------
// Меню команд Telegram (`setMyCommands`)
// ---------------------------------------------------------------------------

/**
 * Имя команды в меню: только латиница, цифры и `_` (требование Bot API).
 * Кириллические алиасы роутера (`/баланс`) в меню не попадают — Telegram их
 * не принимает, а знание о них у пользователя остаётся через `/help`.
 */
const TELEGRAM_COMMAND_NAME = /^[a-z0-9_]{1,32}$/;

/** `/start` в меню не нужен: Telegram показывает его отдельной строкой сам. */
const MENU_HIDDEN_COMMANDS: ReadonlySet<string> = new Set(['start']);

/** Ключ `kv`: какая версия списка команд уже отправлена в Telegram. */
export const COMMAND_MENU_KV_KEY = 'bot_commands:version:v2';

export interface BotMenuCommand {
  command: string;
  description: string;
}

/**
 * Первичные имена команд из `SLASH_COMMANDS`, пригодные для меню Telegram.
 *
 * Один источник правды: список собирается из той же таблицы, что и маршрутизация,
 * поэтому «команда есть в меню, но не работает» (или наоборот) не появится.
 * Порядок — порядок объявления; первое латинское имя каждого обработчика
 * становится именем команды, его алиасы (`status`/`summary`, `backup`/`export`,
 * `lang`/`language`, `tasks`/`todo`, …) в меню не попадают вовсе.
 */
export function primaryCommandNames(): string[] {
  const seen = new Set<CommandHandler>();
  const names: string[] = [];
  for (const [name, entry] of Object.entries(SLASH_COMMANDS)) {
    if (MENU_HIDDEN_COMMANDS.has(name)) continue;
    if (!TELEGRAM_COMMAND_NAME.test(name)) continue;
    if (seen.has(entry.handler)) continue;
    seen.add(entry.handler);
    names.push(name);
  }
  return names;
}

/** Список меню для одной локали: имена из роутера, описания из `locales/*.json`. */
export function botMenuCommands(locale: LocaleCode): BotMenuCommand[] {
  return primaryCommandNames().map((name) => ({
    command: name,
    description: t(locale, `commands.${name}`),
  }));
}

/** Меню всех четырёх локалей в фиксированном порядке (`SUPPORTED_LOCALES`). */
export function commandMenuByLocale(): Record<LocaleCode, BotMenuCommand[]> {
  const menu = {} as Record<LocaleCode, BotMenuCommand[]>;
  for (const locale of SUPPORTED_LOCALES) menu[locale] = botMenuCommands(locale);
  return menu;
}

/**
 * FNV-1a (32 бита) — короткая версия списка, по которой работает гард.
 * Криптостойкость здесь не нужна: это только «список изменился или нет».
 */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Версия меню: любая правка имён, описаний или набора локалей её меняет. */
export function commandMenuVersion(menu: Record<LocaleCode, BotMenuCommand[]>): string {
  return fnv1a(JSON.stringify(menu));
}

/**
 * Публикует меню команд: `setMyCommands` один раз на версию списка.
 *
 * Гард — `kv` (`COMMAND_MENU_KV_KEY`), без таймеров и без фонового процесса:
 * версия считается из готового payload'а (имена + описания всех локалей), так
 * что правка любой строки в `locales/*.json` сама поднимает версию. Ключ
 * пишется только после того, как прошли все вызовы: частичный сбой оставляет
 * гард открытым, и следующее касание бота повторяет публикацию.
 *
 * Публикуются пять наборов: четыре локали (`language_code`) и **default scope**
 * без `language_code` — его видит любой пользователь, чей язык Telegram вне
 * `ru/en/sr/ja`; он собирается из локали по умолчанию оверлея. Без него такие
 * пользователи остались бы на замороженном списке из BotFather, который код
 * больше никогда не обновит.
 *
 * Ничего не бросает: меню — украшение, ход пользователя не должен ломаться
 * из-за Bot API или хранилища (тот же контракт, что у индикатора,
 * `handlers/progress.ts`).
 */
export async function syncCommandMenu(): Promise<void> {
  try {
    const menu = commandMenuByLocale();
    const version = commandMenuVersion(menu);
    if ((await kvGet(COMMAND_MENU_KV_KEY)) === version) return;

    for (const locale of SUPPORTED_LOCALES) {
      await api.setMyCommands({ commands: menu[locale], language_code: locale });
    }
    const fallback = normalizeLocale(getOverlay().manifest.defaultLocale, 'ru');
    await api.setMyCommands({ commands: menu[fallback] });
    await kvSet(COMMAND_MENU_KV_KEY, version);
  } catch {
    // меню — украшение: сбой Bot API или хранилища не должен ломать ход
  }
}

/** Подписи reply-клавиатуры и русские слова-команды. */
function bareWordCommands(): Record<string, CommandHandler> {
  const map: Record<string, CommandHandler> = {};
  const register = (label: string, handler: CommandHandler): void => {
    map[label.toLowerCase()] = handler;
  };

  for (const label of getAllKeyboardLabels('status')) register(label, handleStatus);
  for (const label of getAllKeyboardLabels('balance')) register(label, handleBalance);
  for (const label of getAllKeyboardLabels('debts')) register(label, handleDebts);
  for (const label of getAllKeyboardLabels('tasks')) register(label, handleTasks);
  for (const label of getAllKeyboardLabels('meds')) register(label, handleMeds);
  for (const label of getAllKeyboardLabels('digest')) register(label, handleDigest);
  for (const label of getAllKeyboardLabels('inbox')) register(label, handleInbox);
  for (const label of getAllKeyboardLabels('newSession')) register(label, handleReset);
  for (const label of getAllKeyboardLabels('help')) register(label, handleHelp);
  for (const label of getAllKeyboardLabels('skills')) register(label, handleSkillsSlash);
  for (const label of getAllKeyboardLabels('diagnostics')) register(label, handleDiagnostics);
  for (const label of getAllKeyboardLabels('triage')) register(label, handleTriage);
  for (const label of getAllKeyboardLabels('commands')) register(label, handleCommandsKeyboard);
  for (const label of getAllKeyboardLabels('backlog')) register(label, handleBacklog);
  for (const label of getAllKeyboardLabels('backup')) register(label, handleBackup);
  for (const label of getAllKeyboardLabels('byok')) register(label, handleByokSlash);
  for (const label of getAllKeyboardLabels('lang')) register(label, handleLang);
  for (const label of getAllKeyboardLabels('back')) register(label, handleMainKeyboard);
  for (const loc of SUPPORTED_LOCALES) {
    register(t(loc, 'keyboards.openApp'), (_userId: number, chatId: number) => handleOpenDashboard(chatId));
  }

  const words: Record<string, CommandHandler> = {
    статус: handleStatus,
    сводка: handleStatus,
    баланс: handleBalance,
    долги: handleDebts,
    задачи: handleTasks,
    аптечка: handleMeds,
    лекарства: handleMeds,
    дайджест: handleDigest,
    инбокс: handleInbox,
    буфер: handleInbox,
    входящие: handleInbox,
    raw: handleInbox,
    'что в raw': handleInbox,
    'что в инбоксе': handleInbox,
    'что в буфере': handleInbox,
    'что во входящих': handleInbox,
    'покажи raw': handleInbox,
    'покажи инбокс': handleInbox,
    'покажи буфер': handleInbox,
    'покажи входящие': handleInbox,
    'разобрать инбокс': handleTriage,
    разобрать: handleTriage,
    разбор: handleTriage,
    триаж: handleTriage,
    помощь: handleHelp,
    справка: handleHelp,
    меню: handleMenu,
    сброс: handleReset,
    byok: handleByokSlash,
    ключ: handleByokSlash,
  };
  for (const [word, handler] of Object.entries(words)) map[word] = handler;

  return map;
}

const BARE_WORDS = bareWordCommands();

/** Фразы сброса беседы (без слэша). */
const RESET_PHRASES = new Set([
  'начни новую сессию',
  'новая сессия',
  'сбрось контекст',
  'начни с чистого листа',
  'сброс контекста',
]);

/** Python `str.rstrip(chars)` — срезает ЛЮБЫЕ из символов в хвосте. */
function rstripChars(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1] as string)) end -= 1;
  return text.slice(0, end);
}

// ---------------------------------------------------------------------------
// Маршрутизация сообщений
// ---------------------------------------------------------------------------

/** Полный путь текстового сообщения: доступ → онбординг → команды → инбокс. */
export async function routeMessage(message: Message): Promise<void> {
  const from = message.from;
  if (!from) return;
  if (isIgnoredBotOrServiceMessage(message)) return;

  const userId = from.id;
  const chatId = message.chat.id;
  const threadId = normalizeTopicThreadId(message.message_thread_id);

  const access = await checkAccess(userId, { kind: 'message' });
  if (!access.allowed) {
    if (access.reply) {
      await safeAnswer(chatId, access.reply, { replyMarkup: getMainKeyboard(), threadId });
    }
    return;
  }

  const { isNew, user } = await ensureUserProfile(
    userId,
    from.first_name ?? null,
    from.language_code ?? null,
  );
  const replyContext = extractReplyContext(message);

  if (message.voice) {
    await handleVoiceMessage(
      userId,
      chatId,
      message.voice,
      message.message_id,
      replyContext,
      isForwarded(message),
      threadId,
    );
    return;
  }

  if (message.photo && message.photo.length > 0) {
    await handlePhotoMessage(
      userId,
      chatId,
      message.photo,
      message.caption,
      message.message_id,
      isForwarded(message),
      {
        messageDate: message.date,
        forwardDate: message.forward_date,
        ...(replyContext ? { replyContext } : {}),
        ...(threadId !== null ? { threadId } : {}),
      },
    );
    return;
  }

  // Документ проверяется ПОСЛЕ гейта доступа: неавторизованный файл не должен
  // даже скачиваться. Картинка идёт фото-путём, остальное — в инбокс как есть.
  if (message.document) {
    await handleDocumentMessage(
      userId,
      chatId,
      message.document,
      message.caption,
      message.message_id,
      isForwarded(message),
      {
        messageDate: message.date,
        forwardDate: message.forward_date,
        ...(replyContext ? { replyContext } : {}),
        ...(threadId !== null ? { threadId } : {}),
      },
    );
    return;
  }

  const rawText =
    typeof message.text === 'string'
      ? message.text
      : typeof message.caption === 'string'
        ? message.caption
        : '';
  const userText = rawText.trim();
  const lowerText = userText.toLowerCase();

  if (isNew || user.onboardingStep === 'new') {
    const locale = resolveUserLocale(user);
    await applyMenuButton(chatId, locale);
    if (lowerText === '/start' || lowerText.startsWith('/start@') || lowerText.startsWith('/start ') || !userText) {
      await sendStartGreeting(chatId, { withIntro: false, locale });
      await sendOnboardingPrompt(chatId, locale);
      return;
    }
    await sendOnboardingPrompt(chatId, locale);
    return;
  }

  const forwarded = isForwarded(message);

  if (!forwarded) {
    // 1. Подписи клавиатуры и слова-команды.
    const cleanText = rstripChars(lowerText.trim(), '?!.,;: ');
    const bareHandler = BARE_WORDS[cleanText];
    if (bareHandler) {
      await bareHandler(userId, chatId);
      return;
    }

    // 2. Слэш-команды и алиасы.
    if (userText.startsWith('/')) {
      const firstToken = userText.split(/\s+/)[0] ?? '';
      const token = rstripChars(
        firstToken.slice(1).split('@')[0]?.toLowerCase() ?? '',
        '?!.,;: ',
      );

      if (lowerText.startsWith('/byok') || lowerText.startsWith('/ключ')) {
        const firstSpace = userText.search(/\s/);
        const query = firstSpace === -1 ? '' : userText.slice(firstSpace).trim();
        await handleByok(userId, chatId, query);
        return;
      }

      if (lowerText.startsWith('/ask') || lowerText.startsWith('/agent') || lowerText.startsWith('/агент')) {
        const firstSpace = userText.search(/\s/);
        const query = firstSpace === -1 ? '' : userText.slice(firstSpace).trim();
        await handleAsk(userId, chatId, query, replyContext, threadId);
        return;
      }

      if (token === 'learn' || token === 'запомни' || token === 'правило' || token === 'rule') {
        await handleLearn(userId, chatId, userText);
        return;
      }

      // Скиллы: подкоманды (`show|activate|reject`) разбирает сам обработчик,
      // поэтому перехват идёт до общей таблицы слэш-команд.
      if (token === 'skills' || token === 'скиллы') {
        await handleSkills(userId, chatId, userText);
        return;
      }

      if (
        token === 'talk' ||
        token === 'поговорить' ||
        token === 'разговор' ||
        token === 'болтать' ||
        token === 'chat'
      ) {
        await handleTalk(userId, chatId, userText, threadId);
        return;
      }

      if (
        token === 'topics' ||
        token === 'топики' ||
        token === 'ветки' ||
        token === 'комнаты'
      ) {
        await handleTopics(userId, chatId, userText, threadId);
        return;
      }

      if (
        token === 'whatsnew' ||
        token === 'новости' ||
        token === 'обновления' ||
        token === 'changelog'
      ) {
        await handleWhatsNew(userId, chatId, userText, threadId);
        return;
      }

      if (token === 'new' || token === 'reset' || token === 'clear' || token === 'сброс') {
        await handleReset(userId, chatId, threadId);
        return;
      }

      const command = SLASH_COMMANDS[token];
      if (command) {
        await command.handler(userId, chatId);
        return;
      }

      await safeAnswer(chatId, UNKNOWN_COMMAND_TEXT, {
        replyMarkup: getMainKeyboard(),
        threadId,
      });
      return;
    }

    // 3. Фразы сброса контекста.
    if (RESET_PHRASES.has(rstripChars(lowerText, '!.,'))) {
      await handleReset(userId, chatId, threadId);
      return;
    }

    // 4. Fast-path бэклога эволюции (без токенов модели).
    const evolution = await handleEvolutionCommand(userId, userText);
    if (evolution) {
      await safeAnswer(chatId, evolution.reply, {
        replyMarkup: getMainKeyboard(),
        threadId,
      });
      return;
    }
  }

  // 5. Всё остальное (и любой пересланный текст) — в инбокс.
  const ingest = seams.ingest ?? defaultIngest;
  await ingest({
    userId,
    chatId,
    text: userText,
    forwarded,
    messageId: message.message_id,
    ...(replyContext ? { replyContext } : {}),
    ...(threadId !== null ? { threadId } : {}),
  });
}

/** Заглушка приёма: честно говорит, что сервис ещё не подключён. */
async function defaultIngest(ctx: IngestContext): Promise<void> {
  await safeAnswer(ctx.chatId, INGEST_UNAVAILABLE_TEXT, { replyMarkup: getMainKeyboard() });
}

// ---------------------------------------------------------------------------
// Маршрутизация callback-запросов
// ---------------------------------------------------------------------------

/**
 * Правка сообщения из callback-а: сбой Bot API не должен ронять обработчик
 * после того, как действие уже выполнено (деньги, задача, заметка).
 */
async function trySafeEdit(
  chatId: number,
  messageId: number,
  text: string,
  options?: Parameters<typeof safeEdit>[3],
): Promise<void> {
  try {
    await safeEdit(chatId, messageId, text, options);
  } catch (error) {
    console.warn('callback: message edit failed', error);
  }
}

async function handleCurrencyCallback(
  callbackId: string,
  ctx: CallbackContext,
): Promise<void> {
  const code = parseBaseCurrencyChoice(ctx.data);
  if (!code) {
    await answerCallback(callbackId);
    return;
  }

  await setBaseCurrency(ctx.userId, code);
  const locale = await loadUserLocale(ctx.userId);
  await answerCallback(callbackId, t(locale, 'onboarding.toastCurrency', { currency: code }));

  const user = await getUser(ctx.userId);
  if (user && (user.onboardingStep === 'currency' || user.onboardingStep === 'timezone' || user.onboardingStep === 'overview')) {
    await updateUser(ctx.userId, { onboardingStep: 'accounts' });
    await sendWizardStep(ctx.chatId, 'accounts', ctx.userId, ctx.messageId);
    return;
  }

  await trySafeEdit(
    ctx.chatId,
    ctx.messageId,
    t(locale, 'onboarding.currencySaved', { currency: code }),
    { replyMarkup: { inline_keyboard: [] } },
  );
}

async function handleSkillActionCallback(
  callbackId: string,
  ctx: CallbackContext,
  originalText: string,
  replyMarkup: { inline_keyboard?: Array<Array<{ callback_data?: string }>> } | undefined,
  action: 'activate' | 'reject',
  rawId: string,
): Promise<void> {
  const { userId, chatId, messageId } = ctx;
  const locale = await loadUserLocale(userId);
  const skillId = parseStrictPositiveInt(rawId);
  if (skillId === null) {
    await answerCallback(callbackId, t(locale, 'skills.notFound'), { showAlert: true });
    return;
  }

  const result =
    action === 'activate' ? await activateSkill(userId, skillId) : await rejectSkill(userId, skillId);
  if (!result.ok) {
    await answerCallback(callbackId, `⚠️ ${result.error}`, { showAlert: true });
    return;
  }

  const key = parseSkillSpec(result.item.spec)?.key ?? `#${skillId}`;
  const toast =
    action === 'activate'
      ? t(locale, 'skills.activatedToast', { key })
      : t(locale, 'skills.rejectedToast', { id: skillId });
  await confirmCallback(callbackId, chatId, toast, ctx.threadId ?? currentReplyThreadId());

  const markupRows = replyMarkup?.inline_keyboard ?? [];
  const isOverviewOrCard = markupRows.some((row) =>
    row.some(
      (btn) =>
        typeof btn.callback_data === 'string' &&
        (btn.callback_data === 'skills:home' || btn.callback_data.startsWith('skills:show:')),
    ),
  );
  if (isOverviewOrCard) {
    const overview = await renderSkillsOverview(userId, locale);
    await trySafeEdit(chatId, messageId, overview.html, {
      isHtml: true,
      replyMarkup: overview.replyMarkup ?? { inline_keyboard: [] },
    });
    return;
  }

  const statusLine =
    action === 'activate'
      ? t(locale, 'skills.activatedStatus', { id: skillId, key })
      : t(locale, 'skills.rejectedStatus', { id: skillId });
  const appBtn = getOpenAppInlineKeyboard('skills', locale);
  const editedHtml = truncateSafeEscapedHtml(
    escapeAmpLtGt(appendStatusLine(originalText, statusLine)),
    MAX_SAFE_EDIT_HTML_CHARS,
  );
  await trySafeEdit(chatId, messageId, editedHtml, {
    isHtml: true,
    replyMarkup: appBtn ?? { inline_keyboard: [] },
  });
}

async function handleBackupCallback(callbackId: string, ctx: CallbackContext): Promise<void> {
  await answerCallback(callbackId, '📦 Отправляю файл бэкапа...');
  try {
    const sender = seams.backup ?? sendJsonBackup;
    const success = await sender(ctx.userId, ctx.chatId);
    if (!success) {
      await answerCallback(callbackId, BACKUP_FAILED_TEXT, { showAlert: true });
    }
  } catch (error) {
    await answerCallback(callbackId, `Ошибка бэкапа: ${errorText(error)}`, { showAlert: true });
  }
}

async function handleTriageCallback(callbackId: string, ctx: CallbackContext): Promise<void> {
  if (seams.triage) {
    try {
      const outcome = await seams.triage(ctx.userId);
      if (!outcome) {
        await answerCallback(callbackId, TRIAGE_UNAVAILABLE_TEXT, { showAlert: true });
        return;
      }
      await answerCallback(callbackId, '🧠 Запускаю разбор...');
      if (outcome.count === 0) {
        await trySafeEdit(ctx.chatId, ctx.messageId, TRIAGE_EMPTY_TEXT, {
          replyMarkup: getOpenAppInlineKeyboard() ?? { inline_keyboard: [] },
        });
        return;
      }
      await trySafeEdit(ctx.chatId, ctx.messageId, outcome.text, {
        isHtml: true,
        replyMarkup: getOpenAppInlineKeyboard() ?? { inline_keyboard: [] },
      });
    } catch (error) {
      await answerCallback(callbackId, `Ошибка: ${errorText(error)}`, { showAlert: true });
    }
    return;
  }

  const pending = await unprocessedNotes(ctx.userId, 1);
  if (pending.length === 0) {
    await answerCallback(callbackId, '📥 Инбокс пуст');
    await trySafeEdit(ctx.chatId, ctx.messageId, TRIAGE_EMPTY_TEXT, {
      replyMarkup: getOpenAppInlineKeyboard() ?? { inline_keyboard: [] },
    });
    return;
  }

  await answerCallback(callbackId, '🧠 Запускаю разбор...');
  try {
    const outcome = await defaultAgentTriage(
      ctx.userId,
      ctx.chatId,
      ctx.threadId ?? currentReplyThreadId(),
    );
    if (outcome.count === 0) {
      await trySafeEdit(ctx.chatId, ctx.messageId, TRIAGE_EMPTY_TEXT, {
        replyMarkup: getOpenAppInlineKeyboard() ?? { inline_keyboard: [] },
      });
      return;
    }
    await trySafeEdit(ctx.chatId, ctx.messageId, outcome.text, {
      isHtml: true,
      replyMarkup: getOpenAppInlineKeyboard() ?? { inline_keyboard: [] },
    });
  } catch (error) {
    await trySafeEdit(ctx.chatId, ctx.messageId, `⚠️ Ошибка при разборе инбокса: ${errorText(error)}`, {
      replyMarkup: getOpenAppInlineKeyboard() ?? { inline_keyboard: [] },
    });
  }
}

// ---------------------------------------------------------------------------
// Хелперы форматирования статусов и рендера дашборда
// ---------------------------------------------------------------------------

export function formatTargetTime(date: Date, timeZone: string = 'Europe/Berlin'): string {
  const p = zonedParts(date, timeZone);
  const hh = String(p.hour).padStart(2, '0');
  const mm = String(p.minute).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatTargetDateTime(date: Date, timeZone: string = 'Europe/Berlin'): string {
  const p = zonedParts(date, timeZone);
  const dd = String(p.day).padStart(2, '0');
  const mo = String(p.month).padStart(2, '0');
  const hh = String(p.hour).padStart(2, '0');
  const mm = String(p.minute).padStart(2, '0');
  return `${dd}.${mo} ${hh}:${mm}`;
}

export function stripStatusSuffix(text: string): string {
  if (!text) return '';
  return text
    .replace(/\n\n(?:━{4,}\n)?(?:⏳|✅|💊|⏭️?|🗑️?|🎯|📥|🔁|❌|⌛|ℹ️).+$/s, '')
    .trimEnd();
}

export function appendStatusLine(originalText: string, statusLine: string): string {
  const base = stripStatusSuffix(originalText);
  if (!base) return statusLine;
  return `${base}\n\n━━━━━━━━━━━━━━\n${statusLine}`;
}

export async function renderDashboardContent(
  userId: number,
  tab: string,
): Promise<{ text: string; isHtml?: boolean; keyboard?: InlineKeyboardMarkup }> {
  if (tab === 'status') {
    return {
      text: await quickSummary(userId),
      keyboard: getDashboardInlineKeyboard({ activeTab: 'status' }),
    };
  }
  if (tab === 'balance') {
    return {
      text: await balanceSummary(userId),
      keyboard: getDashboardInlineKeyboard({ activeTab: 'balance' }),
    };
  }
  if (tab === 'debts') {
    return {
      text: await debtsSummary(userId),
      keyboard: getDashboardInlineKeyboard({ activeTab: 'debts' }),
    };
  }
  if (tab === 'tasks') {
    return {
      text: await tasksSummary(userId),
      keyboard: getDashboardInlineKeyboard({ activeTab: 'tasks' }),
    };
  }
  if (tab === 'meds') {
    return {
      text: await medsSummary(userId),
      keyboard: getDashboardInlineKeyboard({ activeTab: 'status' }),
    };
  }
  if (tab === 'digest') {
    return {
      text: await buildMorningDigest(userId),
      keyboard: getDashboardInlineKeyboard({ activeTab: 'digest', includeBackup: true }),
    };
  }
  if (tab === 'inbox') {
    const items = await unprocessedNotes(userId, 10);
    if (items.length === 0) {
      return {
        text: INBOX_EMPTY_TEXT,
        isHtml: true,
        keyboard: getDashboardInlineKeyboard({ activeTab: 'inbox' }),
      };
    }
    const lines = [inboxHeader(items.length)];
    for (let index = 0; index < items.length; index += 1) {
      const note = items[index] as NoteRow;
      const clean = (note.cleanText || note.rawText || '').trim();
      const escapedClean = escapeAmpLtGt(clean);
      const cleanLines = splitLines(clean);
      const firstLine = cleanLines.length > 0 ? (cleanLines[0] as string).trim() : 'Заметка';
      const escapedFirst = escapeAmpLtGt(firstLine);
      if (cleanLines.length > 1) {
        lines.push(`${index + 1}. 📝 <b>${escapedFirst}</b> (всего ${cleanLines.length} строк):`);
        lines.push(`<blockquote expandable>${escapedClean}</blockquote>`);
      } else {
        lines.push(`${index + 1}. 📝 ${escapedClean}`);
      }
    }
    lines.push(INBOX_FOOTER);
    return {
      text: lines.join('\n'),
      isHtml: true,
      keyboard: getDashboardInlineKeyboard({ activeTab: 'inbox', includeTriage: true }),
    };
  }
  return {
    text: await quickSummary(userId),
    keyboard: getDashboardInlineKeyboard({ activeTab: 'status' }),
  };
}

/**
 * Извлекает заголовок задачи из текста напоминания.
 * Примеры:
 *  - "⏰ *Напоминание!*\n\n📌 *Воскресное собрание 🧂🍞*\n📁 Категория: #Хобби"
 *  - "⏰ Напоминание!\n📌 Купить хлеб"
 *  - "📌 *Купить билеты на самолёт*"
 */
export function extractTaskTitleFromText(text: string): string | null {
  if (!text) return null;
  const match = text.match(/📌\s*([^\n\r]+)/);
  if (!match || !match[1]) return null;
  let title = match[1].trim();
  title = title.replace(/^[*_~`]+|[*_~`]+$/g, '').trim();
  return title.length > 0 ? title : null;
}

/**
 * Разрешает числовой ID задачи в SQLite:
 *  1. Если taskIdStr уже числовое > 0 — возвращает его;
 *  2. Если taskIdStr — UUID (или не число), пытается найти задачу по заголовку из originalText
 *     среди активных задач пользователя (`status = 'todo'`).
 */
export async function resolveTaskId(
  userId: number,
  taskIdStr: string,
  originalText?: string,
): Promise<number | null> {
  const numId = Number(taskIdStr);
  if (Number.isFinite(numId) && numId > 0) {
    return numId;
  }
  if (!originalText) return null;
  const title = extractTaskTitleFromText(originalText);
  if (!title) return null;
  try {
    const tasks = await listTasks(userId, { status: 'todo' });
    const clean = title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (clean) {
      const found = tasks.find((t) => {
        const tClean = t.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
        return tClean === clean || tClean.includes(clean) || clean.includes(tClean);
      });
      if (found) return found.id;
    }
  } catch (err) {
    console.warn('Error resolving task by title:', err);
  }
  return null;
}

const ACTION_TO_DECISION: Record<LiabilityReviewAction, LiabilityReviewDecision> = {
  p: 'paid',
  n: 'unpaid',
  d: 'deleted',
};

/** Решение, записанное в `kv`, если оно уже не `pending`; иначе `null`. */
async function readSettledLiabilityDecision(
  userId: number,
  parsed: LiabilityReviewCallback,
): Promise<LiabilityReviewDecision | null> {
  try {
    const raw = await kvGet(liabilityReviewKey(userId, parsed.liabilityId, parsed.month));
    if (raw === null) return null;
    const record = JSON.parse(raw) as { status?: unknown; decision?: unknown } | null;
    if (!record || record.status === 'pending') return null;
    const decision = record.decision;
    return decision === 'paid' || decision === 'unpaid' || decision === 'deleted' ? decision : null;
  } catch (error) {
    console.warn('lrev: settled decision read failed', error);
    return null;
  }
}

/**
 * Какое решение по пункту уже окончательно, чтобы показать его в карточке.
 * `null` — менять карточку нельзя: отказ, чужой месяц, сбой или решение ещё в полёте.
 */
async function settledLiabilityReviewDecision(
  userId: number,
  parsed: LiabilityReviewCallback,
  result: { toast?: string; alert?: boolean },
  preLiability: { isActive: boolean } | null,
): Promise<LiabilityReviewDecision | null> {
  if (result.toast === LIABILITY_REVIEW_STALE_TOAST || result.toast === LIABILITY_REVIEW_FAILED_TOAST) {
    return null;
  }
  if (result.alert !== true) {
    if (result.toast !== LIABILITY_REVIEW_TAKEN_TOAST) return ACTION_TO_DECISION[parsed.action];
    return readSettledLiabilityDecision(userId, parsed);
  }
  if (!preLiability || !preLiability.isActive) {
    return (await readSettledLiabilityDecision(userId, parsed)) ?? 'deleted';
  }
  return null;
}

/** Путь callback-запроса: доступ → зарегистрированные → встроенные → префиксы. */
export async function routeCallback(callback: CallbackQuery): Promise<void> {
  const from = callback.from;
  if (!from || from.is_bot === true) return;

  const callbackId = callback.id;
  const userId = from.id;
  const data = typeof callback.data === 'string' ? callback.data : '';

  const access = await checkAccess(userId, { kind: 'callback' });
  if (!access.allowed) {
    await answerCallback(callbackId, access.reply, { showAlert: access.alert === true });
    return;
  }

  // Открытый режим (`features.publicOpenAccess`) впервые пускает пользователя,
  // у которого ещё нет строки `users`: кнопку из пересланного сообщения можно
  // нажать до `/start`. Без строки `updateUser` молча теряет `onboarding_step`,
  // а `createPresetAccounts` / `seedDemoWorkspace` пишут осиротевшие записи.
  if (!(await getUser(userId))) {
    await ensureUserProfile(userId, from.first_name ?? null, from.language_code ?? null);
  }

  const chatId = callback.message?.chat?.id;
  const messageId = callback.message?.message_id;
  if (typeof chatId !== 'number' || typeof messageId !== 'number') {
    await answerCallback(callbackId);
    return;
  }

  const originalText = callback.message?.text || callback.message?.caption || '';
  const threadId = normalizeTopicThreadId(callback.message?.message_thread_id);

  const ctx: CallbackContext = {
    userId,
    chatId,
    messageId,
    data,
    firstName: from.first_name,
    ...(threadId !== null ? { threadId } : {}),
  };

  const exact = seams.callbacks.get(data);
  if (exact) {
    await exact(ctx);
    return;
  }

  const prefix = `${data.split(':')[0] ?? ''}:`;
  const byPrefix = seams.callbacksByPrefix.get(prefix);
  if (byPrefix) {
    await byPrefix(ctx);
    return;
  }

  if (data === 'onboard:skip') {
    await skipOnboarding(userId);
    const locale = await loadUserLocale(userId);
    const assistantName = getAssistantName(locale);
    await answerCallback(callbackId, t(locale, 'onboarding.toastSkipped'));
    await safeEdit(
      chatId,
      messageId,
      t(locale, 'onboarding.skippedText', { assistantName }),
    );
    return;
  }

  if (data === 'onboard:exit') {
    await exitOnboarding(userId);
    const locale = await loadUserLocale(userId);
    const assistantName = getAssistantName(locale);
    await answerCallback(callbackId, t(locale, 'onboarding.toastExited'));
    await safeEdit(chatId, messageId, t(locale, 'onboarding.exitedText', { assistantName }));
    return;
  }

  if (data === 'onboard:restart' || data === 'onboard:start') {
    await restartOnboarding(userId);
    const locale = await loadUserLocale(userId);
    await answerCallback(callbackId, t(locale, 'onboarding.toastRestart'));
    await sendWizardStep(chatId, 'overview', userId, messageId);
    return;
  }

  if (data.startsWith('onboard:step:')) {
    const targetStep = data.slice('onboard:step:'.length) as OnboardingStep;
    if (targetStep === 'final') {
      await exitOnboarding(userId);
    } else {
      await updateUser(userId, { onboardingStep: targetStep });
    }
    await answerCallback(callbackId);
    await sendWizardStep(chatId, targetStep, userId, messageId);
    return;
  }

  if (data.startsWith('onboard:tz:')) {
    const tz = data.slice('onboard:tz:'.length);
    await updateUser(userId, { timezone: tz, onboardingStep: 'currency' });
    const locale = await loadUserLocale(userId);
    await answerCallback(callbackId, t(locale, 'onboarding.toastTimezone', { timezone: tz }));
    await sendWizardStep(chatId, 'currency', userId, messageId);
    return;
  }

  if (data.startsWith('onboard:currency:')) {
    await handleCurrencyCallback(callbackId, ctx);
    return;
  }

  if (data.startsWith('onboard:preset:')) {
    const preset = data.slice('onboard:preset:'.length) as 'cash_card' | 'full';
    const created = await createPresetAccounts(userId, preset);
    const locale = await loadUserLocale(userId);
    const accounts = created.join(', ');
    await answerCallback(callbackId, t(locale, 'onboarding.toastAccountsCreated', { accounts }));
    await updateUser(userId, { onboardingStep: 'practice' });
    await sendWizardStep(chatId, 'practice', userId, messageId, accounts);
    return;
  }

  if (data === 'onboard:action:sample_task') {
    const locale = await loadUserLocale(userId);
    const res = await createSampleTask(userId, locale);
    await answerCallback(callbackId, t(locale, 'onboarding.toastSampleTask'));
    await updateUser(userId, { onboardingStep: 'notifications' });
    await sendWizardStep(chatId, 'notifications', userId, messageId, res);
    return;
  }

  if (data === 'onboard:action:sample_note') {
    const locale = await loadUserLocale(userId);
    const res = await createSampleNote(userId, locale);
    await answerCallback(callbackId, t(locale, 'onboarding.toastSampleNote'));
    await updateUser(userId, { onboardingStep: 'notifications' });
    await sendWizardStep(chatId, 'notifications', userId, messageId, res);
    return;
  }

  if (data === 'onboard:action:seed_demo') {
    const user = await getUser(userId);
    const locale = normalizeLocale(user?.language, getOverlay().manifest.defaultLocale);
    const res = await seedDemoWorkspace(userId, locale);
    await answerCallback(callbackId, t(locale, 'onboarding.toastDemoSeed'));
    await updateUser(userId, { onboardingStep: 'notifications' });
    await sendWizardStep(chatId, 'notifications', userId, messageId, res);
    return;
  }

  if (data.startsWith('lang:')) {
    const requested = data.slice('lang:'.length) as LocaleCode;
    if ((SUPPORTED_LOCALES as readonly string[]).includes(requested)) {
      await updateUser(userId, { language: requested });
      const langName = t(requested, `lang.name_${requested}`);
      const msg = t(requested, 'lang.updated', { language: langName });
      await answerCallback(callbackId, msg);
      await safeAnswer(chatId, msg, { replyMarkup: getMainKeyboard(requested) });
    } else {
      await answerCallback(callbackId, 'Unsupported language');
    }
    return;
  }

  if (data.startsWith('onboard:time:')) {
    const time = data.slice('onboard:time:'.length);
    await updateUser(userId, { summaryTime: time, onboardingStep: 'gemini' });
    const locale = await loadUserLocale(userId);
    await answerCallback(callbackId, t(locale, 'onboarding.toastDigestTime', { time }));
    await sendWizardStep(chatId, 'gemini', userId, messageId);
    return;
  }

  if (data === 'onboard:finish_status') {
    await answerCallback(callbackId);
    await handleStatus(userId, chatId);
    return;
  }

  if (data === 'onboard:finish_help') {
    await answerCallback(callbackId);
    await handleHelp(userId, chatId);
    return;
  }

  if (data === 'topics:setup') {
    const locale = await loadUserLocale(userId);
    await answerCallback(callbackId);
    const { reply, roomsToWelcome } = await setupTopicsForUser(userId, chatId, locale);
    await safeAnswer(chatId, reply, {
      isHtml: true,
      replyMarkup: getMainKeyboard(locale),
      threadId: ctx.threadId ?? currentReplyThreadId(),
    });
    await deliverRoomWelcomes(userId, chatId, locale, roomsToWelcome);
    return;
  }

  if (data === 'whatsnew:show') {
    await answerCallback(callbackId);
    await handleWhatsNew(userId, chatId, '/whatsnew', ctx.threadId ?? currentReplyThreadId());
    return;
  }

  if (data === 'whatsnew:help') {
    await answerCallback(callbackId);
    await handleHelp(userId, chatId);
    return;
  }

  if (data === 'whatsnew:broadcast_cancel') {
    const locale = await loadUserLocale(userId);
    const config = await getConfig();
    if (!config.adminIds.includes(userId)) {
      await answerCallback(callbackId, t(locale, 'whatsnew.broadcastAdminOnly'), { showAlert: true });
      return;
    }
    await kvDelete(whatsNewBroadcastKey(userId));
    await answerCallback(callbackId);
    await trySafeEdit(chatId, messageId, t(locale, 'whatsnew.broadcastCancelled'), {
      replyMarkup: { inline_keyboard: [] },
    });
    return;
  }

  if (data === 'whatsnew:broadcast_confirm') {
    const locale = await loadUserLocale(userId);
    const config = await getConfig();
    if (!config.adminIds.includes(userId)) {
      await answerCallback(callbackId, t(locale, 'whatsnew.broadcastAdminOnly'), { showAlert: true });
      return;
    }
    const key = whatsNewBroadcastKey(userId);
    const pending = await kvGetJson<WhatsNewBroadcastState | null>(key, null);
    await kvDelete(key);
    if (
      !pending ||
      pending.releaseId !== CURRENT_RELEASE_ID ||
      Date.now() - pending.createdAt > WHATS_NEW_BROADCAST_TTL_MS
    ) {
      await answerCallback(callbackId);
      await trySafeEdit(chatId, messageId, t(locale, 'whatsnew.broadcastExpired'), {
        replyMarkup: { inline_keyboard: [] },
      });
      return;
    }

    await answerCallback(callbackId);
    const users = await listAllUsers();
    let sent = 0;
    let skipped = 0;
    let failed = 0;

    for (const target of users) {
      if (target.onboardingStep === 'new') continue;
      const seen = await kvGet(whatsNewSeenKey(target.id));
      if (seen === CURRENT_RELEASE_ID) {
        skipped += 1;
        continue;
      }
      const targetLocale = resolveUserLocale(target);
      const targetPrefs = await loadUserPrefs(target.id).catch((): UserPrefs => ({}));
      const targetThreadId = resolveThreadIdForRole(targetPrefs, 'inbox');
      try {
        await sendTopicMessage(target.id, targetThreadId, {
          text: markdownToTelegramHtml(whatsNewText(targetLocale)),
          parse_mode: 'HTML',
          reply_markup: buildWhatsNewKeyboard(targetLocale, hasAllTopicBindings(targetPrefs)),
        });
        await kvSet(whatsNewSeenKey(target.id), CURRENT_RELEASE_ID);
        sent += 1;
      } catch {
        failed += 1;
      }
    }

    await trySafeEdit(
      chatId,
      messageId,
      t(locale, 'whatsnew.broadcastDone', { sent, skipped, failed }),
      { replyMarkup: { inline_keyboard: [] } },
    );
    return;
  }
  if (data === 'backup:download') {
    await handleBackupCallback(callbackId, ctx);
    return;
  }
  if (data === 'triage:inbox') {
    await handleTriageCallback(callbackId, ctx);
    return;
  }

  // Скиллы: skills:home | skills:show:<id> | skills:activate:<id> | skills:reject:<id>
  if (data === 'skills:home') {
    const locale = await loadUserLocale(userId);
    const overview = await renderSkillsOverview(userId, locale);
    await answerCallback(callbackId);
    await trySafeEdit(chatId, messageId, overview.html, {
      isHtml: true,
      replyMarkup: overview.replyMarkup ?? { inline_keyboard: [] },
    });
    return;
  }

  if (data.startsWith('skills:show:')) {
    const locale = await loadUserLocale(userId);
    const skillId = parseStrictPositiveInt(data.slice('skills:show:'.length));
    const item = skillId !== null ? await getEvolutionItem(userId, skillId) : null;
    const card =
      item && item.category === 'skill' && skillId !== null
        ? await formatSkillCard(userId, skillId)
        : null;
    if (!item || item.category !== 'skill' || !card || skillId === null) {
      await answerCallback(callbackId, t(locale, 'skills.notFound'), { showAlert: true });
      return;
    }
    const safeCard = truncateSafeEscapedHtml(escapeAmpLtGt(card), MAX_SAFE_EDIT_HTML_CHARS);
    await answerCallback(callbackId);
    await trySafeEdit(chatId, messageId, safeCard, {
      isHtml: true,
      replyMarkup: buildSkillDetailKeyboard(skillId, item.status, locale),
    });
    return;
  }

  if (data.startsWith('skills:activate:')) {
    await handleSkillActionCallback(
      callbackId,
      ctx,
      originalText,
      callback.message?.reply_markup,
      'activate',
      data.slice('skills:activate:'.length),
    );
    return;
  }

  if (data.startsWith('skills:reject:')) {
    await handleSkillActionCallback(
      callbackId,
      ctx,
      originalText,
      callback.message?.reply_markup,
      'reject',
      data.slice('skills:reject:'.length),
    );
    return;
  }

  // «Проверка списаний»: lrev:<liabilityId>:<YYYY-MM>:<p|n|d>.
  //
  // Решение применяет `applyLiabilityReviewChoice`: сначала claim в `kv`, затем
  // финансовое действие. Повтор и другое действие дают тост без записей, а
  // callback из прошлого месяца не меняет ничего. Карточка правится по пункту:
  // решённая строка кнопок исчезает, итог пункта дописывается под разделитель,
  // остальные пункты остаются нажимаемыми. Повтор по уже решённому пункту тоже
  // убирает зависшую строку кнопок.
  if (data.startsWith('lrev:')) {
    const parsed = parseLiabilityReviewCallback(data);
    let preLiability: Awaited<ReturnType<typeof getLiability>> = null;
    if (parsed) {
      try {
        preLiability = await getLiability(userId, parsed.liabilityId);
      } catch (error) {
        console.warn('lrev: liability preload failed', error);
      }
    }
    const result = await applyLiabilityReviewChoice({ userId, data });
    await answerCallback(callbackId, result.toast, { showAlert: result.alert === true });

    const decision = parsed ? await settledLiabilityReviewDecision(userId, parsed, result, preLiability) : null;
    if (parsed && decision) {
      const updated = updateLiabilityReviewCard({
        originalText,
        replyMarkup: callback.message?.reply_markup,
        liabilityId: parsed.liabilityId,
        decision,
        liabilityName: preLiability?.name,
      });
      await trySafeEdit(chatId, messageId, updated.text, { replyMarkup: updated.replyMarkup });
    }
    return;
  }

  // Повтор распознавания голосового: retry_voice:{noteId} (MU-1).
  //
  // Владелец проверяется здесь, а не в заметке: `claimVoiceRecovery` читает
  // запись через `getNote(userId, …)`, поэтому чужой идентификатор даёт `null` —
  // обработка не запускается и содержимое чужой заметки не раскрывается.
  // Захват нужен против двойного нажатия: второй callback не должен провести
  // распознавание (и возможную денежную операцию) повторно.
  if (data.startsWith('retry_voice:')) {
    const noteId = Number(data.slice('retry_voice:'.length));
    const recovery =
      Number.isInteger(noteId) && noteId > 0 ? await claimVoiceRecovery(userId, noteId) : null;
    if (!recovery) {
      await answerCallback(callbackId, '⚠️ Уже обрабатываю это голосовое или оно недоступно', {
        showAlert: true,
      });
      // Записи больше нет (распознано и убрано): кнопка повтора не должна висеть.
      if (Number.isInteger(noteId) && noteId > 0 && !(await getNote(userId, noteId))) {
        await trySafeEdit(
          chatId,
          messageId,
          appendStatusLine(originalText, '✅ Распознавание уже выполнено.'),
          { replyMarkup: { inline_keyboard: [] } },
        );
      }
      return;
    }
    await answerCallback(callbackId, '🎙 Повторяю распознавание…');
    await trySafeEdit(
      chatId,
      messageId,
      appendStatusLine(originalText, '🔁 Повторное распознавание запущено…'),
      { replyMarkup: { inline_keyboard: [] } },
    );
    await retryVoiceRecovery({ userId, chatId, noteId, meta: recovery });
    return;
  }

  // Повтор распознавания фото: retry_photo:{noteId} (MU-2).
  //
  // Владелец проверяется той же дисциплиной, что у голоса: `claimPhotoRecovery`
  // читает запись через `getNote(userId, …)`, поэтому чужой идентификатор даёт
  // `null`. Кнопка существует только для стадий до возможной финансовой записи:
  // заметка с отказом проведения чека не читается как recovery, и повтор не
  // может списать деньги второй раз.
  if (data.startsWith('retry_photo:')) {
    const noteId = Number(data.slice('retry_photo:'.length));
    const recovery =
      Number.isInteger(noteId) && noteId > 0 ? await claimPhotoRecovery(userId, noteId) : null;
    if (!recovery) {
      await answerCallback(callbackId, '⚠️ Уже обрабатываю это фото или оно недоступно', {
        showAlert: true,
      });
      // Записи нет или чек уже проведён с отказом: повтор невозможен, кнопку убираем.
      // Свежий claim (повтор идёт прямо сейчас) кнопку не трогает.
      const existingNote =
        Number.isInteger(noteId) && noteId > 0 ? await getNote(userId, noteId) : null;
      if (
        !existingNote ||
        (existingNote.metadata as Record<string, unknown> | null)?.receipt_failure
      ) {
        await trySafeEdit(chatId, messageId, appendStatusLine(originalText, 'ℹ️ Повтор недоступен.'), {
          replyMarkup: { inline_keyboard: [] },
        });
      }
      return;
    }
    await answerCallback(callbackId, '📸 Повторяю распознавание…');
    await trySafeEdit(
      chatId,
      messageId,
      appendStatusLine(originalText, '🔁 Повторное распознавание запущено…'),
      { replyMarkup: { inline_keyboard: [] } },
    );
    await retryPhotoRecovery({ userId, chatId, noteId, meta: recovery });
    return;
  }

  // Явное подтверждение счёта для остатка со скриншота: bal:{token}:{accountId}.
  //
  // Деньги двигаются только здесь: пока владелец не нажал кнопку, снимок
  // лежит в `kv` и счета не тронуты. Ответ на нажатие — всплывающая строка,
  // а тело сообщения правится на подтверждённый баланс.
  if (data.startsWith('bal:')) {
    const result = await applyBalanceChoice({ userId, chatId, messageId, data, originalText });
    if (result.toast) await answerCallback(callbackId, result.toast);
    else await answerCallback(callbackId);
    return;
  }

  // 1. Перенос задачи (task_snooze:{id}:{minutes} и task:snooze:{id}:{minutes})
  if (data.startsWith('task_snooze:') || data.startsWith('task:snooze:')) {
    const prefixLen = data.startsWith('task_snooze:') ? 'task_snooze:'.length : 'task:snooze:'.length;
    const rest = data.slice(prefixLen);
    const parts = rest.split(':');
    const taskIdStr = parts[0] || '';
    const minsRaw = Number(parts[1]);
    const minutes = Number.isFinite(minsRaw) && minsRaw > 0 ? minsRaw : 60;

    const targetDate = new Date(Date.now() + minutes * 60_000);
    const targetIso = targetDate.toISOString();
    let label: string;
    if (minutes >= 1440) {
      label = `+1 день (до ${formatTargetDateTime(targetDate, 'Europe/Berlin')})`;
    } else if (minutes === 60) {
      label = `+1 час (до ${formatTargetTime(targetDate, 'Europe/Berlin')})`;
    } else {
      label = `+${minutes} мин (до ${formatTargetTime(targetDate, 'Europe/Berlin')})`;
    }

    const resolvedId = await resolveTaskId(userId, taskIdStr, originalText);
    if (resolvedId !== null) {
      try {
        const task = await getTask(userId, resolvedId);
        if (task) {
          const patch: TaskPatch = { remindAt: targetIso };
          if (minutes >= 1440) {
            if (task.dueAt) {
              const currentDue = new Date(task.dueAt);
              if (!isNaN(currentDue.getTime())) {
                patch.dueAt = new Date(currentDue.getTime() + minutes * 60_000).toISOString();
              } else {
                patch.dueAt = targetIso;
              }
            } else {
              patch.dueAt = targetIso;
            }
          }
          await updateTask(userId, resolvedId, patch);
        }
      } catch (err) {
        console.warn('Error updating snoozed task:', err);
      }
    }

    await confirmCallback(callbackId, chatId, `⏳ Перенесено: ${label}`, threadId);
    const nextTaskId = resolvedId !== null ? String(resolvedId) : taskIdStr;
    const keyboard: InlineKeyboardMarkup = {
      inline_keyboard: [
        [{ text: '✅ Выполнено', callback_data: `task_done:${nextTaskId}` }],
        [
          { text: '⏳ +1 час', callback_data: `task_snooze:${nextTaskId}:60` },
          { text: '⏳ +1 день', callback_data: `task_snooze:${nextTaskId}:1440` },
        ],
      ],
    };
    await trySafeEdit(chatId, messageId, appendStatusLine(originalText, `⏳ Перенесено: ${label}`), {
      replyMarkup: keyboard,
    });
    return;
  }

  // 2. Выполнение задачи (task_done:{id} и task:done:{id})
  if (data.startsWith('task_done:') || data.startsWith('task:done:')) {
    const taskIdStr = data.startsWith('task_done:')
      ? data.slice('task_done:'.length)
      : data.slice('task:done:'.length);
    const resolvedId = await resolveTaskId(userId, taskIdStr, originalText);
    if (resolvedId !== null) {
      try {
        await completeTask(userId, resolvedId);
      } catch (err) {
        console.warn('Error completing task:', err);
      }
    }
    await confirmCallback(callbackId, chatId, '✅ Задача выполнена!', threadId);
    await trySafeEdit(chatId, messageId, appendStatusLine(originalText, '✅ Выполнено!'), {
      replyMarkup: { inline_keyboard: [] },
    });
    return;
  }

  // 3. Приём лекарства (med_take:{id}:{time} и med:take:{id}:{time})
  if (data.startsWith('med_take:') || data.startsWith('med:take:')) {
    const rest = data.startsWith('med_take:') ? data.slice('med_take:'.length) : data.slice('med:take:'.length);
    const colonIdx = rest.indexOf(':');
    const medId = Number(colonIdx === -1 ? rest : rest.slice(0, colonIdx));
    let scheduledTime = colonIdx === -1 ? undefined : rest.slice(colonIdx + 1);
    if (!scheduledTime && Number.isFinite(medId)) {
      const med = await getMedication(userId, medId);
      scheduledTime = med?.times[0] ?? '09:00';
    }
    const finalTime = scheduledTime || '09:00';
    let stockNotice = '';
    if (Number.isFinite(medId)) {
      const res = await takeMedication(userId, medId, finalTime);
      if (res?.notice) {
        stockNotice = ` (${res.notice})`;
      }
    }
    await confirmCallback(callbackId, chatId, '💊 Приём отмечен', threadId);
    await trySafeEdit(
      chatId,
      messageId,
      appendStatusLine(originalText, `✅ Приём отмечен (${finalTime})${stockNotice}`),
      { replyMarkup: { inline_keyboard: [] } },
    );
    return;
  }

  // 4. Пропуск лекарства (med_skip:{id}:{time} и med:skip:{id}:{time})
  if (data.startsWith('med_skip:') || data.startsWith('med:skip:')) {
    const rest = data.startsWith('med_skip:') ? data.slice('med_skip:'.length) : data.slice('med:skip:'.length);
    const colonIdx = rest.indexOf(':');
    const medId = Number(colonIdx === -1 ? rest : rest.slice(0, colonIdx));
    let scheduledTime = colonIdx === -1 ? undefined : rest.slice(colonIdx + 1);
    if (!scheduledTime && Number.isFinite(medId)) {
      const med = await getMedication(userId, medId);
      scheduledTime = med?.times[0] ?? '09:00';
    }
    const finalTime = scheduledTime || '09:00';
    if (Number.isFinite(medId)) {
      await skipMedication(userId, medId, finalTime);
    }
    await confirmCallback(callbackId, chatId, '⏭️ Приём пропущен', threadId);
    await trySafeEdit(
      chatId,
      messageId,
      appendStatusLine(originalText, `⏭️ Приём пропущен (${finalTime})`),
      { replyMarkup: { inline_keyboard: [] } },
    );
    return;
  }

  // 5. Отложить лекарство (med:postpone:{id}:{time} и med_postpone:{id}:{time})
  if (data.startsWith('med:postpone:') || data.startsWith('med_postpone:')) {
    const rest = data.startsWith('med:postpone:')
      ? data.slice('med:postpone:'.length)
      : data.slice('med_postpone:'.length);
    const colonIdx = rest.indexOf(':');
    const medIdStr = colonIdx === -1 ? rest : rest.slice(0, colonIdx);
    const scheduledTime = colonIdx === -1 ? '09:00' : rest.slice(colonIdx + 1) || '09:00';

    const target = new Date(Date.now() + 15 * 60_000);
    const targetTime = formatTargetTime(target, 'Europe/Berlin');

    const postponeKb: InlineKeyboardMarkup = {
      inline_keyboard: [
        [
          { text: '✅ Принял', callback_data: `med:take:${medIdStr}:${scheduledTime}` },
          { text: '⏭ Пропустить', callback_data: `med:skip:${medIdStr}:${scheduledTime}` },
        ],
      ],
    };
    await confirmCallback(callbackId, chatId, '⏳ Отложено на 15 мин', threadId);
    await trySafeEdit(
      chatId,
      messageId,
      appendStatusLine(originalText, `⏳ Отложено на 15 мин (до ${targetTime})`),
      { replyMarkup: postponeKb },
    );
    return;
  }

  // 6. Отмена транзакции / обязательства
  if (
    data.startsWith('undo_liability:') ||
    data.startsWith('undo_tx:') ||
    data.startsWith('undo:transaction:') ||
    data.startsWith('undo:expense:')
  ) {
    if (data.startsWith('undo_liability:')) {
      const parts = data.split(':');
      const liabilityId = Number(parts[1]);
      const month = parts[2] || '';
      const txId = Number(parts[3] || 0);
      if (Number.isFinite(liabilityId) && month) {
        await rollbackLiabilityPayment(userId, {
          liabilityId,
          month,
          transactionId: Number.isFinite(txId) && txId > 0 ? txId : undefined,
        });
      }
    } else {
      const rawId = data.startsWith('undo_tx:')
        ? data.slice('undo_tx:'.length)
        : data.split(':')[2] || data.split(':')[1];
      const txId = Number(rawId);
      if (Number.isFinite(txId)) {
        await deleteTransaction(userId, txId);
      }
    }
    await answerCallback(callbackId, '🗑️ Запись отменена');
    await trySafeEdit(
      chatId,
      messageId,
      appendStatusLine(originalText, '🗑️ Запись отменена и удалена.'),
      { replyMarkup: { inline_keyboard: [] } },
    );
    return;
  }

  // 7. Отмена заметки / инбокса
  if (
    data.startsWith('undo_note:') ||
    data.startsWith('undo:note:') ||
    data.startsWith('inbox_undo:')
  ) {
    const rawId = data.startsWith('undo_note:')
      ? data.slice('undo_note:'.length)
      : data.startsWith('inbox_undo:')
        ? data.slice('inbox_undo:'.length)
        : data.split(':')[2] || data.split(':')[1];
    const noteId = Number(rawId);
    if (Number.isFinite(noteId)) {
      await deleteNote(userId, noteId);
    }
    await confirmCallback(callbackId, chatId, '🗑️ Заметка удалена', threadId);
    await trySafeEdit(
      chatId,
      messageId,
      appendStatusLine(originalText, '🗑️ Заметка отменена и удалена.'),
      { replyMarkup: { inline_keyboard: [] } },
    );
    return;
  }

  // 8. Отмена задачи
  if (
    data.startsWith('undo_task:') ||
    data.startsWith('undo:task:') ||
    data.startsWith('task_undo:')
  ) {
    const rawId = data.startsWith('undo_task:')
      ? data.slice('undo_task:'.length)
      : data.split(':')[2] || data.split(':')[1];
    const taskId = Number(rawId);
    if (Number.isFinite(taskId)) {
      await deleteTask(userId, taskId);
    }
    await confirmCallback(callbackId, chatId, '🗑️ Задача удалена', threadId);
    await trySafeEdit(
      chatId,
      messageId,
      appendStatusLine(originalText, '🗑️ Задача отменена и удалена.'),
      { replyMarkup: { inline_keyboard: [] } },
    );
    return;
  }

  // 9. Превращение инбокса в задачу: inbox_to_task:{noteId}
  if (data.startsWith('inbox_to_task:')) {
    const noteIdStr = data.slice('inbox_to_task:'.length);
    const noteId = Number(noteIdStr);
    let createdTaskId: number | null = null;
    if (Number.isFinite(noteId)) {
      try {
        const note = await getNote(userId, noteId);
        if (note) {
          const content = (note.cleanText || note.rawText || '').trim();
          const title = content.split('\n')[0]?.slice(0, 120) || 'Задача из инбокса';
          const task = await createTask(userId, {
            title,
            notes: content,
            status: 'todo',
          });
          await deleteNote(userId, noteId);
          createdTaskId = task.id;
        }
      } catch (err) {
        console.warn('Error converting inbox note to task:', err);
      }
    }
    await confirmCallback(callbackId, chatId, '🎯 Создана задача', threadId);
    const statusLine = createdTaskId !== null ? `🎯 Превращено в задачу #${createdTaskId}` : '🎯 Превращено в задачу';
    const keyboard: InlineKeyboardMarkup = createdTaskId !== null
      ? buildUndoWithAppKeyboard(`undo_task:${createdTaskId}`, `task_${createdTaskId}`)
      : { inline_keyboard: [] };
    await trySafeEdit(chatId, messageId, appendStatusLine(originalText, statusLine), {
      replyMarkup: keyboard,
    });
    return;
  }

  // 10. Оставить в инбоксе: inbox_to_inbox:{noteId}
  if (data.startsWith('inbox_to_inbox:')) {
    await confirmCallback(callbackId, chatId, '📥 Сохранено во входящих', threadId);
    await trySafeEdit(chatId, messageId, appendStatusLine(originalText, '📥 Оставлено во входящих'), {
      replyMarkup: { inline_keyboard: [] },
    });
    return;
  }

  // 11. Выполнение задачи из дашборда: dash_done:{tab}:{taskId}
  if (data.startsWith('dash_done:')) {
    const parts = data.split(':');
    const tab = parts[1] || 'status';
    const taskIdStr = parts[2] || '';
    const numId = Number(taskIdStr);
    if (Number.isFinite(numId)) {
      try {
        await completeTask(userId, numId);
      } catch (err) {
        console.warn('dash_done completeTask error:', err);
      }
    }
    await confirmCallback(callbackId, chatId, '✅ Задача выполнена!', threadId);
    try {
      const { text, isHtml, keyboard } = await renderDashboardContent(userId, tab);
      await trySafeEdit(chatId, messageId, text, { replyMarkup: keyboard, isHtml });
    } catch {
      await trySafeEdit(
        chatId,
        messageId,
        appendStatusLine(originalText, `✅ Задача #${taskIdStr} выполнена!`),
        { replyMarkup: { inline_keyboard: [] } },
      );
    }
    return;
  }

  // 12. Переключение табов дашборда: nav:{tab}
  if (data.startsWith('nav:')) {
    const tab = data.slice('nav:'.length);
    await answerCallback(callbackId);
    try {
      const { text, isHtml, keyboard } = await renderDashboardContent(userId, tab);
      await trySafeEdit(chatId, messageId, text, { replyMarkup: keyboard, isHtml });
    } catch (err) {
      console.warn('nav callback error:', err);
    }
    return;
  }

  await answerCallback(callbackId);
}
