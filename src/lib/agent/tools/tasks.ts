/**
 * Тулзы агента: задачи и напоминания (SPEC §3 T12, паритет с
 * `backend/app/agent/tools/tasks.py`).
 *
 * ADR-002 (время): «сейчас» и таймзона приходят только из `ctx.now` /
 * `ctx.timezone`, никаких собственных `ZoneInfo`/`Intl`-констант. Строки дат
 * без оффсета (`2026-03-16 09:00`) трактуются как локальное время пользователя
 * (two-pass через `zoneOffsetMs`), с оффсетом/`Z` — как есть.
 *
 * ADR-002 (категории): никакого хардкода категории по умолчанию. «Быт»
 * используется только если реально нашлась через `findCategoryByName`; иначе
 * задача создаётся без категории (`categoryId: null`).
 *
 * Отличия от upstream (осознанно, §8):
 *  - в TS нет русского парсинга дат/повторов: `remind_at`/`due_at` — только
 *    ISO-8601, `remind_in_minutes` — смещение в минутах, `recurrence` —
 *    структурный `RecurrenceRule` (строка «ежедневно» не разбирается);
 *  - get-or-create категорий недоступен: в DAL есть `createCategory` только
 *    для финансовых категорий, для `task_categories` — нет; поэтому неизвестная
 *    категория не создаётся, задача ложится без категории;
 *  - fallback-парсинг повтора/даты из `notes` (batch, add_task) выброшен;
 *  - `auto_detect_tasks` — порт `auto_detect_completed_task` без LLM-вызовов.
 */

import type {
  RecurrenceRule,
  TaskCategoryRow,
  TaskItemType,
  TaskRow,
  TaskSubcategoryRow,
} from '../../../types';
import {
  completeTask,
  createTask,
  ensureSystemCategories,
  inferTaskItemType,
  listCategories,
  listSubcategories,
  listTasks,
  updateTask,
} from '../../dal/tasks';
import { softDeleteTask } from '../../dal/misc';
import { formatTelegramTime } from '../../markdown';
import {
  addMinutes,
  formatDate,
  fromIso,
  timeKey,
  toIso,
  zoneOffsetMs,
} from '../../utils';
import type { Tool, ToolArgs, ToolContext, ToolOutcome } from '../registry';

// ---------------------------------------------------------------------------
// Хелперы
// ---------------------------------------------------------------------------

export function fail(content: string): ToolOutcome {
  return { ok: false, content };
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function asText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** Целое из аргумента (число или строка); `null` — не разобрать. */
export function asInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
  }
  return null;
}

/** Обрезка до `n` символов с ASCII-многоточием (upstream-семантика). */
export function snippet(text: string, n: number): string {
  return text.length > n ? `${text.slice(0, n)}...` : text;
}

/** Момент времени, разобранный из аргумента. */
type Moment = { ok: true; value: Date | null } | { ok: false; content: string };

const FREQS: readonly string[] = ['daily', 'weekly', 'monthly', 'yearly'];
const NAIVE_ISO =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/;
const ZONED_ISO = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * ISO-8601 → Date. Строка без оффсета — локальное время пользователя.
 * `null` — не ISO / невалидная дата.
 */
function parseWhen(raw: unknown, timeZone: string): Date | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;

  if (ZONED_ISO.test(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  const naive = NAIVE_ISO.exec(value);
  if (!naive) return null;
  const [, y, mo, d, h, mi, s, ms] = naive;
  const naiveUtc = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h ?? '0'),
    Number(mi ?? '0'),
    Number(s ?? '0'),
    Number((ms ?? '0').padEnd(3, '0')),
  );
  // two-pass: смещение может измениться на границе DST
  const first = new Date(naiveUtc - zoneOffsetMs(new Date(naiveUtc), timeZone));
  return new Date(naiveUtc - zoneOffsetMs(first, timeZone));
}

function readMoment(value: unknown, ctx: ToolContext, label: string): Moment {
  if (value === undefined || value === null || value === '') return { ok: true, value: null };
  const parsed = parseWhen(value, ctx.timezone);
  if (!parsed) {
    return {
      ok: false,
      content: `${label} должен быть датой ISO-8601 (например «2026-03-16T09:00:00+01:00» или «2026-03-16 09:00»).`,
    };
  }
  return { ok: true, value: parsed };
}

type ItemTypeParse = { ok: true; value: TaskItemType | undefined } | { ok: false; content: string };

function readItemType(raw: unknown): ItemTypeParse {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, content: 'item_type должен быть "task" или "event".' };
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return { ok: true, value: undefined };
  if (normalized === 'task' || normalized === 'event') {
    return { ok: true, value: normalized };
  }
  return { ok: false, content: 'item_type должен быть "task" или "event".' };
}

/** Напоминание: `remind_in_minutes` приоритетнее `remind_at` (паритет с upstream). */
function readReminder(args: ToolArgs, ctx: ToolContext): Moment {
  const minutesRaw = args.remind_in_minutes;
  if (minutesRaw !== undefined && minutesRaw !== null && minutesRaw !== '') {
    const minutes = asInt(minutesRaw);
    if (minutes === null) return { ok: false, content: 'remind_in_minutes должен быть целым числом.' };
    return { ok: true, value: addMinutes(ctx.now, minutes) };
  }
  return readMoment(args.remind_at, ctx, 'remind_at');
}

type RecurrenceParse = { ok: true; value: RecurrenceRule | null } | { ok: false; content: string };

const RECURRENCE_HINT =
  'recurrence — объект вида {"freq": "weekly", "interval": 2, "weekdays": [0, 2]} (freq: daily|weekly|monthly|yearly).';

/** Структурное правило повтора. Строка допускается только с именем частоты или «none». */
function readRecurrence(value: unknown): RecurrenceParse {
  if (value === undefined || value === null || value === '') return { ok: true, value: null };
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (!lower) return { ok: true, value: null };
    if (['none', 'нет', 'отменить', 'без повтора'].includes(lower)) return { ok: true, value: null };
    if (FREQS.includes(lower)) return { ok: true, value: { freq: lower as RecurrenceRule['freq'] } };
    return { ok: false, content: RECURRENCE_HINT };
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, content: RECURRENCE_HINT };
  }

  const raw = value as Record<string, unknown>;
  const freq = typeof raw.freq === 'string' ? raw.freq.trim().toLowerCase() : '';
  if (!FREQS.includes(freq)) return { ok: false, content: RECURRENCE_HINT };

  const rule: RecurrenceRule = { freq: freq as RecurrenceRule['freq'] };

  if (raw.interval !== undefined && raw.interval !== null) {
    const interval = asInt(raw.interval);
    if (interval === null || interval < 1) {
      return { ok: false, content: 'interval в recurrence должен быть целым числом ≥ 1.' };
    }
    rule.interval = interval;
  }

  if (raw.weekdays !== undefined && raw.weekdays !== null) {
    if (!Array.isArray(raw.weekdays)) {
      return { ok: false, content: 'weekdays в recurrence — массив чисел 0..6 (0 = понедельник).' };
    }
    const days: number[] = [];
    for (const item of raw.weekdays) {
      const day = asInt(item);
      if (day === null || day < 0 || day > 6) {
        return { ok: false, content: 'weekdays в recurrence — массив чисел 0..6 (0 = понедельник).' };
      }
      if (!days.includes(day)) days.push(day);
    }
    if (days.length > 0) rule.weekdays = days;
  }

  if (raw.until !== undefined && raw.until !== null && raw.until !== '') {
    if (typeof raw.until !== 'string' || !DATE_ONLY.test(raw.until.trim())) {
      return { ok: false, content: 'until в recurrence — дата «YYYY-MM-DD».' };
    }
    rule.until = raw.until.trim();
  }

  if (raw.count !== undefined && raw.count !== null) {
    const count = asInt(raw.count);
    if (count === null || count < 1) {
      return { ok: false, content: 'count в recurrence должен быть целым числом ≥ 1.' };
    }
    rule.count = count;
  }

  return { ok: true, value: rule };
}

/** Человекочитаемый повтор (порт `format_recurrence_ru`). */
function recurrenceRu(rule: RecurrenceRule): string {
  const interval = rule.interval !== undefined && rule.interval > 1 ? rule.interval : 1;
  switch (rule.freq) {
    case 'daily':
      return interval === 1 ? 'ежедневно' : `каждые ${interval} дн.`;
    case 'weekly':
      return interval === 1 ? 'еженедельно' : `каждые ${interval} нед.`;
    case 'monthly':
      return interval === 1 ? 'ежемесячно' : `каждые ${interval} мес.`;
    case 'yearly':
      return interval === 1 ? 'ежегодно' : `каждые ${interval} г.`;
    default:
      return rule.freq;
  }
}

/** `16.03.2026 в 09:00` в таймзоне пользователя. */
function dateInWords(date: Date, timeZone: string): string {
  return `${formatDate(date, timeZone)} в ${timeKey(date, timeZone)}`;
}

/** `16.03 09:00` — компактная метка напоминания (паритет с `list_tasks` upstream). */
function shortDate(date: Date, timeZone: string): string {
  return `${formatDate(date, timeZone).slice(0, 5)} ${timeKey(date, timeZone)}`;
}

const CATEGORY_ALIASES: Record<string, string> = {
  finance: 'финансы',
  finances: 'финансы',
  деньги: 'финансы',
  бюджет: 'финансы',
  долги: 'финансы',
  оплата: 'финансы',
  платежи: 'финансы',
};

const SUBCATEGORY_ALIASES: Record<string, string> = {
  'ютуб': 'youtube',
  'ютюб': 'youtube',
  'youtube': 'youtube',
  'гигиена и чистота дома': 'гигиена и уборка',
  'гигиена': 'гигиена и уборка',
  'уборка': 'гигиена и уборка',
  'чистота': 'гигиена и уборка',
  'чистота дома': 'гигиена и уборка',
  'еда': 'питание',
};

function normName(value: string): string {
  return value.trim().toLowerCase().replace(/ё/g, 'е');
}

function matchCategory(
  categories: readonly TaskCategoryRow[],
  rawName: string,
): TaskCategoryRow | null {
  const exact = categories.find((c) => c.name === rawName);
  if (exact) return exact;
  const needle = normName(rawName);
  if (!needle) return null;
  const canonical = CATEGORY_ALIASES[needle] ?? needle;
  return (
    categories.find((c) => {
      const candidate = normName(c.name);
      return candidate === needle || candidate === canonical;
    }) ?? null
  );
}

async function loadAllSubcategories(
  userId: number,
  categories: readonly TaskCategoryRow[],
): Promise<TaskSubcategoryRow[]> {
  const nested = await Promise.all(categories.map((c) => listSubcategories(userId, c.id)));
  return nested.flat();
}

function matchSubcategory(
  subs: readonly TaskSubcategoryRow[],
  rawName: string,
): TaskSubcategoryRow | null {
  const needle = normName(rawName);
  if (!needle) return null;
  const canonical = SUBCATEGORY_ALIASES[needle] ?? needle;
  const exact = subs.find((s) => {
    const n = normName(s.name);
    return n === needle || n === canonical;
  });
  if (exact) return exact;
  if (canonical.length >= 4) {
    const matches = subs.filter((s) => normName(s.name).includes(canonical));
    if (matches.length === 1) return matches[0];
  }
  return null;
}

interface ResolvedCategoryAndSubcategory {
  categoryId: number | null;
  resolvedCategoryName: string | null;
  subcategoryId: number | null;
  resolvedSubcategoryName: string | null;
}

/**
 * Разрешает категорию и подкатегорию задачи (с алиасами RU/EN и авто-выводом
 * родительской категории по подкатегории, если `category_name` не задан).
 * Незнакомые категории по-прежнему не создаются (ADR-002).
 */
async function resolveCategoryAndSubcategory(
  ctx: ToolContext,
  categoryName: string | null,
  subcategoryName: string | null,
): Promise<ResolvedCategoryAndSubcategory> {
  if (!categoryName && !subcategoryName) {
    return {
      categoryId: null,
      resolvedCategoryName: null,
      subcategoryId: null,
      resolvedSubcategoryName: null,
    };
  }

  await ensureSystemCategories(ctx.userId);
  const categories = await listCategories(ctx.userId);

  let matchedCategory = categoryName ? matchCategory(categories, categoryName) : null;
  let matchedSub: TaskSubcategoryRow | null = null;

  if (subcategoryName) {
    if (matchedCategory) {
      const subs = await listSubcategories(ctx.userId, matchedCategory.id);
      matchedSub = matchSubcategory(subs, subcategoryName);
    } else if (!categoryName) {
      const allSubs = await loadAllSubcategories(ctx.userId, categories);
      matchedSub = matchSubcategory(allSubs, subcategoryName);
      if (matchedSub) {
        matchedCategory = categories.find((c) => c.id === matchedSub!.categoryId) ?? null;
      }
    }
  }

  return {
    categoryId: matchedCategory ? matchedCategory.id : null,
    resolvedCategoryName: matchedCategory ? matchedCategory.name : null,
    subcategoryId: matchedSub ? matchedSub.id : null,
    resolvedSubcategoryName: matchedSub ? matchedSub.name : null,
  };
}

function categoryMap(categories: readonly TaskCategoryRow[]): Map<number, string> {
  return new Map(categories.map((category) => [category.id, category.name]));
}

/** Шаги: `undefined` — не заданы, `null` — заданы невалидно. */
function asSteps(value: unknown): string[] | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return null;
  const steps: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) steps.push(item.trim());
  }
  return steps;
}

/** Корневые открытые задачи, свежие сверху (порт условия upstream). */
async function listOpenRoots(ctx: ToolContext): Promise<TaskRow[]> {
  const tasks = await listTasks(ctx.userId, { status: 'todo', parentId: null, limit: 500 });
  return tasks;
}

/** Поиск задачи по точному ID или названию с fail-closed проверкой неоднозначности. */
function formatTaskCandidate(task: TaskRow, timeZone: string): string {
  const parts: string[] = [`[#${task.id}] «${task.title}»`];
  const remindAt = fromIso(task.remindAt);
  const dueAt = fromIso(task.dueAt);
  if (remindAt) {
    parts.push(`⏰ ${shortDate(remindAt, timeZone)}`);
  } else if (dueAt) {
    parts.push(`📅 ${formatDate(dueAt, timeZone).slice(0, 5)}`);
  }
  return parts.join(' ');
}

function resolveTaskTarget(
  tasks: readonly TaskRow[],
  target: { taskId?: number; query: string | null },
  timeZone: string,
): { ok: true; task: TaskRow } | { ok: false; outcome: ToolOutcome } {
  if (target.taskId !== undefined) {
    const exact = tasks.find((task) => task.id === target.taskId);
    if (!exact) {
      return { ok: false, outcome: fail(`Не нашёл открытую задачу с ID #${target.taskId}.`) };
    }
    return { ok: true, task: exact };
  }

  const query = target.query?.trim() ?? '';
  const needle = query.toLowerCase();
  if (!needle) {
    return { ok: false, outcome: fail('Укажите задачу (query).') };
  }

  const exactMatches = tasks.filter((task) => task.title.trim().toLowerCase() === needle);
  if (exactMatches.length === 1) return { ok: true, task: exactMatches[0]! };
  if (exactMatches.length > 1) {
    const list = exactMatches.map((task) => formatTaskCandidate(task, timeZone)).join('; ');
    return {
      ok: false,
      outcome: fail(`Найдено несколько задач по запросу «${query}»: ${list}. Повторите вызов с точным task_id.`),
    };
  }

  const partialMatches = tasks.filter((task) => task.title.toLowerCase().includes(needle));
  if (partialMatches.length === 0) {
    return { ok: false, outcome: fail(`Не нашёл открытую задачу, похожую на «${query}».`) };
  }
  if (partialMatches.length === 1) return { ok: true, task: partialMatches[0]! };

  const list = partialMatches.map((task) => formatTaskCandidate(task, timeZone)).join('; ');
  return {
    ok: false,
    outcome: fail(`Найдено несколько задач по запросу «${query}»: ${list}. Повторите вызов с точным task_id.`),
  };
}

export function parseOptionalPositiveId(
  raw: unknown,
  field: string,
): { ok: true; value?: number } | { ok: false; outcome: ToolOutcome } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw === 'string' && raw.trim() === '') return { ok: true, value: undefined };
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw) && raw > 0) return { ok: true, value: raw };
    return { ok: false, outcome: fail(`${field} должен быть положительным целым числом.`) };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed > 0) return { ok: true, value: parsed };
    }
    return { ok: false, outcome: fail(`${field} должен быть положительным целым числом.`) };
  }
  return { ok: false, outcome: fail(`${field} должен быть положительным целым числом.`) };
}

// ---------------------------------------------------------------------------
// set_reminder
// ---------------------------------------------------------------------------

/**
 * Ставит напоминание: задача с `dueAt = remindAt`. Без времени — «через час»
 * от `ctx.now` (upstream-fallback).
 */
async function setReminder(args: ToolArgs, ctx: ToolContext): Promise<ToolOutcome> {
  const title = asText(args.title);
  if (!title) return fail('Укажите, о чём напомнить (title).');

  const reminder = readReminder(args, ctx);
  if (!reminder.ok) return fail(reminder.content);

  const recurrence = readRecurrence(args.recurrence);
  if (!recurrence.ok) return fail(recurrence.content);

  const itemTypeParsed = readItemType(args.item_type);
  if (!itemTypeParsed.ok) return fail(itemTypeParsed.content);

  const notes = args.notes === undefined ? null : asText(args.notes);
  const categoryName = asText(args.category_name);
  const subcategoryName = asText(args.subcategory_name);

  try {
    const resolved = await resolveCategoryAndSubcategory(ctx, categoryName, subcategoryName);
    const when = reminder.value ?? addMinutes(ctx.now, 60);
    const whenIso = toIso(when);

    const task = await createTask(ctx.userId, {
      title,
      itemType: inferTaskItemType(title, itemTypeParsed.value),
      categoryId: resolved.categoryId,
      subcategoryId: resolved.subcategoryId,
      notes,
      dueAt: whenIso,
      remindAt: whenIso,
      recurrence: recurrence.value,
    });

    const recDesc = recurrence.value ? `, повтор: ${recurrenceRu(recurrence.value)}` : '';
    // у «каждые 2 нед.» уже есть точка — второй не ставим
    const tail = recDesc.endsWith('.') ? '' : '.';
    const whenLabel = formatTelegramTime(when, dateInWords(when, ctx.timezone), 'dt');
    return {
      ok: true,
      content: `⏰ Напоминание установлено! Я пришлю уведомление в Telegram ${whenLabel} по задаче: «${task.title}»${recDesc}${tail} [#${task.id}]`,
      data: {
        task_id: task.id,
        title: task.title,
        item_type: task.itemType,
        category_id: task.categoryId,
        subcategory_id: task.subcategoryId,
        subcategory_name: resolved.resolvedSubcategoryName,
        remind_at: task.remindAt,
        due_at: task.dueAt,
        recurrence: task.recurrence,
      },
    };
  } catch (error) {
    return fail(`Не удалось установить напоминание: ${errorText(error)}`);
  }
}

// ---------------------------------------------------------------------------
// add_task
// ---------------------------------------------------------------------------

/**
 * Добавляет задачу: категория, шаги, заметки, напоминание, срок, повтор.
 * `due_at` без `remind_at` → срок; напоминание без срока → срок = напоминание.
 */
async function addTask(args: ToolArgs, ctx: ToolContext): Promise<ToolOutcome> {
  const title = asText(args.title);
  if (!title) return fail('Укажите название задачи (title).');

  const reminder = readReminder(args, ctx);
  if (!reminder.ok) return fail(reminder.content);

  const due = readMoment(args.due_at, ctx, 'due_at');
  if (!due.ok) return fail(due.content);

  const recurrence = readRecurrence(args.recurrence);
  if (!recurrence.ok) return fail(recurrence.content);

  const itemTypeParsed = readItemType(args.item_type);
  if (!itemTypeParsed.ok) return fail(itemTypeParsed.content);

  const steps = asSteps(args.steps);
  if (steps === null) return fail('steps — массив строк с короткими шагами задачи.');

  const notes = args.notes === undefined ? null : asText(args.notes);
  const categoryName = asText(args.category_name);
  const subcategoryName = asText(args.subcategory_name);

  try {
    const resolved = await resolveCategoryAndSubcategory(ctx, categoryName, subcategoryName);
    const remindAt = reminder.value;
    const dueAt = due.value ?? remindAt;
    const itemType = inferTaskItemType(title, itemTypeParsed.value);

    const task = await createTask(ctx.userId, {
      title,
      itemType,
      categoryId: resolved.categoryId,
      subcategoryId: resolved.subcategoryId,
      notes,
      dueAt: dueAt ? toIso(dueAt) : null,
      remindAt: remindAt ? toIso(remindAt) : null,
      recurrence: recurrence.value,
    });

    let stepsCreated = 0;
    if (steps) {
      for (const [position, step] of steps.entries()) {
        await createTask(ctx.userId, {
          title: step,
          categoryId: resolved.categoryId,
          subcategoryId: resolved.subcategoryId,
          parentId: task.id,
          position,
        });
        stepsCreated += 1;
      }
    }

    const recDesc = recurrence.value ? `, повтор: ${recurrenceRu(recurrence.value)}` : '';
    const remindDesc = remindAt ? `, напомню ${dateInWords(remindAt, ctx.timezone)}` : '';
    const categoryPart =
      resolved.subcategoryId !== null && resolved.resolvedCategoryName && resolved.resolvedSubcategoryName
        ? `${resolved.resolvedCategoryName} · ${resolved.resolvedSubcategoryName}`
        : categoryName
          ? resolved.categoryId !== null
            ? (resolved.resolvedCategoryName ?? categoryName)
            : `без категории, «${categoryName}» не найдена`
          : resolved.resolvedSubcategoryName
            ? resolved.resolvedSubcategoryName
            : subcategoryName
              ? `без категории, подкатегория «${subcategoryName}» не найдена`
              : 'без категории';
    let content = `${task.itemType === 'event' ? 'Записал событие' : 'Записал задачу'}: «${task.title}» (категория: ${categoryPart})${recDesc}${remindDesc}`;
    if (stepsCreated > 0) content += ` с ${stepsCreated} шагами`;
    content += ` [#${task.id}]`;

    return {
      ok: true,
      content,
      data: {
        task_id: task.id,
        title: task.title,
        item_type: task.itemType,
        category_id: task.categoryId,
        category_name: resolved.resolvedCategoryName ?? categoryName,
        subcategory_id: task.subcategoryId,
        subcategory_name: resolved.resolvedSubcategoryName,
        notes: task.notes,
        due_at: task.dueAt,
        remind_at: task.remindAt,
        recurrence: task.recurrence,
        steps_created: stepsCreated,
      },
    };
  } catch (error) {
    return fail(`Не удалось добавить задачу: ${errorText(error)}`);
  }
}

// ---------------------------------------------------------------------------
// add_tasks_batch
// ---------------------------------------------------------------------------

interface BatchLine {
  title: string;
  itemType: TaskItemType;
  categoryName: string | null;
  subcategoryName: string | null;
  notes: string | null;
  remindAt: string | null;
  dueAt: string | null;
  recurrence: RecurrenceRule | null;
}

/**
 * Пакетное добавление задач (импорт списка со скриншота или из текста).
 * `due_at` и `remind_at` хранятся раздельно; напоминание без срока → `dueAt = remindAt` (как в `addTask`).
 */
async function addTasksBatch(args: ToolArgs, ctx: ToolContext): Promise<ToolOutcome> {
  const raw = args.tasks;
  if (!Array.isArray(raw) || raw.length === 0) return fail('Список задач пуст.');

  const parsed: BatchLine[] = [];
  const skipped: number[] = [];

  for (const [index, item] of raw.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      skipped.push(index);
      continue;
    }
    const entry = item as Record<string, unknown>;
    const title = asText(entry.title);
    if (!title) {
      skipped.push(index);
      continue;
    }

    const reminder = readMoment(entry.remind_at, ctx, 'remind_at');
    if (!reminder.ok) return fail(reminder.content);
    const due = readMoment(entry.due_at, ctx, 'due_at');
    if (!due.ok) return fail(due.content);
    const recurrence = readRecurrence(entry.recurrence);
    if (!recurrence.ok) return fail(recurrence.content);
    const itemTypeParsed = readItemType(entry.item_type);
    if (!itemTypeParsed.ok) return fail(itemTypeParsed.content);

    const remindAt = reminder.value;
    const dueAt = due.value ?? remindAt;
    const categoryName = asText(entry.category_name) ?? asText(entry.category);
    const subcategoryName = asText(entry.subcategory_name) ?? asText(entry.subcategory);

    parsed.push({
      title,
      itemType: inferTaskItemType(title, itemTypeParsed.value),
      categoryName,
      subcategoryName,
      notes: asText(entry.notes),
      remindAt: remindAt ? toIso(remindAt) : null,
      dueAt: dueAt ? toIso(dueAt) : null,
      recurrence: recurrence.value,
    });
  }

  if (parsed.length === 0) return fail('Не удалось добавить задачи (пустые названия).');

  try {
    const lines: string[] = [];
    const createdIds: number[] = [];

    for (const line of parsed) {
      const resolved = await resolveCategoryAndSubcategory(
        ctx,
        line.categoryName,
        line.subcategoryName,
      );
      const task = await createTask(ctx.userId, {
        title: line.title,
        itemType: line.itemType,
        categoryId: resolved.categoryId,
        subcategoryId: resolved.subcategoryId,
        notes: line.notes,
        dueAt: line.dueAt,
        remindAt: line.remindAt,
        recurrence: line.recurrence,
      });
      createdIds.push(task.id);

      const cat =
        resolved.subcategoryId !== null && resolved.resolvedCategoryName && resolved.resolvedSubcategoryName
          ? `${resolved.resolvedCategoryName} · ${resolved.resolvedSubcategoryName}`
          : line.categoryName
            ? resolved.categoryId !== null
              ? (resolved.resolvedCategoryName ?? line.categoryName)
              : `${line.categoryName} → без категории (не найдена)`
            : 'без категории';
      const recPart = line.recurrence ? ` [🔁 ${recurrenceRu(line.recurrence)}]` : '';
      const notePart = line.notes ? ` — ${line.notes}` : '';
      lines.push(`• «${line.title}» [${cat}]${recPart}${notePart} [#${task.id}]`);
    }

    return {
      ok: true,
      content: `Успешно зафиксировал ${lines.length} задач в списке дел:\n${lines.join('\n')}`,
      data: {
        created: createdIds,
        count: createdIds.length,
        skipped,
      },
    };
  } catch (error) {
    return fail(`Не удалось добавить задачи: ${errorText(error)}`);
  }
}

// ---------------------------------------------------------------------------
// complete_task
// ---------------------------------------------------------------------------

/**
 * Отмечает задачу выполненной по названию/фрагменту; при повторе создаёт
 * следующую итерацию.
 */
async function completeTaskTool(args: ToolArgs, ctx: ToolContext): Promise<ToolOutcome> {
  const idRes = parseOptionalPositiveId(args.task_id, 'task_id');
  if (!idRes.ok) return idRes.outcome;
  const query = asText(args.query);
  if (idRes.value === undefined && !query) return fail('Укажите задачу (query).');

  try {
    // Паритет с upstream: ищем среди ВСЕХ открытых задач (включая шаги), свежие сверху.
    const tasks = await listTasks(ctx.userId, { status: 'todo', limit: 500 });
    const resolved = resolveTaskTarget(tasks, { taskId: idRes.value, query }, ctx.timezone);
    if (!resolved.ok) return resolved.outcome;
    const matched = resolved.task;

    const result = await completeTask(ctx.userId, matched.id);
    if (!result.completed) return fail(`Не нашёл открытую задачу, похожую на «${query ?? `#${matched.id}`}».`);

    const next = result.nextTask;
    const nextPart = next
      ? ` Создано следующее повторение на ${dateInWords(
          fromIso(next.remindAt) ?? fromIso(next.dueAt) ?? ctx.now,
          ctx.timezone,
        )}!`
      : '';

    return {
      ok: true,
      content: `Отлично! Задача «${matched.title}» выполнена 🎉${nextPart}`,
      data: {
        task_id: matched.id,
        title: matched.title,
        next_task_id: next ? next.id : null,
        next_due_at: next ? next.dueAt : null,
      },
    };
  } catch (error) {
    return fail(`Не удалось завершить задачу: ${errorText(error)}`);
  }
}

// ---------------------------------------------------------------------------
// list_tasks
// ---------------------------------------------------------------------------

/**
 * Открытые корневые задачи: категория, повтор, ближайшее напоминание, число
 * шагов. Фильтр по категории — по имени (без регистра).
 */
async function listTasksTool(args: ToolArgs, ctx: ToolContext): Promise<ToolOutcome> {
  const idRes = parseOptionalPositiveId(args.task_id, 'task_id');
  if (!idRes.ok) return idRes.outcome;
  const includeSteps = args.include_steps === true || idRes.value !== undefined;
  const categoryName = asText(args.category_name);
  const subcategoryName = asText(args.subcategory_name);
  const itemTypeParsed = readItemType(args.item_type);
  if (!itemTypeParsed.ok) return fail(itemTypeParsed.content);

  try {
    const allCategories = await listCategories(ctx.userId);
    const categories = categoryMap(allCategories);
    const allSubcategories = await loadAllSubcategories(ctx.userId, allCategories);
    const subMap = new Map(allSubcategories.map((sub) => [sub.id, sub.name]));
    const all = includeSteps
      ? await listTasks(ctx.userId, { limit: 1000 })
      : await listTasks(ctx.userId, { status: 'todo', limit: 500 });

    let roots = all.filter((task) => task.parentId === null && task.status === 'todo');
    if (itemTypeParsed.value) {
      roots = roots.filter((task) => task.itemType === itemTypeParsed.value);
    }
    if (idRes.value !== undefined) {
      roots = roots.filter((task) => task.id === idRes.value);
      if (roots.length === 0) {
        return fail(`Не нашёл открытую задачу с ID #${idRes.value}.`);
      }
    }
    if (categoryName) {
      const needle = normName(categoryName);
      roots = roots.filter((task) => {
        const name = task.categoryId === null ? null : categories.get(task.categoryId);
        return name ? normName(name) === needle : false;
      });
    }
    if (subcategoryName) {
      const needle = normName(subcategoryName);
      const canonical = SUBCATEGORY_ALIASES[needle] ?? needle;
      const matchedIds = new Set(
        allSubcategories
          .filter((s) => {
            const n = normName(s.name);
            return n === needle || n === canonical;
          })
          .map((s) => s.id),
      );
      if (matchedIds.size === 0) {
        const sub = matchSubcategory(allSubcategories, subcategoryName);
        if (sub) matchedIds.add(sub.id);
      }
      roots = roots.filter((task) => task.subcategoryId !== null && matchedIds.has(task.subcategoryId));
    }

    const stepsByParent = new Map<number, number>();
    const stepRowsByParent = new Map<number, TaskRow[]>();
    for (const task of all) {
      if (task.parentId === null) continue;
      if (task.status === 'todo') {
        stepsByParent.set(task.parentId, (stepsByParent.get(task.parentId) ?? 0) + 1);
      }
      if (includeSteps && task.status !== 'cancelled') {
        const bucket = stepRowsByParent.get(task.parentId);
        if (bucket) bucket.push(task);
        else stepRowsByParent.set(task.parentId, [task]);
      }
    }
    if (includeSteps) {
      for (const bucket of stepRowsByParent.values()) {
        bucket.sort((a, b) => a.position - b.position || a.id - b.id);
      }
    }

    roots.sort((a, b) => {
      const left = fromIso(a.remindAt);
      const right = fromIso(b.remindAt);
      if (left === null && right === null) return 0;
      if (left === null) return 1;
      if (right === null) return -1;
      return left.getTime() - right.getTime();
    });

    const top = roots.slice(0, 20);
    if (top.length === 0) {
      return {
        ok: true,
        content: 'У вас пока нет открытых задач. Отличный момент для отдыха или новой идеи!',
        data: { tasks: [], count: 0 },
      };
    }

    const lines: string[] = ['Ваши актуальные дела:'];
    for (const task of top) {
      const category = task.categoryId === null ? null : categories.get(task.categoryId);
      const subcategory = task.subcategoryId === null ? null : subMap.get(task.subcategoryId);
      const cat =
        category && subcategory
          ? ` [${category} · ${subcategory}]`
          : category
            ? ` [${category}]`
            : subcategory
              ? ` [${subcategory}]`
              : '';
      const steps = stepsByParent.get(task.id) ?? 0;
      const sub = steps > 0 ? ` (${steps} шагов)` : '';
      const rec = task.recurrence ? ` 🔁 ${recurrenceRu(task.recurrence)}` : '';
      const kindTag = task.itemType === 'event' ? ' [событие]' : '';
      const remindAt = fromIso(task.remindAt);
      const dueAt = fromIso(task.dueAt);
      const remind = remindAt ? ` ⏰ ${shortDate(remindAt, ctx.timezone)}` : '';
      const dueShort = dueAt ? formatDate(dueAt, ctx.timezone).slice(0, 5) : '';
      const remindShort = remindAt ? formatDate(remindAt, ctx.timezone).slice(0, 5) : '';
      const due = dueAt && (!remindAt || dueShort !== remindShort) ? ` 📅 ${dueShort}` : '';
      lines.push(`• ${task.title}${kindTag}${cat}${rec}${remind}${due}${sub} [#${task.id}]`);
      if (includeSteps) {
        if (task.notes?.trim()) {
          lines.push(`  📝 ${task.notes.trim()}`);
        }
        const children = stepRowsByParent.get(task.id) ?? [];
        for (const [idx, step] of children.entries()) {
          const mark = step.status === 'done' ? '☑' : '☐';
          lines.push(`  ${idx + 1}. ${mark} ${step.title} [#${step.id}]`);
        }
      }
    }

    return {
      ok: true,
      content: lines.join('\n'),
      data: {
        count: top.length,
        tasks: top.map((task) => ({
          id: task.id,
          title: task.title,
          item_type: task.itemType,
          category: task.categoryId === null ? null : (categories.get(task.categoryId) ?? null),
          subcategory: task.subcategoryId === null ? null : (subMap.get(task.subcategoryId) ?? null),
          remind_at: task.remindAt,
          due_at: task.dueAt,
          recurrence: task.recurrence,
          subtasks_count: stepsByParent.get(task.id) ?? 0,
          ...(includeSteps
            ? {
                notes: task.notes,
                steps: (stepRowsByParent.get(task.id) ?? []).map((s) => ({
                  id: s.id,
                  title: s.title,
                  status: s.status,
                  position: s.position,
                })),
              }
            : {}),
        })),
      },
    };
  } catch (error) {
    return fail(`Не удалось получить список задач: ${errorText(error)}`);
  }
}

// ---------------------------------------------------------------------------
// update_task
// ---------------------------------------------------------------------------

/**
 * Правит задачу: название, напоминание/срок, категория, заметка, повтор, шаги.
 * Пустой набор изменений → `ok:false` (паритет с upstream).
 */
async function updateTaskTool(args: ToolArgs, ctx: ToolContext): Promise<ToolOutcome> {
  const idRes = parseOptionalPositiveId(args.task_id, 'task_id');
  if (!idRes.ok) return idRes.outcome;
  const query = asText(args.query);
  if (idRes.value === undefined && !query) return fail('Укажите задачу (query).');

  const newTitle = args.new_title === undefined ? null : asText(args.new_title);
  const reminder = readReminder(args, ctx);
  if (!reminder.ok) return fail(reminder.content);
  const due = readMoment(args.due_at, ctx, 'due_at');
  if (!due.ok) return fail(due.content);
  const recurrence = readRecurrence(args.recurrence);
  if (!recurrence.ok) return fail(recurrence.content);
  const itemTypeParsed = readItemType(args.item_type);
  if (!itemTypeParsed.ok) return fail(itemTypeParsed.content);

  const steps = asSteps(args.steps);
  if (steps === null) return fail('steps — массив строк с короткими шагами задачи.');

  let stepsMode: 'append' | 'replace' = 'append';
  if (args.steps_mode !== undefined && args.steps_mode !== null) {
    const rawMode = typeof args.steps_mode === 'string' ? args.steps_mode.trim().toLowerCase() : '';
    if (rawMode !== 'append' && rawMode !== 'replace') {
      return fail('steps_mode должен быть "append" или "replace".');
    }
    if (steps === undefined) {
      return fail('Для steps_mode необходимо передать массив steps.');
    }
    stepsMode = rawMode;
  }

  try {
    const roots = await listOpenRoots(ctx);
    const resolved = resolveTaskTarget(roots, { taskId: idRes.value, query }, ctx.timezone);
    if (!resolved.ok) return resolved.outcome;
    const task = resolved.task;

    const patch: Parameters<typeof updateTask>[2] = {};
    const changes: string[] = [];

    if (newTitle) {
      patch.title = newTitle;
      changes.push(`название: «${newTitle}»`);
    }

    const remindAt = reminder.value;
    const dueAt = due.value ?? remindAt;

    if (remindAt) {
      patch.remindAt = toIso(remindAt);
      changes.push(`напоминание: ${dateInWords(remindAt, ctx.timezone)}`);
    }
    if (dueAt) {
      patch.dueAt = toIso(dueAt);
      // «срок» описываем отдельно только если напоминание не задавали (upstream)
      if (!remindAt) changes.push(`срок: ${dateInWords(dueAt, ctx.timezone)}`);
    }

    if (args.category_name !== undefined && args.category_name !== null) {
      const categoryName = asText(args.category_name);
      if (categoryName) {
        await ensureSystemCategories(ctx.userId);
        const available = await listCategories(ctx.userId);
        const category = matchCategory(available, categoryName);
        if (!category) {
          const names = available.map((item) => item.name).join(', ');
          return fail(
            `Категория «${categoryName}» не найдена. Доступные категории: ${names || 'нет — создайте категорию в интерфейсе'}.`,
          );
        }
        patch.categoryId = category.id;
        changes.push(`категория: ${category.name}`);
        if (
          category.id !== task.categoryId &&
          args.subcategory_name === undefined &&
          task.subcategoryId !== null
        ) {
          patch.subcategoryId = null;
        }
      }
    }

    if (args.subcategory_name !== undefined) {
      const subInput = asText(args.subcategory_name);
      if (args.subcategory_name === null || subInput === null) {
        patch.subcategoryId = null;
        changes.push('подкатегория: —');
      } else {
        await ensureSystemCategories(ctx.userId);
        const targetCategoryId = patch.categoryId ?? null;
        let candidates: TaskSubcategoryRow[] = [];
        let matchedSub: TaskSubcategoryRow | null = null;
        if (targetCategoryId !== null) {
          candidates = await listSubcategories(ctx.userId, targetCategoryId);
          matchedSub = matchSubcategory(candidates, subInput);
        } else {
          const categories = await listCategories(ctx.userId);
          if (task.categoryId !== null) {
            const currentSubs = await listSubcategories(ctx.userId, task.categoryId);
            matchedSub = matchSubcategory(currentSubs, subInput);
          }
          candidates = await loadAllSubcategories(ctx.userId, categories);
          if (!matchedSub) {
            matchedSub = matchSubcategory(candidates, subInput);
          }
          if (matchedSub && matchedSub.categoryId !== task.categoryId) {
            patch.categoryId = matchedSub.categoryId;
          }
        }
        if (!matchedSub) {
          const names = candidates.map((s) => s.name).join(', ');
          return fail(
            `Подкатегория «${subInput}» не найдена. Доступные подкатегории: ${names || 'нет — создайте в интерфейсе'}.`,
          );
        }
        patch.subcategoryId = matchedSub.id;
        changes.push(`подкатегория: ${matchedSub.name}`);
      }
    }

    if (args.notes !== undefined) {
      const notes = asText(args.notes);
      patch.notes = notes;
      changes.push(`заметка: ${notes ?? '—'}`);
    }

    if (args.recurrence !== undefined && args.recurrence !== null) {
      if (recurrence.value === null) {
        patch.recurrence = null;
        changes.push('повтор отключён');
      } else {
        patch.recurrence = recurrence.value;
        changes.push(`повтор: ${recurrenceRu(recurrence.value)}`);
      }
    }

    if (itemTypeParsed.value !== undefined) {
      patch.itemType = itemTypeParsed.value;
      changes.push(`тип: ${itemTypeParsed.value === 'event' ? 'событие' : 'задача'}`);
    }

    const hasStepMutation = steps !== undefined && (steps.length > 0 || stepsMode === 'replace');
    if (changes.length === 0 && !hasStepMutation) {
      return fail(`Для задачи «${task.title}» не указано никаких изменений.`);
    }

    let existingChildren: TaskRow[] = [];
    let doneSteps: TaskRow[] = [];
    let openSteps: TaskRow[] = [];
    if (hasStepMutation) {
      existingChildren = await listTasks(ctx.userId, {
        parentId: task.id,
        autoAdvance: false,
        limit: 500,
      });
      doneSteps = existingChildren.filter((c) => c.status === 'done');
      openSteps = existingChildren.filter((c) => c.status !== 'done' && c.status !== 'cancelled');
      if (stepsMode === 'replace' && openSteps.length >= 2 && args.confirm !== true) {
        return {
          ok: false,
          content:
            `У задачи «${task.title}» уже есть ${openSteps.length} открытых шагов (${openSteps.map((s) => `«${s.title}»`).join(', ')}). ` +
            'Спроси у пользователя подтверждение перед заменой (старые открытые шаги уйдут в корзину на 30 дней, выполненные останутся) ' +
            'и после явного «да» повтори вызов с confirm: true.',
          data: {
            confirm_required: true,
            open_steps_count: openSteps.length,
          },
        };
      }
    }

    let updated: TaskRow = task;
    if (Object.keys(patch).length > 0) {
      const patched = await updateTask(ctx.userId, task.id, patch);
      if (!patched) return fail(`Не нашёл открытую задачу, похожую на «${query ?? `#${task.id}`}».`);
      updated = patched;
    }

    const createdStepIds: number[] = [];
    let stepsRemoved = 0;
    if (hasStepMutation && steps) {
      if (stepsMode === 'replace') {
        for (const child of openSteps) {
          const removed = await softDeleteTask(ctx.userId, child.id);
          if (removed) stepsRemoved += 1;
        }
        const maxDonePos = doneSteps.reduce((m, s) => Math.max(m, s.position), -1);
        let nextPos = maxDonePos + 1;
        for (const stepTitle of steps) {
          const createdStep = await createTask(ctx.userId, {
            title: stepTitle,
            categoryId: updated.categoryId,
            subcategoryId: updated.subcategoryId,
            parentId: task.id,
            position: nextPos++,
          });
          createdStepIds.push(createdStep.id);
        }
        if (createdStepIds.length > 0) {
          changes.push(
            `шаги заменены: ${createdStepIds.length}${stepsRemoved > 0 ? ` (старых в корзину: ${stepsRemoved})` : ''}`,
          );
        } else {
          changes.push(`открытые шаги очищены (в корзину: ${stepsRemoved})`);
        }
      } else {
        const maxPos = existingChildren.reduce((m, s) => Math.max(m, s.position), -1);
        let nextPos = maxPos + 1;
        for (const stepTitle of steps) {
          const createdStep = await createTask(ctx.userId, {
            title: stepTitle,
            categoryId: updated.categoryId,
            subcategoryId: updated.subcategoryId,
            parentId: task.id,
            position: nextPos++,
          });
          createdStepIds.push(createdStep.id);
        }
        changes.push(`добавлено шагов: ${createdStepIds.length}`);
      }
    }

    const titleUsed = newTitle ?? task.title;
    return {
      ok: true,
      content: `✅ Задача «${titleUsed}» успешно обновлена (${changes.join(', ')}).`,
      data: {
        task_id: updated.id,
        title: updated.title,
        item_type: updated.itemType,
        category_id: updated.categoryId,
        subcategory_id: updated.subcategoryId,
        notes: updated.notes,
        due_at: updated.dueAt,
        remind_at: updated.remindAt,
        recurrence: updated.recurrence,
        changes,
        steps_added: createdStepIds.length,
        steps_removed: stepsRemoved,
        step_ids: createdStepIds,
        steps_mode: hasStepMutation ? stepsMode : null,
      },
    };
  } catch (error) {
    return fail(`Не удалось обновить задачу: ${errorText(error)}`);
  }
}

// ---------------------------------------------------------------------------
// delete_task
// ---------------------------------------------------------------------------

/** Мягкое удаление задачи в корзину (30 дней). */
async function deleteTaskTool(args: ToolArgs, ctx: ToolContext): Promise<ToolOutcome> {
  const idRes = parseOptionalPositiveId(args.task_id, 'task_id');
  if (!idRes.ok) return idRes.outcome;
  const query = asText(args.query);
  if (idRes.value === undefined && !query) return fail('Укажите задачу (query).');

  try {
    const roots = await listOpenRoots(ctx);
    const resolved = resolveTaskTarget(roots, { taskId: idRes.value, query }, ctx.timezone);
    if (!resolved.ok) return resolved.outcome;
    const task = resolved.task;

    const deleted = await softDeleteTask(ctx.userId, task.id);
    if (!deleted) return fail(`Не удалось удалить задачу «${task.title}».`);

    return {
      ok: true,
      content: `🗑️ Задача «${task.title}» удалена и перемещена в корзину (будет храниться 30 дней).`,
      data: { task_id: task.id, title: task.title, deleted: true },
    };
  } catch (error) {
    return fail(`Не удалось удалить задачу: ${errorText(error)}`);
  }
}

// ---------------------------------------------------------------------------
// auto_detect_tasks
// ---------------------------------------------------------------------------

const AUTO_DETECT_STOP_WORDS = new Set([
  'оплата',
  'расход',
  'перевод',
  'деньги',
  'купил',
  'купила',
  'сделал',
  'сделала',
  'отправил',
  'отправила',
  'евро',
  'рублей',
  'счёт',
  'банка',
  'оплатил',
  'оплатила',
]);

const WORD_RE = /[a-zA-Zа-яА-ЯёЁ0-9]{4,}/g;

/**
 * Авто-детект выполненной задачи (порт `auto_detect_completed_task` без LLM):
 * ключевые слова действия (стемы по 5 символов) ищутся в названии/заметках
 * открытых корневых задач; первое совпадение закрывается.
 */
async function autoDetectTasks(args: ToolArgs, ctx: ToolContext): Promise<ToolOutcome> {
  const actionText = asText(args.action_text) ?? asText(args.text);
  if (!actionText) return fail('Укажите текст выполненного действия (action_text).');

  if (actionText.length < 3) {
    return fail(`Не нашёл открытых задач, совпадающих с действием «${actionText}».`);
  }

  try {
    const rawWords = actionText.toLowerCase().match(WORD_RE) ?? [];
    let keywords = rawWords.filter((word) => !AUTO_DETECT_STOP_WORDS.has(word));
    if (keywords.length === 0 && rawWords.length > 0) keywords = rawWords.slice(0, 3);
    if (keywords.length === 0) {
      return fail(`Не нашёл открытых задач, совпадающих с действием «${actionText}».`);
    }

    const roots = await listOpenRoots(ctx);
    let matched: TaskRow | null = null;
    for (const task of roots) {
      const haystack = `${task.title.toLowerCase()} ${(task.notes ?? '').toLowerCase()}`;
      for (const keyword of keywords) {
        const stem = keyword.length >= 5 ? keyword.slice(0, 5) : keyword;
        if (haystack.includes(stem)) {
          matched = task;
          break;
        }
      }
      if (matched) break;
    }

    if (!matched) {
      return fail(`Не нашёл открытых задач, совпадающих с действием «${actionText}».`);
    }

    const result = await completeTask(ctx.userId, matched.id);
    if (!result.completed) {
      return fail(`Не нашёл открытых задач, совпадающих с действием «${actionText}».`);
    }

    const next = result.nextTask;
    const details = next
      ? `создано следующее повторение на ${dateInWords(
          fromIso(next.remindAt) ?? fromIso(next.dueAt) ?? ctx.now,
          ctx.timezone,
        )}`
      : null;

    return {
      ok: true,
      content: `🎯 Авто-детект: задача «${matched.title}» найдена и успешно отмечена выполненной! 🎉${
        details ? ` (${details})` : ''
      }`,
      data: {
        task_id: matched.id,
        title: matched.title,
        next_task_id: next ? next.id : null,
        details,
      },
    };
  } catch (error) {
    return fail(`Не удалось обработать действие: ${errorText(error)}`);
  }
}

// ---------------------------------------------------------------------------
// Экспорт
// ---------------------------------------------------------------------------

/** Константы, не фабрики: реестр регистрирует их как есть. */
export const tasksTools: Tool[] = [
  {
    name: 'set_reminder',
    effect: { kind: 'create' },
    description:
      'Напоминание в Telegram (ISO-8601 или смещение в минутах, опц. повтор).',
    schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Текст напоминания.' },
        remind_at: {
          type: 'string',
          description: 'ISO-8601 или «YYYY-MM-DD HH:MM» (локальное время).',
        },
        remind_in_minutes: {
          type: 'integer',
          description: 'Через N минут.',
        },
        recurrence: {
          type: 'object',
          description: '{"freq":"daily|weekly|monthly|yearly","interval":N}.',
        },
        notes: { type: 'string', description: 'Детали.' },
        category_name: {
          type: 'string',
          description: 'Категория.',
        },
        subcategory_name: {
          type: 'string',
          description: 'Подкатегория.',
        },
        item_type: {
          type: 'string',
          enum: ['task', 'event'],
          description:
            'Тип: "event" для событий и фиксированных дат (дни рождения, праздники, встречи — не копятся в просрочке), иначе "task".',
        },
      },
      required: ['title'],
    },
    run: setReminder,
  },
  {
    name: 'add_task',
    effect: { kind: 'create' },
    description:
      'Добавить задачу (категория, подкатегория, шаги, заметки, напоминание, срок, повтор).',
    schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Название.' },
        item_type: {
          type: 'string',
          enum: ['task', 'event'],
          description:
            'Тип: "event" для событий и фиксированных дат (дни рождения, праздники, встречи — не переносятся в просрочку), иначе "task".',
        },
        category_name: {
          type: 'string',
          description: 'Категория.',
        },
        subcategory_name: {
          type: 'string',
          description: 'Подкатегория.',
        },
        steps: {
          type: 'array',
          items: { type: 'string' },
          description: 'Шаги (<=15 мин).',
        },
        notes: { type: 'string', description: 'Заметки.' },
        remind_at: { type: 'string', description: 'Напоминание ISO-8601.' },
        due_at: { type: 'string', description: 'Срок ISO-8601.' },
        recurrence: {
          type: 'object',
          description: '{"freq":"daily|weekly|monthly|yearly","interval":N}.',
        },
        remind_in_minutes: {
          type: 'integer',
          description: 'Через N минут.',
        },
      },
      required: ['title'],
    },
    run: addTask,
  },
  {
    name: 'add_tasks_batch',
    effect: { kind: 'create', bulk: true },
    description: 'Добавить несколько задач списком за один вызов.',
    schema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: 'Список задач.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Название (обяз.).' },
              item_type: {
                type: 'string',
                enum: ['task', 'event'],
                description: 'Тип: "event" для фиксированных дат/событий, иначе "task".',
              },
              category_name: { type: 'string', description: 'Категория.' },
              subcategory_name: { type: 'string', description: 'Подкатегория.' },
              notes: { type: 'string', description: 'Детали.' },
              remind_at: { type: 'string', description: 'Напоминание ISO-8601.' },
              due_at: { type: 'string', description: 'Срок ISO-8601.' },
              recurrence: {
                type: 'object',
                description: '{"freq":"daily|weekly|monthly|yearly"}.',
              },
            },
            required: ['title'],
          },
        },
      },
      required: ['tasks'],
    },
    run: addTasksBatch,
  },
  {
    name: 'complete_task',
    effect: { kind: 'mutate' },
    description:
      'Отметить задачу выполненной (для повторяющейся создаст следующую).',
    schema: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: 'Точный ID задачи из списка.' },
        query: { type: 'string', description: 'Название или фрагмент (если без task_id).' },
      },
      required: [],
    },
    run: completeTaskTool,
  },
  {
    name: 'list_tasks',
    effect: { kind: 'read' },
    description:
      'Открытые задачи с категорией, повтором, напоминанием и шагами (с деталями шагов по include_steps или task_id).',
    schema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'number',
          description: 'Точный ID задачи для просмотра вместе с шагами и заметкой.',
        },
        include_steps: {
          type: 'boolean',
          description: 'Показать список дочерних микрошагов с их ID и статусом.',
        },
        category_name: { type: 'string', description: 'Фильтр по категории.' },
        subcategory_name: {
          type: 'string',
          description: 'Фильтр по подкатегории.',
        },
        item_type: {
          type: 'string',
          enum: ['task', 'event'],
          description: 'Опционально: фильтр по типу ("task" или "event").',
        },
      },
      required: [],
    },
    run: listTasksTool,
  },
  {
    name: 'update_task',
    effect: { kind: 'mutate' },
    description:
      'Обновить/перенести задачу (название, время, срок, категорию, заметку, повтор, шаги).',
    schema: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: 'Точный ID задачи из списка.' },
        query: { type: 'string', description: 'Название или фрагмент (если без task_id).' },
        new_title: { type: 'string', description: 'Новое название.' },
        item_type: {
          type: 'string',
          enum: ['task', 'event'],
          description: 'Сменить тип: "event" (фиксированная дата/событие) или "task".',
        },
        remind_at: { type: 'string', description: 'Напоминание ISO-8601.' },
        remind_in_minutes: {
          type: 'integer',
          description: 'Перенос на N минут.',
        },
        due_at: { type: 'string', description: 'Срок ISO-8601.' },
        category_name: { type: 'string', description: 'Категория.' },
        subcategory_name: {
          type: 'string',
          description: 'Подкатегория ("" — очистить).',
        },
        notes: { type: 'string', description: 'Заметка ("" — очистить).' },
        recurrence: {
          type: 'object',
          description: 'Правило повтора или "none".',
        },
        steps: {
          type: 'array',
          items: { type: 'string' },
          description: 'Список коротких микрошагов (2–15 мин) для задачи.',
        },
        steps_mode: {
          type: 'string',
          enum: ['append', 'replace'],
          description:
            'Режим обновления шагов: append (добавить, по умолчанию) или replace (заменить открытые шаги; выполненные сохраняются).',
        },
        confirm: {
          type: 'boolean',
          description:
            'Подтверждение замены, когда у задачи ≥ 2 открытых шагов (steps_mode="replace").',
        },
      },
      required: [],
    },
    run: updateTaskTool,
  },
  {
    name: 'delete_task',
    effect: { kind: 'destroy', recovery: 'trash' },
    description: 'Удалить задачу в корзину (хранится 30 дней).',
    schema: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: 'Точный ID задачи из списка.' },
        query: { type: 'string', description: 'Название или фрагмент (если без task_id).' },
      },
      required: [],
    },
    run: deleteTaskTool,
  },
  {
    name: 'auto_detect_tasks',
    effect: { kind: 'mutate' },
    description: 'Найти и закрыть выполненную по рассказу задачу.',
    schema: {
      type: 'object',
      properties: {
        action_text: { type: 'string', description: 'Текст о действии.' },
      },
      required: ['action_text'],
    },
    run: autoDetectTasks,
  },
];
