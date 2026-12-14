/**
 * Дедлайн на нативном цикле `toolCalls`: частичный батч и пропуск остатка.
 *
 * Зачем: риск №2 ревью 23.11.2026 — «полнота покрытия нативной ветки
 * `tools-skipped`». Живой ход и легаси-ветка были проверены, а вот путь
 * «первый инструмент батча выполнился, бюджет кончился, остальные не зовём»
 * тестами не считался. Здесь проверяется именно он, и проверяется тред:
 *
 *  1. вызов после дедлайна не выполняется (тулза не запускается вовсе);
 *  2. на невыполненный вызов в треде остаётся честное наблюдение `ok: false`;
 *  3. `repairToolPairing` не синтезирует «Действие успешно зафиксировано» —
 *     тред не врёт модели о том, чего не было;
 *  4. причина дедлайна в крошке — `tools-skipped`, а не `budget`.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import { resetDb, sqliteDDL } from '../mocks/sdk';
import { createTableStatements } from '../../src/db/ddl';
import { TABLES } from '../../src/db/tables';
import { readTurnTrace } from '../../src/lib/dal/misc';
import { TOOL_RESULT_KEY } from '../../src/lib/agent/sanitize';
import type { Tool } from '../../src/lib/agent/registry';
import {
  MODEL_CALL_FLOOR_MS,
  REPLY_RESERVE_MS,
  TURN_BUDGET_MS,
  runAgent,
  type AgentChatFn,
  type AgentChatRequest,
} from '../../src/lib/agent/engine';
import { agentTools } from '../../src/lib/agent/tools/index';
import { resolveAgentStartAppParam } from '../../src/handlers/keyboards';

const USER = 707070;
const NOW = new Date('2026-11-23T04:50:00Z');

const PROFILE = { userName: 'Иван', timezone: 'Europe/Belgrade', baseCurrency: 'EUR' };

beforeEach(() => {
  resetDb();
  sqliteDDL(createTableStatements(TABLES));
});

describe('дедлайн на нативном цикле', () => {
  it('инструмент после дедлайна не выполняется, но наблюдение честное', async () => {
    const started = NOW.getTime();
    let elapsed = 0;
    let firstRuns = 0;
    let secondRuns = 0;

    const firstTool: Tool = {
      name: 'write_one',
      effect: { kind: 'create' },
      description: 'Первая запись',
      schema: { type: 'object', properties: {} },
      run: () => {
        firstRuns += 1;
        // Инструмент съел бюджет: до второго вызова батча уже не успеть.
        elapsed = 23_000;
        return 'записано';
      },
    };
    const secondTool: Tool = {
      name: 'write_two',
      effect: { kind: 'create' },
      description: 'Вторая запись',
      schema: { type: 'object', properties: {} },
      run: () => {
        secondRuns += 1;
        return 'записано';
      },
    };

    const chatFn: AgentChatFn = async () => ({
      content: '',
      toolCalls: [
        { id: 'call_1', name: 'write_one', args: {} },
        { id: 'call_2', name: 'write_two', args: {} },
      ],
      model: 'gemini-4-hydrogen',
    });

    const result = await runAgent({
      userId: USER,
      text: 'сделай два дела',
      tools: [firstTool, secondTool],
      profile: PROFILE,
      chatFn,
      now: NOW,
      clock: () => started + elapsed,
      store: null,
    });

    expect(firstRuns).toBe(1);
    expect(secondRuns).toBe(0);
    expect(result.stopReason).toBe('step_limit');
    expect(result.reply).toContain('Не успел всё за один ход');

    const skipped = result.thread.filter(
      (message) =>
        message.role === 'user' && message.content === 'Не выполнено: ход превысил лимит времени.',
    );
    expect(skipped).toHaveLength(1);
    const meta = skipped[0]?.meta?.[TOOL_RESULT_KEY] as
      | { name?: string; ok?: boolean }
      | undefined;
    expect(meta).toMatchObject({ name: 'write_two', ok: false });

    // Парность вызова и наблюдения сохранена, поэтому синтез успеха не срабатывает.
    const fake = result.thread.filter((message) => message.content.includes('успешно зафиксировано'));
    expect(fake).toHaveLength(0);

    const { trace } = await readTurnTrace(USER);
    expect(trace?.deadlineCause).toBe('tools-skipped');
  });

  it('deadlineReply при recovery: "trash" не содержит view_trash и сырых имён тулз', async () => {
    const started = NOW.getTime();
    let elapsed = 0;

    const trashTool: Tool = {
      name: 'remove_note_stub',
      effect: { kind: 'destroy', recovery: 'trash' },
      description: 'Удалить в корзину',
      schema: { type: 'object', properties: {} },
      run: () => {
        elapsed = 23_000;
        return 'Заметка перемещена в корзину';
      },
    };
    const nextTool: Tool = {
      name: 'follow_up_stub',
      effect: { kind: 'create' },
      description: 'Второе действие',
      schema: { type: 'object', properties: {} },
      run: () => 'ok',
    };

    const chatFn: AgentChatFn = async () => ({
      content: '',
      toolCalls: [
        { id: 'call_1', name: 'remove_note_stub', args: {} },
        { id: 'call_2', name: 'follow_up_stub', args: {} },
      ],
      model: 'gemini-4-hydrogen',
    });

    const toolNamesPattern = new RegExp(`\\b(${agentTools.map((t) => t.name).join('|')})\\b`);

    for (const locale of ['ru', 'en', 'sr', 'ja'] as const) {
      elapsed = 0;
      const result = await runAgent({
        userId: USER,
        text: 'удали и сделай ещё',
        tools: [trashTool, nextTool],
        profile: { ...PROFILE, locale },
        chatFn,
        now: NOW,
        clock: () => started + elapsed,
        store: null,
      });

      expect(result.reply).not.toContain('view_trash');
      expect(result.reply).not.toMatch(toolNamesPattern);
    }
  });

  it('deadlineReply при одном write-вызове add_tasks_batch отдаёт все 4 задачи, честный хвост и deep-link tasks', async () => {
    const started = NOW.getTime();
    let elapsed = 0;

    const batchTool: Tool = {
      name: 'add_tasks_batch',
      effect: { kind: 'create', bulk: true },
      description: 'Пакетное добавление задач',
      schema: { type: 'object', properties: {} },
      run: () => {
        // Остаётся 6_000 мс (< MODEL_CALL_FLOOR_MS + REPLY_RESERVE_MS = 9_000 мс):
        // синтез не стартует, срабатывает deadlineReply.
        elapsed = TURN_BUDGET_MS - 6_000;
        return {
          ok: true,
          content: [
            'Успешно зафиксировал 4 задач в списке дел:',
            '• «Списание: Mobile — 15,00 USD (Card USD)» [без категории] — Оплата с Card USD',
            '• «Списание: Cloud Pro — 6,00 USD (Card USD)» [без категории]',
            '• «Платёж: Bank A Credit #1 — 5 000,00 RUB (Card RUB)» [без категории]',
            '• «Списание: Music Plus — 4,00 USD (Card USD)» [без категории]',
          ].join('\n'),
          data: { created: [101, 102, 103, 104], count: 4, skipped: [] },
        };
      },
    };

    let calls = 0;
    const chatFn: AgentChatFn = async () => {
      calls += 1;
      return {
        content: '',
        toolCalls: [{ id: 'call_batch', name: 'add_tasks_batch', args: {} }],
      };
    };

    const result = await runAgent({
      userId: USER,
      text: 'создай напоминания по обязательствам',
      tools: [batchTool],
      profile: PROFILE,
      chatFn,
      now: NOW,
      clock: () => started + elapsed,
      store: null,
    });

    expect(calls).toBe(1);
    expect(result.stopReason).toBe('step_limit');
    expect(result.reply).toContain('Mobile');
    expect(result.reply).toContain('Cloud Pro');
    expect(result.reply).toContain('Bank A Credit #1');
    expect(result.reply).toContain('Music Plus');
    expect(result.reply).not.toContain('Остальное — следующим сообщением');
    expect(result.reply).toContain('Перечисленное выше уже сохранено');
    expect(resolveAgentStartAppParam(result.steps)).toBe('tasks');
  });

  it('deadlineReply при одном длинном многострочном write-вызове (>1000 символов) режет по целым строкам', async () => {
    const started = NOW.getTime();
    let elapsed = 0;

    const lines = Array.from({ length: 20 }, (_, idx) => `• Задача #${idx + 1}: ${'а'.repeat(70)}`);
    const longBatch: Tool = {
      name: 'add_tasks_batch',
      effect: { kind: 'create', bulk: true },
      description: 'Пакетное добавление задач',
      schema: { type: 'object', properties: {} },
      run: () => {
        elapsed = TURN_BUDGET_MS - 6_000;
        return {
          ok: true,
          content: ['Успешно зафиксировал 20 задач:', ...lines].join('\n'),
          data: { created: [1, 2], count: 20, skipped: [] },
        };
      },
    };

    const chatFn: AgentChatFn = async () => ({
      content: '',
      toolCalls: [{ id: 'call_batch_long', name: 'add_tasks_batch', args: {} }],
    });

    const result = await runAgent({
      userId: USER,
      text: 'добавь все 20 задач',
      tools: [longBatch],
      profile: PROFILE,
      chatFn,
      now: NOW,
      clock: () => started + elapsed,
      store: null,
    });

    expect(result.stopReason).toBe('step_limit');
    expect(result.reply).toContain('Задача #1:');
    expect(result.reply).toContain('Задача #8:');
    // Строки не рвутся посередине слова: каждая включённая строка задачи целиком.
    const taskLinesInReply = result.reply
      .split('\n')
      .filter((line) => line.startsWith('• Задача #'));
    expect(taskLinesInReply.length).toBeGreaterThanOrEqual(8);
    for (const line of taskLinesInReply) {
      expect(line).toMatch(/а{70}$/);
    }
    expect(result.reply.length).toBeLessThanOrEqual(1400);
  });

  it('agent.deadline_tail во всех 4 локалях не обещает дослать продолжение сам', async () => {
    const started = NOW.getTime();
    let elapsed = 0;
    const readTool: Tool = {
      name: 'list_tasks',
      effect: { kind: 'read' },
      description: 'Задачи',
      schema: { type: 'object', properties: {} },
      run: () => {
        elapsed = TURN_BUDGET_MS - 6_000;
        return 'Задачи: 2';
      },
    };
    const chatFn: AgentChatFn = async () => ({
      content: '',
      toolCalls: [{ id: 'c1', name: 'list_tasks', args: {} }],
    });

    const stalePhrases: Record<'ru' | 'en' | 'sr' | 'ja', string> = {
      ru: 'Остальное — следующим сообщением.',
      en: 'The rest — in the next message.',
      sr: 'Ostalo — u sledećoj poruci.',
      ja: '残りは次のメッセージで。',
    };

    const savedPhrases: Record<'ru' | 'en' | 'sr' | 'ja', string> = {
      ru: 'сохранено',
      en: 'saved',
      sr: 'sačuvano',
      ja: '保存',
    };

    for (const locale of ['ru', 'en', 'sr', 'ja'] as const) {
      elapsed = 0;
      const res = await runAgent({
        userId: USER,
        text: 'list',
        tools: [readTool],
        profile: { ...PROFILE, locale },
        chatFn,
        now: NOW,
        clock: () => started + elapsed,
        store: null,
      });
      expect(res.stopReason).toBe('step_limit');
      expect(res.reply.trim().length).toBeGreaterThan(0);
      expect(res.reply).not.toContain(stalePhrases[locale]);
      // При writes.length === 0 хвост должен быть нейтральным — ничего не сохранялось.
      expect(res.reply).not.toContain(savedPhrases[locale]);
    }
  });

  it('при deadlineHit и запасе >= MODEL_CALL_FLOOR_MS + REPLY_RESERVE_MS разрешает 1 синтез без tools, не перенося slowestToolCallMs', async () => {
    const started = NOW.getTime();
    let elapsed = 0;

    const batchTool: Tool = {
      name: 'add_tasks_batch',
      effect: { kind: 'create', bulk: true },
      description: 'Пакетное добавление задач',
      schema: { type: 'object', properties: {} },
      run: () => {
        // Суммарно прошло 15_000 мс -> запас 11_000 мс >= 5_000 + 4_000 = 9_000 мс.
        elapsed = 15_000;
        return {
          ok: true,
          content: 'Успешно зафиксировал 4 задач в списке дел:\n• Задача 1\n• Задача 2',
          data: { created: [1, 2], count: 2, skipped: [] },
        };
      },
    };

    const requests: AgentChatRequest[] = [];
    const chatFn: AgentChatFn = async (request) => {
      requests.push(request);
      if (requests.length === 1) {
        // Медленный thinking+tools шаг занял 10_000 мс -> следующий tool-шаг не влезет
        // (15_000 + 10_000 + 4_000 = 29_000 > 26_000), но чистый текст (floor 5_000) влезает.
        elapsed += 10_000;
        return {
          content: '',
          toolCalls: [{ id: 'c_batch', name: 'add_tasks_batch', args: {} }],
        };
      }
      elapsed += 2_500;
      return {
        content: 'Готово: создал обе задачи, все напоминания настроены.',
        toolCalls: [],
      };
    };

    const result = await runAgent({
      userId: USER,
      text: 'создай задачи',
      tools: [batchTool],
      profile: PROFILE,
      chatFn,
      now: NOW,
      clock: () => started + elapsed,
      store: null,
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]!.tools?.length).toBeGreaterThan(0);
    expect(requests[1]!.tools).toBeUndefined();
    expect(result.stopReason).toBe('final');
    expect(result.reply).toBe('Готово: создал обе задачи, все напоминания настроены.');

    const { trace, stats } = await readTurnTrace(USER);
    expect(trace?.stopReason).toBe('final');
    expect(trace?.deadlineCause).toBeNull();
    expect(stats?.deadlineTurns).toBe(0);
  });

  it('если запас < MODEL_CALL_FLOOR_MS + REPLY_RESERVE_MS, синтез не запускается (защита изолята сохранена)', async () => {
    const started = NOW.getTime();
    let elapsed = 0;

    const tool: Tool = {
      name: 'add_tasks_batch',
      effect: { kind: 'create', bulk: true },
      description: 'Пакетное добавление задач',
      schema: { type: 'object', properties: {} },
      run: () => {
        elapsed = TURN_BUDGET_MS - (MODEL_CALL_FLOOR_MS + REPLY_RESERVE_MS) + 500;
        return {
          ok: true,
          content: 'Успешно зафиксировал 2 задач:\n• Задача 1\n• Задача 2',
          data: { created: [1, 2], count: 2, skipped: [] },
        };
      },
    };

    const requests: AgentChatRequest[] = [];
    const chatFn: AgentChatFn = async (request) => {
      requests.push(request);
      elapsed += 2_000;
      return {
        content: '',
        toolCalls: [{ id: 'c_batch', name: 'add_tasks_batch', args: {} }],
      };
    };

    const result = await runAgent({
      userId: USER,
      text: 'создай задачи',
      tools: [tool],
      profile: PROFILE,
      chatFn,
      now: NOW,
      clock: () => started + elapsed,
      store: null,
    });

    expect(requests).toHaveLength(1);
    expect(result.stopReason).toBe('step_limit');
    expect(result.reply).toContain('Задача 1');
    expect(result.reply).toContain('Задача 2');
  });

  it('если синтез на deadlineHit не дал финальный текст, сохраняется честный deadlineReply', async () => {
    const started = NOW.getTime();
    let elapsed = 0;

    const tool: Tool = {
      name: 'add_tasks_batch',
      effect: { kind: 'create', bulk: true },
      description: 'Пакетное добавление задач',
      schema: { type: 'object', properties: {} },
      run: () => {
        elapsed = 15_000;
        return {
          ok: true,
          content: 'Успешно зафиксировал 2 задач:\n• Задача А\n• Задача Б',
          data: { created: [1, 2], count: 2, skipped: [] },
        };
      },
    };

    const requests: AgentChatRequest[] = [];
    const chatFn: AgentChatFn = async (request) => {
      requests.push(request);
      if (requests.length === 1) {
        elapsed += 10_000;
        return { content: '', toolCalls: [{ id: 'c1', name: 'add_tasks_batch', args: {} }] };
      }
      throw new Error('synthesis transient error');
    };

    const result = await runAgent({
      userId: USER,
      text: 'создай задачи',
      tools: [tool],
      profile: PROFILE,
      chatFn,
      now: NOW,
      clock: () => started + elapsed,
      store: null,
    });

    expect(requests).toHaveLength(2);
    expect(result.stopReason).toBe('step_limit');
    expect(result.reply).toContain('Задача А');
    expect(result.reply).toContain('Задача Б');
    expect(result.reply).toContain('Перечисленное выше уже сохранено');
  });
});
