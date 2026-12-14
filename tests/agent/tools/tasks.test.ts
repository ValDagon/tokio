/**
 * Тулзы агента: задачи и напоминания (SPEC §3 T12).
 *
 * Держим инварианты тулз:
 *  - время считается только от `ctx.now`/`ctx.timezone`; строка без оффсета —
 *    локальное время пользователя;
 *  - кривые аргументы (даты, минуты, recurrence, шаги) дают `ok:false` с
 *    подсказкой, а не исключение;
 *  - категория ищется точным именем; неизвестная категория не создаётся и
 *    задача ложится без категории (`categoryId: null`);
 *  - `list_tasks` показывает только открытые корневые задачи, сортирует по
 *    ближайшему напоминанию (null — в конце) и считает открытые шаги;
 *  - `update_task`/`delete_task`/`auto_detect_tasks` работают только с открытыми
 *    корневыми задачами, `complete_task` — со всеми открытыми (включая шаги);
 *  - завершение повторяющейся задачи создаёт следующую итерацию, кроме
 *    `count <= 1`;
 *  - каждый пользователь видит и меняет только свои задачи.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { resetDb, sqliteDDL } from '../../mocks/sdk';
import { TABLES } from '../../../src/db/tables';
import { createTableStatements } from '../../../src/db/ddl';
import { tasksTools } from '../../../src/lib/agent/tools/tasks';
import type { Tool, ToolContext, ToolOutcome } from '../../../src/lib/agent/registry';
import {
  createTask,
  ensureSystemCategories,
  findCategoryByName,
  listTasks,
} from '../../../src/lib/dal/tasks';
import { listTrash } from '../../../src/lib/dal/misc';
import { ensureUser } from '../../../src/lib/dal/users';
import type { RecurrenceRule } from '../../../src/types';

const USER_A = 1;
const USER_B = 2;

/** Фиксированный момент: 15 марта, 11:00 по Белграду (UTC+1). */
const NOW = new Date('2026-03-15T10:00:00.000Z');

const CTX_A: ToolContext = {
  userId: USER_A,
  timezone: 'Europe/Belgrade',
  baseCurrency: 'EUR',
  now: NOW,
};

function contextFor(userId: number): ToolContext {
  return { ...CTX_A, userId };
}

function toolByName(name: string): Tool {
  const found = tasksTools.find((tool) => tool.name === name);
  if (!found) throw new Error(`тулза ${name} не зарегистрирована в tasksTools`);
  return found;
}

async function run(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext = CTX_A,
): Promise<ToolOutcome> {
  const outcome = await toolByName(name).run(args, ctx);
  return typeof outcome === 'string' ? { ok: true, content: outcome } : outcome;
}

async function categoryId(name: string, userId: number = USER_A): Promise<number> {
  await ensureSystemCategories(userId);
  const category = await findCategoryByName(userId, name);
  if (!category) throw new Error(`категория «${name}» не найдена`);
  return category.id;
}

interface ReminderData {
  task_id: number;
  title: string;
  remind_at: string | null;
  due_at: string | null;
  recurrence: RecurrenceRule | null;
}

interface AddTaskData {
  task_id: number;
  title: string;
  item_type: 'task' | 'event';
  category_id: number | null;
  category_name: string | null;
  notes: string | null;
  due_at: string | null;
  remind_at: string | null;
  recurrence: RecurrenceRule | null;
  steps_created: number;
}

interface BatchData {
  created: number[];
  count: number;
  skipped: number[];
}

interface CompleteData {
  task_id: number;
  title: string;
  next_task_id: number | null;
  next_due_at: string | null;
}

interface ListData {
  count: number;
  tasks: Array<{
    id: number;
    title: string;
    item_type: 'task' | 'event';
    category: string | null;
    remind_at: string | null;
    due_at: string | null;
    recurrence: RecurrenceRule | null;
    subtasks_count: number;
    notes?: string | null;
    steps?: Array<{ id: number; title: string; status: string; position: number }>;
  }>;
}

interface UpdateData {
  task_id: number;
  title: string;
  item_type: 'task' | 'event';
  category_id: number | null;
  notes: string | null;
  due_at: string | null;
  remind_at: string | null;
  recurrence: RecurrenceRule | null;
  changes: string[];
  steps_added?: number;
  steps_removed?: number;
  step_ids?: number[];
  steps_mode?: 'append' | 'replace' | null;
}

interface DeleteData {
  task_id: number;
  title: string;
  deleted: boolean;
}

interface DetectData {
  task_id: number;
  title: string;
  next_task_id: number | null;
  details: string | null;
}

beforeEach(async () => {
  resetDb();
  sqliteDDL(createTableStatements(TABLES));
  await ensureUser(USER_A);
  await ensureUser(USER_B);
});

// ---------------------------------------------------------------------------
// set_reminder
// ---------------------------------------------------------------------------

describe('set_reminder', () => {
  it('без title — ok:false с подсказкой', async () => {
    const outcome = await run('set_reminder', {});
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe('Укажите, о чём напомнить (title).');
  });

  it('ставит напоминание с ISO-датой и оффсетом (due = remind)', async () => {
    const outcome = await run('set_reminder', {
      title: 'Позвонить маме',
      remind_at: '2026-03-16T09:00:00+01:00',
    });
    expect(outcome.ok).toBe(true);

    const data = outcome.data as ReminderData;
    expect(data.title).toBe('Позвонить маме');
    expect(data.remind_at).toBe('2026-03-16T08:00:00.000Z');
    expect(data.due_at).toBe(data.remind_at);
    expect(data.recurrence).toBeNull();

    expect(outcome.content).toBe(
      `⏰ Напоминание установлено! Я пришлю уведомление в Telegram <tg-time unix="1773648000" format="dt">16.03.2026 в 09:00</tg-time> по задаче: «Позвонить маме». [#${data.task_id}]`,
    );
  });

  it('дата без оффсета трактуется как локальное время пользователя', async () => {
    const outcome = await run('set_reminder', {
      title: 'Выпить воду',
      remind_at: '2026-03-16 09:00',
    });
    expect(outcome.ok).toBe(true);
    expect((outcome.data as ReminderData).remind_at).toBe('2026-03-16T08:00:00.000Z');
    expect(outcome.content).toContain('16.03.2026 в 09:00');
  });

  it('без времени — fallback «через час» от ctx.now', async () => {
    const outcome = await run('set_reminder', { title: 'Размяться' });
    expect(outcome.ok).toBe(true);
    expect((outcome.data as ReminderData).remind_at).toBe('2026-03-15T11:00:00.000Z');
    expect(outcome.content).toContain('15.03.2026 в 12:00');
  });

  it('remind_in_minutes приоритетнее remind_at', async () => {
    const outcome = await run('set_reminder', {
      title: 'Проверить почту',
      remind_at: '2026-03-20T09:00:00+01:00',
      remind_in_minutes: 30,
    });
    expect(outcome.ok).toBe(true);
    expect((outcome.data as ReminderData).remind_at).toBe('2026-03-15T10:30:00.000Z');
    expect(outcome.content).toContain('15.03.2026 в 11:30');
  });

  it('кривая дата и кривые минуты — ok:false', async () => {
    const badDate = await run('set_reminder', { title: 'X', remind_at: 'завтра утром' });
    expect(badDate.ok).toBe(false);
    expect(badDate.content).toBe(
      'remind_at должен быть датой ISO-8601 (например «2026-03-16T09:00:00+01:00» или «2026-03-16 09:00»).',
    );

    const badMinutes = await run('set_reminder', { title: 'X', remind_in_minutes: 'скоро' });
    expect(badMinutes.ok).toBe(false);
    expect(badMinutes.content).toBe('remind_in_minutes должен быть целым числом.');
  });

  it('повтор попадает в текст и в данные', async () => {
    const outcome = await run('set_reminder', {
      title: 'Медитация',
      remind_in_minutes: 60,
      recurrence: { freq: 'weekly', interval: 2 },
    });
    expect(outcome.ok).toBe(true);
    expect((outcome.data as ReminderData).recurrence).toEqual({ freq: 'weekly', interval: 2 });
    expect(outcome.content).toContain('по задаче: «Медитация», повтор: каждые 2 нед.');
  });

  it('битый recurrence — ok:false с подсказкой', async () => {
    const outcome = await run('set_reminder', { title: 'X', recurrence: { freq: 'hourly' } });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe(
      'recurrence — объект вида {"freq": "weekly", "interval": 2, "weekdays": [0, 2]} (freq: daily|weekly|monthly|yearly).',
    );
  });

  it('неизвестная категория — задача без категории', async () => {
    const outcome = await run('set_reminder', { title: 'Полить цветы', category_name: 'Работа' });
    expect(outcome.ok).toBe(true);
    expect((outcome.data as ReminderData).task_id).toBeGreaterThan(0);
    const [stored] = await listTasks(USER_A, { status: 'todo' });
    expect(stored.categoryId).toBeNull();
  });

  it('известная категория проставляется', async () => {
    await run('set_reminder', { title: 'Полить цветы', category_name: 'Быт' });
    const expected = await categoryId('Быт');
    const [stored] = await listTasks(USER_A, { status: 'todo' });
    expect(stored.categoryId).toBe(expected);
  });

  it('напоминание одного пользователя не видно другому', async () => {
    await run('set_reminder', { title: 'Только моё' });
    expect(await listTasks(USER_B, { status: 'todo' })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// add_task
// ---------------------------------------------------------------------------

describe('add_task', () => {
  it('без title — ok:false', async () => {
    const outcome = await run('add_task', { notes: 'детали' });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe('Укажите название задачи (title).');
  });

  it('минимальная задача ложится без категории и без напоминания', async () => {
    const outcome = await run('add_task', { title: 'Купить молоко' });
    expect(outcome.ok).toBe(true);

    const data = outcome.data as AddTaskData;
    expect(data.title).toBe('Купить молоко');
    expect(data.category_id).toBeNull();
    expect(data.category_name).toBeNull();
    expect(data.due_at).toBeNull();
    expect(data.remind_at).toBeNull();
    expect(data.steps_created).toBe(0);

    expect(outcome.content).toBe(
      `Записал задачу: «Купить молоко» (категория: без категории) [#${data.task_id}]`,
    );
  });

  it('известная категория печатается и сохраняется', async () => {
    const outcome = await run('add_task', { title: 'Помыть посуду', category_name: 'Быт' });
    expect(outcome.ok).toBe(true);
    const data = outcome.data as AddTaskData;
    expect(data.category_id).toBe(await categoryId('Быт'));
    expect(outcome.content).toContain('(категория: Быт)');
  });

  it('неизвестная категория — без категории и с пометкой', async () => {
    const outcome = await run('add_task', { title: 'Собеседование', category_name: 'Работа' });
    expect(outcome.ok).toBe(true);
    expect((outcome.data as AddTaskData).category_id).toBeNull();
    expect(outcome.content).toContain('(категория: без категории, «Работа» не найдена)');
  });

  it('шаги создаются подзадачами с позициями', async () => {
    const outcome = await run('add_task', {
      title: 'Смонтировать ролик',
      steps: ['Найти видео', 'Скачать', '  '],
      category_name: 'Хобби',
    });
    expect(outcome.ok).toBe(true);

    const data = outcome.data as AddTaskData;
    expect(data.steps_created).toBe(2);
    expect(outcome.content).toContain(' с 2 шагами');

    // listTasks сортирует по created_at DESC, id DESC — шаги приходят в обратном порядке
    const steps = await listTasks(USER_A, { parentId: data.task_id });
    expect(steps.map((step) => step.title)).toEqual(['Скачать', 'Найти видео']);
    expect(steps.map((step) => step.position)).toEqual([1, 0]);
    expect(steps.every((step) => step.categoryId === data.category_id)).toBe(true);
  });

  it('steps не массив — ok:false', async () => {
    const outcome = await run('add_task', { title: 'X', steps: 'шаг' });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe('steps — массив строк с короткими шагами задачи.');
  });

  it('due_at без напоминания — только срок, без «напомню»', async () => {
    const outcome = await run('add_task', {
      title: 'Сдать отчёт',
      due_at: '2026-03-20T18:00:00+01:00',
    });
    expect(outcome.ok).toBe(true);
    const data = outcome.data as AddTaskData;
    expect(data.due_at).toBe('2026-03-20T17:00:00.000Z');
    expect(data.remind_at).toBeNull();
    expect(outcome.content).not.toContain('напомню');
  });

  it('remind_at без срока — срок равен напоминанию', async () => {
    const outcome = await run('add_task', {
      title: 'Позвонить врачу',
      remind_at: '2026-03-16 09:00',
    });
    expect(outcome.ok).toBe(true);
    const data = outcome.data as AddTaskData;
    expect(data.remind_at).toBe('2026-03-16T08:00:00.000Z');
    expect(data.due_at).toBe(data.remind_at);
    expect(outcome.content).toContain(', напомню 16.03.2026 в 09:00');
  });

  it('remind_in_minutes задаёт и напоминание, и срок', async () => {
    const outcome = await run('add_task', { title: 'Через полчаса', remind_in_minutes: 30 });
    expect(outcome.ok).toBe(true);
    const data = outcome.data as AddTaskData;
    expect(data.remind_at).toBe('2026-03-15T10:30:00.000Z');
    expect(data.due_at).toBe(data.remind_at);
    expect(outcome.content).toContain('напомню 15.03.2026 в 11:30');
  });

  it('полный набор: категория, повтор, напоминание, заметка и шаги', async () => {
    const outcome = await run('add_task', {
      title: 'Смонтировать ролик',
      category_name: 'Хобби',
      steps: ['Найти видео', 'Скачать'],
      notes: 'для YouTube',
      remind_at: '2026-03-16 09:00',
      recurrence: { freq: 'weekly', interval: 2 },
    });
    expect(outcome.ok).toBe(true);

    const data = outcome.data as AddTaskData;
    expect(data.notes).toBe('для YouTube');
    expect(data.recurrence).toEqual({ freq: 'weekly', interval: 2 });
    expect(outcome.content).toBe(
      `Записал задачу: «Смонтировать ролик» (категория: Хобби), повтор: каждые 2 нед., напомню 16.03.2026 в 09:00 с 2 шагами [#${data.task_id}]`,
    );
  });

  it('кривые due_at и recurrence — ok:false', async () => {
    const badDue = await run('add_task', { title: 'X', due_at: 'послезавтра' });
    expect(badDue.ok).toBe(false);
    expect(badDue.content).toBe(
      'due_at должен быть датой ISO-8601 (например «2026-03-16T09:00:00+01:00» или «2026-03-16 09:00»).',
    );

    const badRecurrence = await run('add_task', { title: 'X', recurrence: { freq: 'daily', interval: 0 } });
    expect(badRecurrence.ok).toBe(false);
    expect(badRecurrence.content).toBe('interval в recurrence должен быть целым числом ≥ 1.');
  });
});

// ---------------------------------------------------------------------------
// add_tasks_batch
// ---------------------------------------------------------------------------

describe('add_tasks_batch', () => {
  it('пустой или невалидный список — ok:false', async () => {
    const empty = await run('add_tasks_batch', { tasks: [] });
    expect(empty.ok).toBe(false);
    expect(empty.content).toBe('Список задач пуст.');

    const notArray = await run('add_tasks_batch', { tasks: 'список' });
    expect(notArray.ok).toBe(false);
    expect(notArray.content).toBe('Список задач пуст.');
  });

  it('все названия пустые — ok:false', async () => {
    const outcome = await run('add_tasks_batch', { tasks: [{ title: '  ' }, {}, { title: '' }] });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe('Не удалось добавить задачи (пустые названия).');
  });

  it('добавляет пачку, помечает пропуски и печатает строки', async () => {
    const outcome = await run('add_tasks_batch', {
      tasks: [
        {
          title: 'Купить молоко',
          category_name: 'Быт',
          notes: '2 литра',
          recurrence: { freq: 'daily' },
        },
        { title: 'Позвонить маме', remind_at: '2026-03-16 09:00' },
        { title: '   ', category: 'Хобби' },
        'не объект',
      ],
    });
    expect(outcome.ok).toBe(true);

    const data = outcome.data as BatchData;
    expect(data.count).toBe(2);
    expect(data.created).toHaveLength(2);
    expect(data.skipped).toEqual([2, 3]);

    expect(outcome.content).toBe(
      [
        'Успешно зафиксировал 2 задач в списке дел:',
        `• «Купить молоко» [Быт] [🔁 ежедневно] — 2 литра [#${data.created[0]}]`,
        `• «Позвонить маме» [без категории] [#${data.created[1]}]`,
      ].join('\n'),
    );

    const stored = await listTasks(USER_A, { status: 'todo' });
    expect(stored).toHaveLength(2);
    const call = stored.find((task) => task.title === 'Позвонить маме');
    expect(call?.remindAt).toBe('2026-03-16T08:00:00.000Z');
    expect(call?.dueAt).toBe('2026-03-16T08:00:00.000Z');
  });

  it('неизвестная категория помечается «→ без категории (не найдена)»', async () => {
    const outcome = await run('add_tasks_batch', {
      tasks: [{ title: 'Собеседование', category_name: 'Работа' }],
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.content).toContain('• «Собеседование» [Работа → без категории (не найдена)]');
  });

  it('поддерживает alias category вместо category_name', async () => {
    const outcome = await run('add_tasks_batch', {
      tasks: [{ title: 'Посмотреть фильм', category: 'Хобби' }],
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.content).toContain('• «Посмотреть фильм» [Хобби]');

    const [stored] = await listTasks(USER_A, { status: 'todo' });
    expect(stored.categoryId).toBe(await categoryId('Хобби'));
  });

  it('due_at внутри элемента задаёт только срок (remindAt = null)', async () => {
    await run('add_tasks_batch', {
      tasks: [{ title: 'Оплатить свет', due_at: '2026-03-20 10:00' }],
    });
    const [stored] = await listTasks(USER_A, { status: 'todo' });
    expect(stored.dueAt).toBe('2026-03-20T09:00:00.000Z');
    expect(stored.remindAt).toBeNull();
  });

  it('кривая дата внутри элемента — ok:false', async () => {
    const outcome = await run('add_tasks_batch', {
      tasks: [{ title: 'X', remind_at: 'вчера' }],
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe(
      'remind_at должен быть датой ISO-8601 (например «2026-03-16T09:00:00+01:00» или «2026-03-16 09:00»).',
    );
  });

  it('add_tasks_batch хранит due_at и remind_at раздельно и включает [#id] для каждой задачи', async () => {
    const outcome = await run('add_tasks_batch', {
      tasks: [
        {
          title: 'Оплата кредита',
          due_at: '2026-03-20 18:00',
          remind_at: '2026-03-20 09:00',
        },
        {
          title: 'Только срок',
          due_at: '2026-03-21 10:00',
        },
      ],
    });
    expect(outcome.ok).toBe(true);
    const data = outcome.data as BatchData;
    expect(data.created).toHaveLength(2);
    for (const id of data.created) {
      expect(outcome.content).toContain(`[#${id}]`);
    }

    const stored = await listTasks(USER_A, { status: 'todo' });
    const both = stored.find((t) => t.title === 'Оплата кредита');
    const dueOnly = stored.find((t) => t.title === 'Только срок');
    expect(both?.dueAt).toBe('2026-03-20T17:00:00.000Z');
    expect(both?.remindAt).toBe('2026-03-20T08:00:00.000Z');
    expect(dueOnly?.dueAt).toBe('2026-03-21T09:00:00.000Z');
    expect(dueOnly?.remindAt).toBeNull();
  });

  it('add_task и set_reminder включают [#id] в текстовый content', async () => {
    const taskRes = await run('add_task', { title: 'Купить фильтр' });
    expect(taskRes.ok).toBe(true);
    expect(taskRes.content).toContain(`[#${(taskRes.data as AddTaskData).task_id}]`);

    const remRes = await run('set_reminder', { title: 'Выпить воду' });
    expect(remRes.ok).toBe(true);
    expect(remRes.content).toContain(`[#${(remRes.data as ReminderData).task_id}]`);
  });
});

// ---------------------------------------------------------------------------
// complete_task
// ---------------------------------------------------------------------------

describe('complete_task', () => {
  it('без query — ok:false', async () => {
    const outcome = await run('complete_task', {});
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe('Укажите задачу (query).');
  });

  it('находит задачу по фрагменту без учёта регистра', async () => {
    const task = await createTask(USER_A, { title: 'Купить молоко' });

    const outcome = await run('complete_task', { query: 'МОЛОКО' });
    expect(outcome.ok).toBe(true);

    const data = outcome.data as CompleteData;
    expect(data.task_id).toBe(task.id);
    expect(data.title).toBe('Купить молоко');
    expect(data.next_task_id).toBeNull();
    expect(outcome.content).toBe('Отлично! Задача «Купить молоко» выполнена 🎉');

    const [stored] = await listTasks(USER_A, { status: 'done' });
    expect(stored.completedAt).not.toBeNull();
  });

  it('не найдено — ok:false с текстом запроса', async () => {
    const outcome = await run('complete_task', { query: 'уборка' });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe('Не нашёл открытую задачу, похожую на «уборка».');
  });

  it('закрытие родителя закрывает и его шаги', async () => {
    const parent = await createTask(USER_A, { title: 'Собрать документы' });
    await createTask(USER_A, { title: 'Скачать форму', parentId: parent.id, position: 0 });

    await run('complete_task', { query: 'документы' });

    expect(await listTasks(USER_A, { status: 'todo' })).toEqual([]);
    const done = await listTasks(USER_A, { status: 'done' });
    expect(done.map((task) => task.title).sort()).toEqual(['Скачать форму', 'Собрать документы']);
  });

  it('ищет и среди шагов (не только корней)', async () => {
    const parent = await createTask(USER_A, { title: 'Собрать документы' });
    const step = await createTask(USER_A, {
      title: 'Скачать форму',
      parentId: parent.id,
      position: 0,
    });

    const outcome = await run('complete_task', { query: 'скачать' });
    expect(outcome.ok).toBe(true);
    expect((outcome.data as CompleteData).task_id).toBe(step.id);
  });

  it('повторяющаяся задача порождает следующую итерацию', async () => {
    await createTask(USER_A, {
      title: 'Полить цветы',
      dueAt: '2026-03-16T08:00:00.000Z',
      remindAt: '2026-03-16T08:00:00.000Z',
      recurrence: { freq: 'daily' },
    });

    const outcome = await run('complete_task', { query: 'цветы' });
    expect(outcome.ok).toBe(true);

    const data = outcome.data as CompleteData;
    expect(data.next_task_id).not.toBeNull();
    expect(data.next_due_at).not.toBeNull();
    expect(outcome.content).toContain('Создано следующее повторение на');

    const open = await listTasks(USER_A, { status: 'todo' });
    expect(open).toHaveLength(1);
    expect(open[0].title).toBe('Полить цветы');
    expect(open[0].id).toBe(data.next_task_id);
    expect(open[0].recurrence).toEqual({ freq: 'daily' });
  });

  it('count = 1 — последняя итерация, спавна нет', async () => {
    await createTask(USER_A, {
      title: 'Разово',
      dueAt: '2026-03-16T08:00:00.000Z',
      recurrence: { freq: 'daily', count: 1 },
    });

    const outcome = await run('complete_task', { query: 'разово' });
    expect(outcome.ok).toBe(true);
    expect((outcome.data as CompleteData).next_task_id).toBeNull();
    expect(outcome.content).not.toContain('Создано следующее повторение');
    expect(await listTasks(USER_A, { status: 'todo' })).toEqual([]);
  });

  it('чужую задачу не закрывает', async () => {
    await createTask(USER_B, { title: 'Купить молоко' });

    const outcome = await run('complete_task', { query: 'молоко' }, contextFor(USER_A));
    expect(outcome.ok).toBe(false);
    expect(await listTasks(USER_B, { status: 'todo' })).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// list_tasks
// ---------------------------------------------------------------------------

describe('list_tasks', () => {
  it('пусто — дружелюбное сообщение', async () => {
    const outcome = await run('list_tasks', {});
    expect(outcome.ok).toBe(true);
    expect(outcome.content).toBe(
      'У вас пока нет открытых задач. Отличный момент для отдыха или новой идеи!',
    );
    expect((outcome.data as ListData)).toEqual({ tasks: [], count: 0 });
  });

  it('показывает только корни, с категорией, повтором, напоминанием и шагами', async () => {
    await ensureSystemCategories(USER_A);
    const id = await categoryId('Быт');
    const root = await createTask(USER_A, {
      title: 'Купить молоко',
      categoryId: id,
      remindAt: '2026-03-16T08:00:00.000Z',
      dueAt: '2026-03-16T08:00:00.000Z',
      recurrence: { freq: 'daily' },
    });
    await createTask(USER_A, { title: 'Взять тележку', parentId: root.id, position: 0 });
    await createTask(USER_A, { title: 'Оплатить', parentId: root.id, position: 1 });

    const outcome = await run('list_tasks', {});
    expect(outcome.ok).toBe(true);
    expect(outcome.content).toBe(
      `Ваши актуальные дела:\n• Купить молоко [Быт] 🔁 ежедневно ⏰ 16.03 09:00 (2 шагов) [#${root.id}]`,
    );

    const data = outcome.data as ListData;
    expect(data.count).toBe(1);
    expect(data.tasks[0]).toMatchObject({
      id: root.id,
      title: 'Купить молоко',
      category: 'Быт',
      remind_at: '2026-03-16T08:00:00.000Z',
      due_at: '2026-03-16T08:00:00.000Z',
      recurrence: { freq: 'daily' },
      subtasks_count: 2,
    });
  });

  it('сортирует по ближайшему напоминанию, без напоминания — в конце', async () => {
    await createTask(USER_A, { title: 'Без времени' });
    await createTask(USER_A, { title: 'Позже', remindAt: '2026-03-16T08:00:00.000Z' });
    await createTask(USER_A, { title: 'Раньше', remindAt: '2026-03-15T11:00:00.000Z' });

    const outcome = await run('list_tasks', {});
    const content = outcome.content;
    expect(content.indexOf('Раньше')).toBeLessThan(content.indexOf('Позже'));
    expect(content.indexOf('Позже')).toBeLessThan(content.indexOf('Без времени'));
  });

  it('фильтр по категории без учёта регистра (кириллица)', async () => {
    const id = await categoryId('Быт');
    await createTask(USER_A, { title: 'Помыть посуду', categoryId: id });
    await createTask(USER_A, { title: 'Смонтировать ролик' });

    const outcome = await run('list_tasks', { category_name: 'быт' });
    expect(outcome.ok).toBe(true);
    expect(outcome.content).toContain('Помыть посуду');
    expect(outcome.content).not.toContain('Смонтировать ролик');
    expect((outcome.data as ListData).count).toBe(1);
  });

  it('фильтр по несуществующей категории — пустой список', async () => {
    await createTask(USER_A, { title: 'Смонтировать ролик' });
    const outcome = await run('list_tasks', { category_name: 'Работа' });
    expect(outcome.content).toBe(
      'У вас пока нет открытых задач. Отличный момент для отдыха или новой идеи!',
    );
  });

  it('закрытые задачи и чужие задачи не показывает', async () => {
    const done = await createTask(USER_A, { title: 'Уже сделано' });
    await run('complete_task', { query: 'сделано' });
    await createTask(USER_B, { title: 'Чужая задача' });
    expect(done.id).toBeGreaterThan(0);

    const outcome = await run('list_tasks', {});
    expect(outcome.content).toBe(
      'У вас пока нет открытых задач. Отличный момент для отдыха или новой идеи!',
    );
  });
});

// ---------------------------------------------------------------------------
// update_task
// ---------------------------------------------------------------------------

describe('update_task', () => {
  it('без query — ok:false', async () => {
    const outcome = await run('update_task', { new_title: 'X' });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe('Укажите задачу (query).');
  });

  it('не найдено — ok:false', async () => {
    const outcome = await run('update_task', { query: 'уборка', new_title: 'X' });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe('Не нашёл открытую задачу, похожую на «уборка».');
  });

  it('без изменений — ok:false с названием задачи', async () => {
    await createTask(USER_A, { title: 'Купить молоко' });
    const outcome = await run('update_task', { query: 'молоко' });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe('Для задачи «Купить молоко» не указано никаких изменений.');
  });

  it('переименовывает задачу', async () => {
    await createTask(USER_A, { title: 'Купить молоко' });
    const outcome = await run('update_task', { query: 'молоко', new_title: 'Купить хлеб' });
    expect(outcome.ok).toBe(true);

    const data = outcome.data as UpdateData;
    expect(data.title).toBe('Купить хлеб');
    expect(data.changes).toEqual(['название: «Купить хлеб»']);
    expect(outcome.content).toBe(
      '✅ Задача «Купить хлеб» успешно обновлена (название: «Купить хлеб»).',
    );
  });

  it('переносит напоминание (и срок вместе с ним)', async () => {
    await createTask(USER_A, { title: 'Купить молоко' });
    const outcome = await run('update_task', {
      query: 'молоко',
      remind_at: '2026-03-16 09:00',
    });
    expect(outcome.ok).toBe(true);

    const data = outcome.data as UpdateData;
    expect(data.remind_at).toBe('2026-03-16T08:00:00.000Z');
    expect(data.due_at).toBe(data.remind_at);
    expect(data.changes).toEqual(['напоминание: 16.03.2026 в 09:00']);
  });

  it('remind_in_minutes считается от ctx.now', async () => {
    await createTask(USER_A, { title: 'Купить молоко' });
    const outcome = await run('update_task', { query: 'молоко', remind_in_minutes: 15 });
    expect(outcome.ok).toBe(true);
    expect((outcome.data as UpdateData).remind_at).toBe('2026-03-15T10:15:00.000Z');
    expect(outcome.content).toContain('напоминание: 15.03.2026 в 11:15');
  });

  it('due_at без напоминания описывается как срок', async () => {
    await createTask(USER_A, { title: 'Купить молоко' });
    const outcome = await run('update_task', {
      query: 'молоко',
      due_at: '2026-03-20T18:00:00+01:00',
    });
    expect(outcome.ok).toBe(true);
    const data = outcome.data as UpdateData;
    expect(data.due_at).toBe('2026-03-20T17:00:00.000Z');
    expect(data.remind_at).toBeNull();
    expect(data.changes).toEqual(['срок: 20.03.2026 в 18:00']);
  });

  it('меняет категорию на существующую', async () => {
    await createTask(USER_A, { title: 'Купить молоко' });
    const outcome = await run('update_task', { query: 'молоко', category_name: 'Быт' });
    expect(outcome.ok).toBe(true);
    const data = outcome.data as UpdateData;
    expect(data.category_id).toBe(await categoryId('Быт'));
    expect(data.changes).toEqual(['категория: Быт']);
  });

  it('несуществующая категория — ok:false со списком доступных', async () => {
    await createTask(USER_A, { title: 'Купить молоко' });
    const outcome = await run('update_task', { query: 'молоко', category_name: 'Работа' });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toContain('Категория «Работа» не найдена. Доступные категории:');
    expect(outcome.content).toContain('Стартап');
    expect(outcome.content).toContain('Быт');
  });

  it('заметка ставится и очищается пустой строкой', async () => {
    await createTask(USER_A, { title: 'Купить молоко' });

    const set = await run('update_task', { query: 'молоко', notes: '2 литра' });
    expect(set.ok).toBe(true);
    expect((set.data as UpdateData).notes).toBe('2 литра');
    expect(set.content).toContain('заметка: 2 литра');

    const cleared = await run('update_task', { query: 'молоко', notes: '' });
    expect(cleared.ok).toBe(true);
    expect((cleared.data as UpdateData).notes).toBeNull();
    expect(cleared.content).toContain('заметка: —');
  });

  it('строка частоты включает повтор', async () => {
    await createTask(USER_A, { title: 'Полить цветы' });
    const outcome = await run('update_task', { query: 'цветы', recurrence: 'daily' });
    expect(outcome.ok).toBe(true);
    expect((outcome.data as UpdateData).recurrence).toEqual({ freq: 'daily' });
    expect(outcome.content).toContain('повтор: ежедневно');
  });

  it('«none» отключает повтор', async () => {
    await createTask(USER_A, {
      title: 'Полить цветы',
      recurrence: { freq: 'daily' },
    });
    const outcome = await run('update_task', { query: 'цветы', recurrence: 'none' });
    expect(outcome.ok).toBe(true);
    expect((outcome.data as UpdateData).recurrence).toBeNull();
    expect(outcome.content).toContain('повтор отключён');
  });

  it('recurrence: null не считается изменением', async () => {
    await createTask(USER_A, {
      title: 'Полить цветы',
      recurrence: { freq: 'daily' },
    });
    const outcome = await run('update_task', { query: 'цветы', recurrence: null });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe('Для задачи «Полить цветы» не указано никаких изменений.');
  });

  it('шаг не находится: ищем только среди корней', async () => {
    const parent = await createTask(USER_A, { title: 'Собрать документы' });
    await createTask(USER_A, { title: 'Скачать форму', parentId: parent.id, position: 0 });

    const outcome = await run('update_task', { query: 'скачать', new_title: 'Скачать PDF' });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe('Не нашёл открытую задачу, похожую на «скачать».');
  });

  it('чужую задачу не правит', async () => {
    await createTask(USER_B, { title: 'Купить молоко' });
    const outcome = await run('update_task', { query: 'молоко', new_title: 'X' }, contextFor(USER_A));
    expect(outcome.ok).toBe(false);
    const [stored] = await listTasks(USER_B, { status: 'todo' });
    expect(stored.title).toBe('Купить молоко');
  });
});

// ---------------------------------------------------------------------------
// delete_task
// ---------------------------------------------------------------------------

describe('delete_task', () => {
  it('без query — ok:false', async () => {
    const outcome = await run('delete_task', {});
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe('Укажите задачу (query).');
  });

  it('не найдено — ok:false', async () => {
    const outcome = await run('delete_task', { query: 'уборка' });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe('Не нашёл открытую задачу, похожую на «уборка».');
  });

  it('удаляет задачу в корзину и убирает из открытых', async () => {
    const task = await createTask(USER_A, { title: 'Купить молоко' });

    const outcome = await run('delete_task', { query: 'молоко' });
    expect(outcome.ok).toBe(true);

    const data = outcome.data as DeleteData;
    expect(data).toEqual({ task_id: task.id, title: 'Купить молоко', deleted: true });
    expect(outcome.content).toBe(
      '🗑️ Задача «Купить молоко» удалена и перемещена в корзину (будет храниться 30 дней).',
    );

    expect(await listTasks(USER_A, { status: 'todo' })).toEqual([]);
    const trash = await listTrash(USER_A);
    expect(trash.totalCount).toBe(1);
    expect(trash.tasks[0]).toMatchObject({ id: task.id, title: 'Купить молоко', kind: 'task' });
  });

  it('шаги уходят в корзину вместе с родителем', async () => {
    const parent = await createTask(USER_A, { title: 'Собрать документы' });
    await createTask(USER_A, { title: 'Скачать форму', parentId: parent.id, position: 0 });
    await createTask(USER_A, { title: 'Распечатать', parentId: parent.id, position: 1 });

    const outcome = await run('delete_task', { query: 'документы' });
    expect(outcome.ok).toBe(true);

    expect(await listTasks(USER_A, { status: 'todo' })).toEqual([]);
    const trash = await listTrash(USER_A);
    expect(trash.tasks).toHaveLength(1);
    expect(trash.tasks[0].stepsCount).toBe(2);
  });

  it('шаг отдельно не удаляется (только корни)', async () => {
    const parent = await createTask(USER_A, { title: 'Собрать документы' });
    await createTask(USER_A, { title: 'Скачать форму', parentId: parent.id, position: 0 });

    const outcome = await run('delete_task', { query: 'скачать' });
    expect(outcome.ok).toBe(false);
    expect(await listTasks(USER_A, { status: 'todo' })).toHaveLength(2);
  });

  it('чужую задачу не удаляет', async () => {
    await createTask(USER_B, { title: 'Купить молоко' });
    const outcome = await run('delete_task', { query: 'молоко' }, contextFor(USER_A));
    expect(outcome.ok).toBe(false);
    expect(await listTasks(USER_B, { status: 'todo' })).toHaveLength(1);
    expect((await listTrash(USER_B)).totalCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// auto_detect_tasks
// ---------------------------------------------------------------------------

describe('auto_detect_tasks', () => {
  it('без текста действия — ok:false', async () => {
    const outcome = await run('auto_detect_tasks', {});
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe('Укажите текст выполненного действия (action_text).');
  });

  it('слишком короткий текст — ok:false', async () => {
    const outcome = await run('auto_detect_tasks', { action_text: 'ок' });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe('Не нашёл открытых задач, совпадающих с действием «ок».');
  });

  it('находит задачу по стему ключевого слова и закрывает её', async () => {
    await createTask(USER_A, { title: 'Оплатить интернет' });

    const outcome = await run('auto_detect_tasks', {
      action_text: 'оплатил интернет 50 евро',
    });
    expect(outcome.ok).toBe(true);

    const data = outcome.data as DetectData;
    expect(data.title).toBe('Оплатить интернет');
    expect(data.next_task_id).toBeNull();
    expect(data.details).toBeNull();
    expect(outcome.content).toBe(
      '🎯 Авто-детект: задача «Оплатить интернет» найдена и успешно отмечена выполненной! 🎉',
    );
    expect(await listTasks(USER_A, { status: 'todo' })).toEqual([]);
  });

  it('поддерживает alias text', async () => {
    await createTask(USER_A, { title: 'Позвонить маме' });
    const outcome = await run('auto_detect_tasks', { text: 'позвонил маме' });
    expect(outcome.ok).toBe(true);
    expect((outcome.data as DetectData).title).toBe('Позвонить маме');
  });

  it('ищет совпадения и в заметках задачи', async () => {
    await createTask(USER_A, { title: 'Домашние дела', notes: 'пропылесосить квартиру' });
    const outcome = await run('auto_detect_tasks', { action_text: 'пропылесосил квартиру' });
    expect(outcome.ok).toBe(true);
    expect((outcome.data as DetectData).title).toBe('Домашние дела');
  });

  it('нет совпадений — ok:false с текстом действия', async () => {
    await createTask(USER_A, { title: 'Купить молоко' });
    const outcome = await run('auto_detect_tasks', { action_text: 'починил велосипед' });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBe(
      'Не нашёл открытых задач, совпадающих с действием «починил велосипед».',
    );
  });

  it('только стоп-слова: fallback по первым словам всё равно ищет', async () => {
    await createTask(USER_A, { title: 'Оплатить интернет' });
    const outcome = await run('auto_detect_tasks', { action_text: 'оплата' });
    expect(outcome.ok).toBe(true);
    expect((outcome.data as DetectData).title).toBe('Оплатить интернет');
  });

  it('повторяющаяся задача: детали следующего повторения в тексте', async () => {
    await createTask(USER_A, {
      title: 'Полить цветы',
      dueAt: '2026-03-16T08:00:00.000Z',
      recurrence: { freq: 'daily' },
    });

    const outcome = await run('auto_detect_tasks', { action_text: 'полил цветы' });
    expect(outcome.ok).toBe(true);

    const data = outcome.data as DetectData;
    expect(data.next_task_id).not.toBeNull();
    expect(data.details).toContain('создано следующее повторение на');
    expect(outcome.content).toContain('(создано следующее повторение на');
  });

  it('чужую задачу не закрывает', async () => {
    await createTask(USER_B, { title: 'Оплатить интернет' });
    const outcome = await run('auto_detect_tasks', { action_text: 'оплатил интернет' }, contextFor(USER_A));
    expect(outcome.ok).toBe(false);
    expect(await listTasks(USER_B, { status: 'todo' })).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Подкатегории задач
// ---------------------------------------------------------------------------

describe('подкатегории задач (subcategory_name, алиасы, авто-вывод и фильтр)', () => {
  it('add_task по подкатегории «Ютуб» без category_name выводит «Хобби · YouTube» и прокидывает в шаги', async () => {
    const outcome = await run('add_task', {
      title: 'Смонтировать выпуск',
      subcategory_name: 'Ютуб',
      steps: ['Собрать B-roll'],
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.content).toContain('категория: Хобби · YouTube');
    const data = outcome.data as AddTaskData & {
      subcategory_id: number | null;
      subcategory_name: string | null;
    };
    expect(data.category_id).toBe(await categoryId('Хобби'));
    expect(data.category_name).toBe('Хобби');
    expect(data.subcategory_id).not.toBeNull();
    expect(data.subcategory_name).toBe('YouTube');

    const rows = await listTasks(USER_A, { status: 'todo' });
    const step = rows.find((r) => r.parentId === data.task_id);
    expect(step?.subcategoryId).toBe(data.subcategory_id);
  });

  it('add_task разрешает алиас «Гигиена и чистота дома» в «Гигиена и уборка» под «Быт»', async () => {
    const outcome = await run('add_task', {
      title: 'Помыть кухню',
      category_name: 'Быт',
      subcategory_name: 'Гигиена и чистота дома',
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.content).toContain('категория: Быт · Гигиена и уборка');
  });

  it('add_task при неизвестной категории не угадывает категорию по подкатегории (ADR-002)', async () => {
    const outcome = await run('add_task', {
      title: 'Странная задача',
      category_name: 'Космос',
      subcategory_name: 'Ютуб',
    });
    expect(outcome.ok).toBe(true);
    const data = outcome.data as AddTaskData & { subcategory_id: number | null };
    expect(data.category_id).toBeNull();
    expect(data.subcategory_id).toBeNull();
  });

  it('add_task и add_tasks_batch поддерживают категорию «Финансы» и алиасы Finance/Деньги', async () => {
    const direct = await run('add_task', {
      title: 'Проверить счета',
      category_name: 'Финансы',
    });
    expect(direct.ok).toBe(true);
    const directData = direct.data as AddTaskData;
    expect(directData.category_id).toBe(await categoryId('Финансы'));
    expect(directData.category_name).toBe('Финансы');

    const batch = await run('add_tasks_batch', {
      tasks: [
        { title: 'Сверка бюджета', category_name: 'Finance' },
        { title: 'Оплатить подписку', category_name: 'Деньги' },
      ],
    });
    expect(batch.ok).toBe(true);
    expect(batch.content).toContain('[Финансы]');
    const financeId = await categoryId('Финансы');
    const created = await listTasks(USER_A, { status: 'todo' });
    expect(created.filter((t) => t.categoryId === financeId)).toHaveLength(3);
  });

  it('set_reminder и add_tasks_batch поддерживают subcategory_name и алиасы', async () => {
    const rem = await run('set_reminder', {
      title: 'Воскресная служба',
      subcategory_name: 'Церковь',
      remind_in_minutes: 30,
    });
    expect(rem.ok).toBe(true);
    expect((rem.data as { subcategory_name: string | null }).subcategory_name).toBe('Церковь');

    const batch = await run('add_tasks_batch', {
      tasks: [
        { title: 'Купить овощи', category_name: 'Быт', subcategory_name: 'Еда' },
        { title: 'Нарезать превью', subcategory_name: 'Ютуб' },
      ],
    });
    expect(batch.ok).toBe(true);
    expect(batch.content).toContain('[Быт · Питание]');
    expect(batch.content).toContain('[Хобби · YouTube]');
  });

  it('list_tasks фильтрует по subcategory_name и отображает [Категория · Подкатегория]', async () => {
    await run('add_task', { title: 'Ролик про AI', subcategory_name: 'Ютуб' });
    await run('add_task', { title: 'Купить хлеб', category_name: 'Быт', subcategory_name: 'Питание' });

    const all = await run('list_tasks', {});
    expect(all.ok).toBe(true);
    expect(all.content).toContain('[Хобби · YouTube]');
    expect(all.content).toContain('[Быт · Питание]');

    const filtered = await run('list_tasks', { subcategory_name: 'ютюб' });
    expect(filtered.ok).toBe(true);
    expect(filtered.content).toContain('Ролик про AI');
    expect(filtered.content).not.toContain('Купить хлеб');
    const tasks = (filtered.data as { tasks: Array<{ title: string; subcategory: string | null }> }).tasks;
    expect(tasks).toHaveLength(1);
    expect(tasks[0].subcategory).toBe('YouTube');
  });

  it('update_task ставит подкатегорию с авто-синхронизацией родителя и очищает её по пустой строке', async () => {
    await run('add_task', { title: 'Запись подкаста', subcategory_name: 'Ютуб' });

    const moved = await run('update_task', {
      query: 'подкаста',
      subcategory_name: 'Здоровье',
    });
    expect(moved.ok).toBe(true);
    const movedData = moved.data as { category_id: number | null; subcategory_id: number | null; changes: string[] };
    expect(movedData.category_id).toBe(await categoryId('Быт'));
    expect(movedData.subcategory_id).not.toBeNull();
    expect(movedData.changes).toEqual(['подкатегория: Здоровье']);

    const cleared = await run('update_task', {
      query: 'подкаста',
      subcategory_name: '',
    });
    expect(cleared.ok).toBe(true);
    const clearedData = cleared.data as { subcategory_id: number | null; changes: string[] };
    expect(clearedData.subcategory_id).toBeNull();
    expect(clearedData.changes).toEqual(['подкатегория: —']);
  });
});

describe('идентификаторы [#id] и защита от неоднозначности дублей', () => {
  it('list_tasks включает [#<id>] и дату due_at, если срок задан', async () => {
    const task = await createTask(USER_A, {
      title: 'Подать заявку на новый загран',
      dueAt: '2026-04-20T12:00:00.000Z',
    });

    const outcome = await run('list_tasks', {});
    expect(outcome.ok).toBe(true);
    expect(outcome.content).toContain(`[#${task.id}]`);
    expect(outcome.content).toMatch(/20\.04|2026-04-20/);
  });

  it('update_task и delete_task без task_id падают fail-closed на дублях и перечисляют кандидатов [#<id>]', async () => {
    const t1 = await createTask(USER_A, {
      title: 'Подать заявку на новый загран',
      dueAt: '2026-04-10T10:00:00.000Z',
    });
    const t2 = await createTask(USER_A, {
      title: 'Подать заявку на новый загран',
      dueAt: '2026-04-20T10:00:00.000Z',
    });

    const upd = await run('update_task', { query: 'загран', notes: 'уточнение' });
    expect(upd.ok).toBe(false);
    expect(upd.content).toContain(`[#${t1.id}]`);
    expect(upd.content).toContain(`[#${t2.id}]`);

    const del = await run('delete_task', { query: 'загран' });
    expect(del.ok).toBe(false);
    expect(del.content).toContain(`[#${t1.id}]`);
    expect(del.content).toContain(`[#${t2.id}]`);

    const after = await listTasks(USER_A, { status: 'todo' });
    expect(after).toHaveLength(2);
    expect(after.every((t) => t.notes === null)).toBe(true);
  });

  it('update_task и delete_task с task_id меняют и удаляют только указанный ID', async () => {
    const t1 = await createTask(USER_A, {
      title: 'Подать заявку на новый загран',
      dueAt: '2026-04-10T10:00:00.000Z',
    });
    const t2 = await createTask(USER_A, {
      title: 'Подать заявку на новый загран',
      dueAt: '2026-04-20T10:00:00.000Z',
    });

    const upd = await run('update_task', { task_id: t1.id, notes: 'приоритет' });
    expect(upd.ok).toBe(true);

    const del = await run('delete_task', { task_id: t2.id });
    expect(del.ok).toBe(true);

    const remaining = await listTasks(USER_A, { status: 'todo' });
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.id).toBe(t1.id);
    expect(remaining[0]?.notes).toBe('приоритет');
  });

  it('update_task и delete_task отвергают дробные/нецелые task_id (1.5, "1.5", "1,5") без изменения #1', async () => {
    const t1 = await createTask(USER_A, { title: 'Задача номер один' });
    expect(t1.id).toBe(1);

    const updFloat = await run('update_task', { task_id: 1.5, notes: 'взлом' });
    expect(updFloat.ok).toBe(false);

    const updComma = await run('update_task', { task_id: '1,5', notes: 'взлом' });
    expect(updComma.ok).toBe(false);

    const delStrFloat = await run('delete_task', { task_id: '1.5' });
    expect(delStrFloat.ok).toBe(false);

    const delZero = await run('delete_task', { task_id: 0 });
    expect(delZero.ok).toBe(false);

    const tasks = await listTasks(USER_A, { status: 'todo' });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.id).toBe(1);
    expect(tasks[0]?.notes).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Этап 4: шаги в list_tasks и update_task (append / replace / confirm)
// ---------------------------------------------------------------------------

describe('контекстные шаги в list_tasks и update_task', () => {
  it('list_tasks с include_steps=true отдаёт заметку и шаги (todo + done) по position и не меняет subtasks_count', async () => {
    const root = await createTask(USER_A, {
      title: 'Подготовить декларацию',
      notes: 'Бухгалтер ждёт до пятницы',
    });
    const s2 = await createTask(USER_A, { title: 'Отправить PDF', parentId: root.id, position: 2 });
    const s0 = await createTask(USER_A, { title: 'Найти чеки', parentId: root.id, position: 0, status: 'done' });
    const s1 = await createTask(USER_A, { title: 'Сверить с банком', parentId: root.id, position: 1 });

    const outcome = await run('list_tasks', { include_steps: true });
    expect(outcome.ok).toBe(true);
    expect(outcome.content).toContain(`• Подготовить декларацию (2 шагов) [#${root.id}]`);
    expect(outcome.content).toContain('  📝 Бухгалтер ждёт до пятницы');
    expect(outcome.content).toContain(`  1. ☑ Найти чеки [#${s0.id}]`);
    expect(outcome.content).toContain(`  2. ☐ Сверить с банком [#${s1.id}]`);
    expect(outcome.content).toContain(`  3. ☐ Отправить PDF [#${s2.id}]`);

    const data = outcome.data as ListData;
    expect(data.tasks[0]?.subtasks_count).toBe(2);
    expect(data.tasks[0]?.notes).toBe('Бухгалтер ждёт до пятницы');
    expect(data.tasks[0]?.steps).toEqual([
      { id: s0.id, title: 'Найти чеки', status: 'done', position: 0 },
      { id: s1.id, title: 'Сверить с банком', status: 'todo', position: 1 },
      { id: s2.id, title: 'Отправить PDF', status: 'todo', position: 2 },
    ]);
  });

  it('list_tasks с task_id возвращает только целевую задачу с шагами и защищён от чужих/невалидных ID', async () => {
    const t1 = await createTask(USER_A, { title: 'Задача 1', notes: 'деталь' });
    await createTask(USER_A, { title: 'Шаг 1', parentId: t1.id, position: 0 });
    await createTask(USER_A, { title: 'Задача 2' });
    const alien = await createTask(USER_B, { title: 'Чужая' });

    const single = await run('list_tasks', { task_id: t1.id });
    expect(single.ok).toBe(true);
    expect(single.content).toContain('Задача 1');
    expect(single.content).toContain('Шаг 1');
    expect(single.content).not.toContain('Задача 2');
    expect((single.data as ListData).tasks).toHaveLength(1);

    const missing = await run('list_tasks', { task_id: alien.id });
    expect(missing.ok).toBe(false);
    expect(missing.content).toBe(`Не нашёл открытую задачу с ID #${alien.id}.`);

    const invalid = await run('list_tasks', { task_id: 1.5 });
    expect(invalid.ok).toBe(false);
  });

  it('update_task с steps (по умолчанию append) добавляет шаги к существующей задаче с наследованием категории и position', async () => {
    const addRes = await run('add_task', {
      title: 'Собрать ролик',
      subcategory_name: 'Ютуб',
      steps: ['Открыть проект'],
    });
    const taskId = (addRes.data as AddTaskData).task_id;
    const catId = (addRes.data as AddTaskData).category_id;

    const outcome = await run('update_task', {
      task_id: taskId,
      steps: ['Записать голос', 'Свести звук'],
    });
    expect(outcome.ok).toBe(true);
    const data = outcome.data as UpdateData;
    expect(data.steps_added).toBe(2);
    expect(data.steps_removed).toBe(0);
    expect(data.steps_mode).toBe('append');

    const children = (await listTasks(USER_A, { parentId: taskId })).sort((a, b) => a.position - b.position);
    expect(children.map((c) => [c.title, c.position])).toEqual([
      ['Открыть проект', 0],
      ['Записать голос', 1],
      ['Свести звук', 2],
    ]);
    expect(children.every((c) => c.categoryId === catId && c.subcategoryId !== null)).toBe(true);
  });

  it('update_task с steps_mode="replace" при 1 открытом шаге переносит старый в корзину и сохраняет done-шаги', async () => {
    const root = await createTask(USER_A, { title: 'Оформить ВНЖ' });
    const doneStep = await createTask(USER_A, {
      title: 'Записаться на подачу',
      parentId: root.id,
      position: 0,
      status: 'done',
    });
    const oldOpen = await createTask(USER_A, {
      title: 'Старый черновик',
      parentId: root.id,
      position: 1,
    });

    const outcome = await run('update_task', {
      task_id: root.id,
      steps: ['Открыть анкету на 2 мин', 'Проверить страховку'],
      steps_mode: 'replace',
    });
    expect(outcome.ok).toBe(true);
    const data = outcome.data as UpdateData;
    expect(data.steps_added).toBe(2);
    expect(data.steps_removed).toBe(1);

    const children = (await listTasks(USER_A, { parentId: root.id })).sort((a, b) => a.position - b.position);
    expect(children.map((c) => [c.id, c.title, c.status, c.position])).toEqual([
      [doneStep.id, 'Записаться на подачу', 'done', 0],
      [data.step_ids![0], 'Открыть анкету на 2 мин', 'todo', 1],
      [data.step_ids![1], 'Проверить страховку', 'todo', 2],
    ]);

    const allWithDeleted = await listTasks(USER_A, { parentId: root.id, includeDeleted: true });
    const trashedOld = allWithDeleted.find((t) => t.id === oldOpen.id);
    expect(trashedOld?.deletedAt).not.toBeNull();
  });

  it('update_task с steps_mode="replace" при >= 2 открытых шагах требует confirm: true и не меняет БД без него', async () => {
    const root = await createTask(USER_A, { title: 'Переезд' });
    await createTask(USER_A, { title: 'Готовый шаг', parentId: root.id, position: 0, status: 'done' });
    await createTask(USER_A, { title: 'Открытый 1', parentId: root.id, position: 1 });
    await createTask(USER_A, { title: 'Открытый 2', parentId: root.id, position: 2 });

    const blocked = await run('update_task', {
      task_id: root.id,
      new_title: 'Не должно сохраниться без confirm',
      steps: ['Новый 1'],
      steps_mode: 'replace',
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.data).toEqual({ confirm_required: true, open_steps_count: 2 });
    expect(blocked.content).toContain('confirm: true');

    const rootsBeforeConfirm = await listTasks(USER_A, { parentId: null });
    expect(rootsBeforeConfirm[0]?.title).toBe('Переезд');
    const childrenBeforeConfirm = await listTasks(USER_A, { parentId: root.id, includeDeleted: true });
    expect(childrenBeforeConfirm).toHaveLength(3);
    expect(childrenBeforeConfirm.every((c) => c.deletedAt === null)).toBe(true);

    const confirmed = await run('update_task', {
      task_id: root.id,
      steps: ['Новый 1'],
      steps_mode: 'replace',
      confirm: true,
    });
    expect(confirmed.ok).toBe(true);
    const data = confirmed.data as UpdateData;
    expect(data.steps_removed).toBe(2);
    expect(data.steps_added).toBe(1);

    const childrenAfter = await listTasks(USER_A, { parentId: root.id });
    expect(childrenAfter.map((c) => [c.title, c.status])).toEqual([
      ['Новый 1', 'todo'],
      ['Готовый шаг', 'done'],
    ]);
    const allWithDeletedAfter = await listTasks(USER_A, { parentId: root.id, includeDeleted: true });
    expect(allWithDeletedAfter.filter((c) => c.deletedAt !== null)).toHaveLength(2);
  });

  it('update_task отклоняет невалидные steps / steps_mode и изолирован по userId', async () => {
    const root = await createTask(USER_A, { title: 'Тест' });
    const alien = await createTask(USER_B, { title: 'Чужой корень' });

    expect((await run('update_task', { task_id: root.id, steps: 'не массив' })).ok).toBe(false);
    expect((await run('update_task', { task_id: root.id, steps: ['A'], steps_mode: 'wipe' })).ok).toBe(false);
    expect((await run('update_task', { task_id: root.id, steps_mode: 'replace' })).ok).toBe(false);
    expect((await run('update_task', { task_id: alien.id, steps: ['Взлом'] }, contextFor(USER_A))).ok).toBe(false);
    expect(await listTasks(USER_B, { parentId: alien.id })).toEqual([]);
  });

  it('add_task автоопределяет день рождения как event, уважает явный item_type, а update_task/list_tasks работают с item_type', async () => {
    const bday = await run('add_task', {
      title: 'День Рождения Мамы',
      due_at: '2027-01-15T08:00:00Z',
      recurrence: { freq: 'yearly' },
    });
    expect(bday.ok).toBe(true);
    expect((bday.data as AddTaskData).item_type).toBe('event');

    const explicitTask = await run('add_task', {
      title: 'День Рождения друга',
      item_type: 'task',
      due_at: '2027-02-01T08:00:00Z',
    });
    expect(explicitTask.ok).toBe(true);
    expect((explicitTask.data as AddTaskData).item_type).toBe('task');

    const switched = await run('update_task', {
      task_id: (explicitTask.data as AddTaskData).task_id,
      item_type: 'event',
    });
    expect(switched.ok).toBe(true);
    expect((switched.data as UpdateData).item_type).toBe('event');

    const listedEvents = await run('list_tasks', { item_type: 'event' });
    expect(listedEvents.ok).toBe(true);
    const listData = listedEvents.data as ListData;
    expect(listData.count).toBe(2);
    expect(listData.tasks.every((t) => t.item_type === 'event')).toBe(true);
    expect(listedEvents.content).toContain('[событие]');
  });
});
