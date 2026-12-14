import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { chatMock } = vi.hoisted(() => ({
  chatMock: vi.fn(),
}));

vi.mock('../../src/lib/gemini.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, chat: chatMock };
});
vi.mock('../../src/lib/gemini', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, chat: chatMock };
});

import { api, BotApiError, callsOf, db, resetApi, resetDb, sqliteDDL } from '../mocks/sdk';

import { createTableStatements } from '../../src/db/ddl';
import { TABLES } from '../../src/db/tables';
import { resetConfigCache, setConfigOverrides } from '../../src/lib/config';
import { loadThread, saveThread } from '../../src/lib/dal/agentState';
import { createAccount, createLiability, listAccounts, listLiabilities, listTransactions } from '../../src/lib/dal/finances';
import { createMedication } from '../../src/lib/dal/medications';
import { kvGet, readAgentTurnState } from '../../src/lib/dal/misc';
import { createTask, listTasks } from '../../src/lib/dal/tasks';
import { ensureUser, getUser, updateUser } from '../../src/lib/dal/users';
import { createNote } from '../../src/lib/dal/notes';
import { t } from '../../src/lib/i18n';
import { markdownToTelegramHtml } from '../../src/lib/markdown';
import {
  enableTalkMode,
  isTalkModeActive,
  loadUserPrefs,
  saveUserPrefs,
} from '../../src/lib/prefs';
import {
  deliverDueReminders,
  deliverLiabilityReview,
  deliverLiabilityWarnings,
  deliverMedicationReminders,
  deliverMorningDigest,
} from '../../src/lib/reminders';
import { deliverCustomRoutines, runReminderClock } from '../../src/lib/jobs';
import { beginReplyTurn, endReplyTurn } from '../../src/lib/reply_turn';
import {
  GENERAL_TOOL_SURFACE,
  TOPIC_PRESETS,
  TOPIC_ROLES,
  createTopicThreadStore,
  resolveThreadIdForRole,
  resolveTopicProfile,
  resolveTopicRole,
  sendTopicMessage,
  topicThreadKvKey,
} from '../../src/lib/topics';
import {
  LOAD_TOOL_DOMAIN_NAME,
  THREAD_STALE_AFTER_MS,
  buildTopicToolSurface,
  extractLoadedDomainsFromThread,
  humanizeToolName,
  runAgent,
  type AgentChatFn,
  type AgentChatRequest,
} from '../../src/lib/agent/engine';
import { listTools } from '../../src/lib/agent/registry';
import { observationMeta, toolCallsMeta } from '../../src/lib/agent/sanitize';
import { agentTools, registerAllTools } from '../../src/lib/agent/tools/index';
import { findRawToolNameLeaks } from '../../evals/graders';
import { progressText } from '../../src/handlers/progress';
import { smartIngest } from '../../src/handlers/ingest';
import handleUpdate, { type Message } from '../../src/handlers/message';
import {
  resetOverlayOverride,
  setOverlayOverride,
  type OverlayOverride,
} from '../../src/lib/overlay';
import {
  CURRENT_RELEASE_ID,
  whatsNewSeenKey,
} from '../../src/lib/summary';
import {
  RESET_TEXT,
  deliverWhatsNewQuietly,
  resetRouterSeams,
  routeCallback,
  routeMessage,
  setTextIngestHandler,
} from '../../src/handlers/router';

const USER = 771001;
const CHAT = 771001;
const NOW = new Date('2026-12-03T10:00:00.000Z');
const NOW_MS = NOW.getTime();

function makeMessage(text: string, threadId?: number): Message {
  return {
    message_id: 101,
    chat: { id: CHAT, type: 'private' },
    from: { id: USER, first_name: 'Tester', language_code: 'ru' },
    date: Math.floor(NOW_MS / 1000),
    text,
    ...(threadId !== undefined ? { message_thread_id: threadId, is_topic_message: true } : {}),
  };
}

beforeEach(async () => {
  resetDb();
  sqliteDDL(createTableStatements(TABLES));
  resetApi();
  resetConfigCache();
  setConfigOverrides({ betaWhitelist: [USER], adminIds: [USER] });
  resetRouterSeams();
  setTextIngestHandler(smartIngest);
  registerAllTools();
  chatMock.mockReset();
  chatMock.mockResolvedValue({
    content: 'Готово.',
    toolCalls: [],
    finishReason: 'stop',
    model: 'test-model',
  });
  await ensureUser(USER, 'Tester');
  await updateUser(USER, {
    language: 'ru',
    onboardingStep: 'completed',
    timezone: 'UTC',
    summaryTime: '09:00',
  });
});

afterEach(() => {
  delete (api as Record<string, unknown>).createForumTopic;
  delete (api as Record<string, unknown>).sendMessage;
  endReplyTurn();
  resetRouterSeams();
  resetConfigCache();
  resetOverlayOverride();
});

describe('Stage 2: thread, confirmation & talk-mode isolation', () => {
  it('createTopicThreadStore isolates General (agent_state) from topics (kv) and /new clears only current topic', async () => {
    const generalStore = createTopicThreadStore(null);
    const topicAStore = createTopicThreadStore(101);
    const topicBStore = createTopicThreadStore(202);

    await generalStore.save(USER, [{ role: 'user', content: 'General msg' }]);
    await topicAStore.save(USER, [{ role: 'user', content: 'Topic A msg' }]);
    await topicBStore.save(USER, [{ role: 'user', content: 'Topic B msg' }]);

    expect(await loadThread(USER)).toEqual([{ role: 'user', content: 'General msg' }]);
    expect(await kvGet(topicThreadKvKey(USER, 101))).toContain('Topic A msg');
    expect(await topicAStore.load(USER)).toEqual([{ role: 'user', content: 'Topic A msg' }]);
    expect(await topicBStore.load(USER)).toEqual([{ role: 'user', content: 'Topic B msg' }]);

    // /new inside Topic A clears ONLY Topic A
    await routeMessage(makeMessage('/new', 101));

    expect(await topicAStore.load(USER)).toEqual([]);
    expect(await topicBStore.load(USER)).toEqual([{ role: 'user', content: 'Topic B msg' }]);
    expect(await generalStore.load(USER)).toEqual([{ role: 'user', content: 'General msg' }]);
    const sent = callsOf('sendMessage');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.params.text).toBe(markdownToTelegramHtml(RESET_TEXT));
    expect(sent[0]!.params.message_thread_id).toBe(101);
  });

  it('pending confirmation in topic A does NOT trigger in topic B or General, and executes only in topic A', async () => {
    const liability = await createLiability(USER, {
      name: 'Loan A',
      paymentDay: 10,
      monthlyPaymentCents: 10_000,
      amountEurCents: 50_000,
    });

    const requestDeleteChat: AgentChatFn = async () => ({
      content: '',
      toolCalls: [
        {
          id: 'c1',
          name: 'delete_liability',
          args: { liability_id: liability.id, confirm: false },
        },
      ],
      finishReason: 'tool_calls',
      model: 'test-model',
    });

    const confirmStep = await runAgent({
      userId: USER,
      threadId: 111,
      tools: listTools(),
      text: 'Удали обязательство Loan A',
      now: NOW,
      clock: () => NOW_MS,
      chatFn: requestDeleteChat,
    });
    expect(confirmStep.stopReason).toBe('confirm');
    expect((await readAgentTurnState(USER, NOW_MS, 111)).confirmation?.name).toBe(
      'delete_liability',
    );
    expect((await readAgentTurnState(USER, NOW_MS, 222)).confirmation).toBeNull();
    expect((await readAgentTurnState(USER, NOW_MS, null)).confirmation).toBeNull();

    const passiveChat: AgentChatFn = async () => ({
      content: 'Не понял, уточни.',
      toolCalls: [],
      finishReason: 'stop',
      model: 'test-model',
    });

    // Saying "да" in Topic B or General must NOT delete the liability
    await runAgent({
      userId: USER,
      threadId: 222,
      text: 'да',
      now: NOW,
      clock: () => NOW_MS + 1000,
      chatFn: passiveChat,
    });
    await runAgent({
      userId: USER,
      threadId: null,
      text: 'да',
      now: NOW,
      clock: () => NOW_MS + 2000,
      chatFn: passiveChat,
    });
    expect(await listLiabilities(USER, 'active')).toHaveLength(1);

    // Saying "да" in Topic A executes the pending delete_liability
    const executed = await runAgent({
      userId: USER,
      threadId: 111,
      text: 'да',
      now: NOW,
      clock: () => NOW_MS + 3000,
      chatFn: async () => ({
        content: 'Удалено.',
        toolCalls: [],
        finishReason: 'stop',
        model: 'test-model',
      }),
    });
    expect(executed.steps.some((s) => s.action?.name === 'delete_liability' && s.ok)).toBe(true);
    expect(await listLiabilities(USER, 'active')).toHaveLength(0);
  });

  it('/new in topic A clears pending confirmation in topic A without affecting topic B', async () => {
    const liability = await createLiability(USER, {
      name: 'Loan B',
      paymentDay: 12,
      monthlyPaymentCents: 5_000,
      amountEurCents: 20_000,
    });

    const askConfirm: AgentChatFn = async () => ({
      content: '',
      toolCalls: [
        {
          id: 'c1',
          name: 'delete_liability',
          args: { liability_id: liability.id },
        },
      ],
      finishReason: 'tool_calls',
      model: 'test-model',
    });

    await runAgent({
      userId: USER,
      threadId: 101,
      tools: listTools(),
      text: 'Удали Loan B',
      now: NOW,
      clock: () => NOW_MS,
      chatFn: askConfirm,
    });
    await runAgent({
      userId: USER,
      threadId: 202,
      tools: listTools(),
      text: 'Удали Loan B',
      now: NOW,
      clock: () => NOW_MS,
      chatFn: askConfirm,
    });

    await routeMessage(makeMessage('/new', 101));

    expect((await readAgentTurnState(USER, NOW_MS, 101)).confirmation).toBeNull();
    expect((await readAgentTurnState(USER, NOW_MS, 202)).confirmation?.name).toBe(
      'delete_liability',
    );
  });

  it('talk_mode is isolated per topic and General', async () => {
    await enableTalkMode(USER, NOW_MS, undefined, 303);
    expect(await isTalkModeActive(USER, NOW_MS + 1000, 303)).toBe(true);
    expect(await isTalkModeActive(USER, NOW_MS + 1000, 404)).toBe(false);
    expect(await isTalkModeActive(USER, NOW_MS + 1000, null)).toBe(false);

    await routeMessage(makeMessage('/talk on', 505));
    expect(await isTalkModeActive(USER, Date.now(), 505)).toBe(true);
    expect(await isTalkModeActive(USER, Date.now(), 606)).toBe(false);
  });

  it('persists user_prefs.topics and CustomRoutine.topicRole cleanly through saveUserPrefs/loadUserPrefs', async () => {
    const saved = await saveUserPrefs(USER, {
      topics: {
        routeProactivePushes: true,
        bindings: {
          inbox: { threadId: 11, name: 'Inbox' },
          focus: { threadId: 22, name: 'Focus' },
          // @ts-expect-error testing sanitization of invalid role
          bogus: { threadId: 99, name: 'Invalid' },
        },
      },
      proactive: {
        routines: {
          r1: {
            id: 'r1',
            name: 'Evening check',
            enabled: true,
            kind: 'text',
            schedule: 'daily',
            time: '20:00',
            message: 'Ping',
            topicRole: 'diary',
            updatedAt: NOW.toISOString(),
          },
          r2: {
            id: 'r2',
            name: 'Invalid topic fallback',
            enabled: true,
            kind: 'text',
            schedule: 'daily',
            time: '21:00',
            message: 'Ping2',
            // @ts-expect-error testing sanitization of invalid topicRole
            topicRole: 'invalid_role',
            updatedAt: NOW.toISOString(),
          },
        },
      },
    });

    expect(saved.topics?.bindings?.inbox?.threadId).toBe(11);
    expect(saved.topics?.bindings?.focus?.threadId).toBe(22);
    expect((saved.topics?.bindings as Record<string, unknown>)?.bogus).toBeUndefined();
    expect(saved.proactive?.routines?.r1?.topicRole).toBe('diary');
    expect(saved.proactive?.routines?.r2?.topicRole).toBeUndefined();

    const loaded = await loadUserPrefs(USER);
    expect(resolveTopicRole(loaded, 22)).toBe('focus');
    expect(resolveTopicRole(loaded, 999)).toBeNull();
  });
});

describe('Stage 2: /topics command & partner read-only gate', () => {
  it('/topics setup creates 5 rooms and is idempotent on repeat calls', async () => {
    await routeMessage(makeMessage('/topics setup'));

    const createdCalls = callsOf('createForumTopic');
    expect(createdCalls).toHaveLength(5);
    expect(createdCalls.map((c) => c.params.name)).toEqual(
      TOPIC_ROLES.map((role) => t('ru', `topics.role_${role}`)),
    );
    expect(createdCalls.map((c) => c.params.icon_color)).toEqual(
      TOPIC_ROLES.map((role) => TOPIC_PRESETS[role].iconColor),
    );

    const prefs = await loadUserPrefs(USER);
    for (const role of TOPIC_ROLES) {
      expect(prefs.topics?.bindings?.[role]?.threadId).toBeGreaterThan(0);
    }

    // Second run: idempotent (0 new createForumTopic calls)
    resetApi();
    await routeMessage(makeMessage('/topics setup'));
    expect(callsOf('createForumTopic')).toHaveLength(0);
    expect(callsOf('sendMessage')[0]!.params.text).toContain(t('ru', 'topics.setupAlreadyDone'));
  });

  it('/topics setup saves partial progress and shows BotFather hint on 400 topics-disabled error', async () => {
    let count = 0;
    (api as Record<string, unknown>).createForumTopic = async (params: Record<string, unknown>) => {
      ((api as Record<string, unknown>).calls as Array<{ method: string; params: Record<string, unknown> }>).push({
        method: 'createForumTopic',
        params,
      });
      count += 1;
      if (count <= 2) {
        return { message_thread_id: 700 + count, name: params.name };
      }
      throw new BotApiError('createForumTopic', 400, 'Bad Request: topics are not enabled');
    };

    await routeMessage(makeMessage('/topics setup'));

    const prefs = await loadUserPrefs(USER);
    expect(prefs.topics?.bindings?.inbox?.threadId).toBe(701);
    expect(prefs.topics?.bindings?.focus?.threadId).toBe(702);
    expect(prefs.topics?.bindings?.finance).toBeUndefined();

    const text = String(callsOf('sendMessage')[0]!.params.text ?? '');
    expect(text).toContain('@BotFather');
    expect(text).toContain('701');
  });

  it('/topics bind, unbind, and status manage bindings and enforce 1:1 thread mapping', async () => {
    // Reject bind in General
    await routeMessage(makeMessage('/topics bind focus'));
    expect(String(callsOf('sendMessage')[0]!.params.text ?? '')).toContain('General');

    // Reject invalid role in topic
    resetApi();
    await routeMessage(makeMessage('/topics bind unknown_role', 333));
    expect(String(callsOf('sendMessage')[0]!.params.text ?? '')).toContain('inbox');

    // Bind topic 333 -> inbox
    resetApi();
    await routeMessage(makeMessage('/topics bind inbox', 333));
    let prefs = await loadUserPrefs(USER);
    expect(prefs.topics?.bindings?.inbox?.threadId).toBe(333);
    expect(callsOf('sendMessage')[0]!.params.message_thread_id).toBe(333);

    // Rebind topic 333 -> partner (must clear inbox binding for 333)
    resetApi();
    await routeMessage(makeMessage('/topics bind partner', 333));
    prefs = await loadUserPrefs(USER);
    expect(prefs.topics?.bindings?.inbox).toBeUndefined();
    expect(prefs.topics?.bindings?.partner?.threadId).toBe(333);

    // Status inside topic 333 shows current role and all 5 roles
    resetApi();
    await routeMessage(makeMessage('/topics status', 333));
    const statusText = String(callsOf('sendMessage')[0]!.params.text ?? '');
    expect(statusText).toContain('#333');
    expect(statusText).toContain('Thought Partner');

    // Unbind current topic without explicit role arg
    resetApi();
    await routeMessage(makeMessage('/topics unbind', 333));
    prefs = await loadUserPrefs(USER);
    expect(prefs.topics?.bindings?.partner).toBeUndefined();
  });

  it('routeMessage inside partner topic physically enforces read-only even on write intent', async () => {
    await saveUserPrefs(USER, {
      topics: {
        bindings: {
          partner: { threadId: 888, name: 'Thought Partner' },
        },
      },
    });

    // Even if model tries to invoke add_task, engine strips write tools in read-only mode
    chatMock
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'tc1', name: 'add_task', args: { title: 'Forbidden task' } }],
        finishReason: 'tool_calls',
        model: 'test-model',
      })
      .mockResolvedValueOnce({
        content: 'Обсудим это без записи в задачи.',
        toolCalls: [],
        finishReason: 'stop',
        model: 'test-model',
      });

    await routeMessage(makeMessage('добавь задачу купить молоко срочно', 888));

    expect(chatMock).toHaveBeenCalled();
    const firstCallTools = (chatMock.mock.calls[0]?.[1]?.tools ?? []) as Array<{ name: string }>;
    const toolNames = firstCallTools.map((tool) => tool.name);
    expect(toolNames).not.toContain('add_task');
    expect(toolNames).not.toContain('add_expense');
    expect(toolNames).toContain('list_tasks');

    expect(await listTasks(USER, { status: 'todo' })).toHaveLength(0);
    const sent = callsOf('sendMessage');
    expect(sent.some((call) => call.params.message_thread_id === 888)).toBe(true);
  });
});

describe('Stage 2: proactive push routing & General fallback', () => {
  it('routes all 6 proactive senders to focus / finance / routine.topicRole and never leaks currentReplyThreadId()', async () => {
    await saveUserPrefs(USER, {
      topics: {
        routeProactivePushes: true,
        bindings: {
          focus: { threadId: 501, name: 'Focus' },
          finance: { threadId: 502, name: 'Finance' },
          diary: { threadId: 503, name: 'Diary' },
        },
      },
      proactive: {
        routines: {
          evening: {
            id: 'evening',
            name: 'Дневниковый пинг',
            enabled: true,
            kind: 'text',
            schedule: 'daily',
            time: '10:00',
            message: 'Как энергия?',
            topicRole: 'diary',
            updatedAt: NOW.toISOString(),
          },
          general_ping: {
            id: 'general_ping',
            name: 'Общий пинг',
            enabled: true,
            kind: 'text',
            schedule: 'daily',
            time: '10:00',
            message: 'В General',
            updatedAt: NOW.toISOString(),
          },
        },
      },
    });

    await createTask(USER, {
      title: 'Срочный звонок',
      remindAt: new Date(NOW_MS - 60_000).toISOString(),
    });
    await createMedication(USER, {
      name: 'Витамин D',
      times: ['09:30'],
    });
    await createLiability(USER, {
      name: 'Аренда',
      paymentDay: 4,
      monthlyPaymentCents: 30_000,
    });
    await createLiability(USER, {
      name: 'Связь',
      paymentDay: 2,
      amountCents: 20_000,
      monthlyPaymentCents: 2_000,
    });

    // Simulate lazy cron triggered during an active reply turn in an unrelated topic (999)
    beginReplyTurn(999);
    try {
      const dueRes = await deliverDueReminders(USER, { now: NOW });
      expect(dueRes.delivered).toBe(1);

      const medRes = await deliverMedicationReminders(USER, { now: NOW, ignoreQuietHours: true });
      expect(medRes.delivered).toBe(1);

      const warnRes = await deliverLiabilityWarnings(USER, { now: NOW, ignoreQuietHours: true });
      expect(warnRes.delivered).toBe(1);

      const revRes = await deliverLiabilityReview(USER, { now: NOW, ignoreQuietHours: true });
      expect(revRes.delivered).toBe(1);

      const digestRes = await deliverMorningDigest(USER, { now: NOW, ignoreQuietHours: true });
      expect(digestRes.delivered).toBe(1);

      const routineRes = await deliverCustomRoutines(USER, { now: NOW, source: 'touch' });
      expect(routineRes.delivered).toBe(2);
    } finally {
      endReplyTurn();
    }

    const messages = callsOf('sendMessage');
    expect(messages.some((m) => m.params.message_thread_id === 999)).toBe(false);

    const byText = (needle: string) =>
      messages.find((m) => String(m.params.text ?? '').includes(needle));

    expect(byText('Срочный звонок')?.params.message_thread_id).toBe(501);
    expect(byText('Витамин D')?.params.message_thread_id).toBe(501);
    expect(byText('Скоро списание')?.params.message_thread_id).toBe(502);
    expect(byText('Проверка списаний')?.params.message_thread_id).toBe(502);
    expect(byText('Сводка')?.params.message_thread_id).toBe(501);
    expect(byText('Как энергия?')?.params.message_thread_id).toBe(503);
    expect(byText('В General')?.params.message_thread_id).toBeUndefined();
  });

  it('runReminderClock inside active turn in diary does not leak diary threadId', async () => {
    await saveUserPrefs(USER, {
      topics: {
        bindings: {
          focus: { threadId: 610, name: 'Focus' },
          diary: { threadId: 620, name: 'Diary' },
        },
      },
    });
    await createTask(USER, {
      title: 'Проверить почту',
      remindAt: new Date(NOW_MS - 60_000).toISOString(),
    });

    beginReplyTurn(620);
    try {
      const outcome = await runReminderClock(USER, { now: NOW, source: 'touch' });
      expect(outcome.delivered).toBeGreaterThanOrEqual(1);
    } finally {
      endReplyTurn();
    }

    const taskMsg = callsOf('sendMessage').find((m) =>
      String(m.params.text ?? '').includes('Проверить почту'),
    );
    expect(taskMsg?.params.message_thread_id).toBe(610);
  });

  it('falls back to General when routeProactivePushes is false or topic returns 400 message thread not found', async () => {
    const prefs = await saveUserPrefs(USER, {
      topics: {
        routeProactivePushes: false,
        bindings: { focus: { threadId: 501, name: 'Focus' } },
      },
    });
    expect(resolveThreadIdForRole(prefs, 'focus')).toBeNull();

    // Explicit 400 message thread not found retry in sendTopicMessage
    let attempts = 0;
    const sentPayloads: Array<Record<string, unknown>> = [];
    await sendTopicMessage(
      CHAT,
      501,
      { text: 'Fallback test', parse_mode: 'HTML' },
      async (params) => {
        attempts += 1;
        sentPayloads.push(params);
        if (attempts === 1) {
          throw new BotApiError('sendMessage', 400, 'Bad Request: message thread not found');
        }
        return { message_id: 1 };
      },
    );

    expect(attempts).toBe(2);
    expect(sentPayloads[0]!.message_thread_id).toBe(501);
    expect(sentPayloads[1]!.message_thread_id).toBeUndefined();
  });
});

describe('Stage 3: Dynamic Tool Surface & load_tool_domain', () => {
  it('canonical narrowed profiles & General Daily Core preserve agentTools order while options.tools and background bypass narrowing', async () => {
    const orderMap = new Map(agentTools.map((tool, index) => [tool.name, index]));
    for (const profile of [...TOPIC_ROLES.map((r) => resolveTopicProfile(r)), GENERAL_TOOL_SURFACE]) {
      const isReadOnly = 'toolAccess' in profile && profile.toolAccess === 'read-only';
      const allowed = isReadOnly
        ? agentTools.filter((tool) => tool.effect.kind === 'read')
        : agentTools;
      const surface = buildTopicToolSurface(allowed, profile);
      expect(surface.initialTools.length).toBeGreaterThan(0);
      expect(surface.initialTools.length).toBeLessThan(agentTools.length);
      expect(surface.hiddenDomains.length).toBeGreaterThan(0);

      for (let i = 1; i < surface.initialTools.length; i += 1) {
        const prevIdx = orderMap.get(surface.initialTools[i - 1]!.name)!;
        const currIdx = orderMap.get(surface.initialTools[i]!.name)!;
        expect(currIdx).toBeGreaterThan(prevIdx);
      }
      if (isReadOnly) {
        expect(surface.initialTools.every((tool) => tool.effect.kind === 'read')).toBe(true);
      }
    }

    // General / unbound topic sends 28 Daily Core tools + load_tool_domain at tail
    const generalSurface = buildTopicToolSurface(agentTools, GENERAL_TOOL_SURFACE);
    expect(generalSurface.initialTools).toHaveLength(28);
    expect(generalSurface.hiddenDomains).toEqual([
      'diary',
      'triage',
      'finance',
      'medications',
      'runway',
      'trash',
      'reasoning',
      'config',
    ]);

    const generalRequests: AgentChatRequest[] = [];
    await runAgent({
      userId: USER,
      threadId: null,
      text: 'Привет',
      now: NOW,
      store: null,
      chatFn: async (req) => {
        generalRequests.push(req);
        return { content: 'Привет!', toolCalls: [], finishReason: 'stop' };
      },
    });
    const generalNames = (generalRequests[0]?.tools ?? []).map((t) => t.name);
    expect(generalNames).toHaveLength(29);
    expect(generalNames.slice(0, 28)).toEqual(generalSurface.initialTools.map((t) => t.name));
    expect(generalNames[28]).toBe(LOAD_TOOL_DOMAIN_NAME);

    // Explicit options.tools is respected without narrowing or injecting load_tool_domain
    const customRequests: AgentChatRequest[] = [];
    await runAgent({
      userId: USER,
      topicRole: 'focus',
      tools: [agentTools[0]!],
      text: 'Тест',
      now: NOW,
      store: null,
      chatFn: async (req) => {
        customRequests.push(req);
        return { content: 'Ок.', toolCalls: [], finishReason: 'stop' };
      },
    });
    expect((customRequests[0]?.tools ?? []).map((t) => t.name)).toEqual([agentTools[0]!.name]);

    // background: true without options.tools skips narrowing and does NOT inject load_tool_domain
    const bgRequests: AgentChatRequest[] = [];
    await runAgent({
      userId: USER,
      background: true,
      text: 'Фоновая сводка',
      now: NOW,
      store: null,
      chatFn: async (req) => {
        bgRequests.push(req);
        return { content: 'Готово.', toolCalls: [], finishReason: 'stop' };
      },
    });
    const bgNames = (bgRequests[0]?.tools ?? []).map((t) => t.name);
    expect(bgNames).not.toContain(LOAD_TOOL_DOMAIN_NAME);
    expect(bgNames).toContain('get_fin_balances');
    expect(bgNames).toContain('get_settings');
    expect(bgNames).not.toContain('delete_account');
  });

  it('focus topic loads finance domain strictly at tail (prefix cache intact), executes add_expense, and handles repeat loads idempotently', async () => {
    await createAccount(USER, {
      name: 'Main',
      currency: 'EUR',
      initialBalanceCents: 50_000,
    });

    const requests: AgentChatRequest[] = [];
    const result = await runAgent({
      userId: USER,
      threadId: 401,
      topicRole: 'focus',
      text: 'Запиши расход 12 евро на кофе с Main',
      now: NOW,
      store: null,
      chatFn: async (req) => {
        requests.push(req);
        if (requests.length === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: LOAD_TOOL_DOMAIN_NAME, args: { domain: 'finance' } }],
            finishReason: 'tool_calls',
          };
        }
        if (requests.length === 2) {
          return {
            content: '',
            toolCalls: [
              // Repeat load in same run should be idempotent
              { id: 'c2', name: LOAD_TOOL_DOMAIN_NAME, args: { domain: 'finance' } },
              {
                id: 'c3',
                name: 'add_expense',
                args: { amount: 12, currency: 'EUR', account: 'Main', category: 'Кофе' },
              },
            ],
            finishReason: 'tool_calls',
          };
        }
        return { content: 'Записал расход 12 € с Main.', toolCalls: [], finishReason: 'stop' };
      },
    });

    expect(result.stopReason).toBe('final');
    const req0Tools = requests[0]!.tools ?? [];
    const req1Tools = requests[1]!.tools ?? [];
    const req2Tools = requests[2]!.tools ?? [];

    expect(req0Tools.some((t) => t.name === 'add_expense')).toBe(false);
    expect(req0Tools[req0Tools.length - 1]!.name).toBe(LOAD_TOOL_DOMAIN_NAME);

    // Prefix 0..req0Tools.length-1 is 100% byte-identical across iterations (prefix cache preserved)
    expect(req1Tools.slice(0, req0Tools.length)).toEqual(req0Tools);
    // Finance tools appended strictly to the tail
    expect(req1Tools.slice(req0Tools.length).some((t) => t.name === 'add_expense')).toBe(true);
    // Repeat load_tool_domain('finance') does not duplicate tools in tail
    expect(req2Tools).toEqual(req1Tools);

    const txs = await listTransactions(USER, { limit: 10 });
    expect(txs).toHaveLength(1);
    expect(txs[0]!.amountCents).toBe(1200);
  });

  it('partner topic (read-only) loads only read tools on load_tool_domain(finance) and never exposes write/destroy tools', async () => {
    const requests: AgentChatRequest[] = [];
    const result = await runAgent({
      userId: USER,
      threadId: 301,
      topicRole: 'partner',
      text: 'Хватит ли на отпуск?',
      now: NOW,
      store: null,
      chatFn: async (req) => {
        requests.push(req);
        if (requests.length === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: LOAD_TOOL_DOMAIN_NAME, args: { domain: 'finance' } }],
            finishReason: 'tool_calls',
          };
        }
        if (requests.length === 2) {
          return {
            content: '',
            toolCalls: [
              { id: 'c2', name: 'add_expense', args: { amount: 50, currency: 'EUR' } },
            ],
            finishReason: 'tool_calls',
          };
        }
        return { content: 'В этой ветке режим только чтения.', toolCalls: [], finishReason: 'stop' };
      },
    });

    expect(result.stopReason).toBe('final');
    const req1Names = (requests[1]!.tools ?? []).map((t) => t.name);
    expect(req1Names).toContain('get_budget_plan');
    expect(req1Names).toContain('can_i_afford');
    expect(req1Names).toContain('get_fx_rates');
    expect(req1Names).not.toContain('add_expense');
    expect(req1Names).not.toContain('delete_account');
    expect(result.steps.some((s) => s.action?.name === 'add_expense' && s.ok === false)).toBe(true);
    expect(await listTransactions(USER, { limit: 10 })).toHaveLength(0);
  });

  it('pending confirmation for a dynamically loaded destroy tool in focus topic executes on "да"', async () => {
    const acc = await createAccount(USER, {
      name: 'TempCard',
      currency: 'EUR',
      initialBalanceCents: 0,
    });
    await saveUserPrefs(USER, {
      topics: { bindings: { focus: { threadId: 444, name: 'Focus' } } },
    });

    const turn1 = await runAgent({
      userId: USER,
      threadId: 444,
      text: 'Удали счёт TempCard',
      now: NOW,
      clock: () => NOW_MS,
      chatFn: async (req) => {
        if (!(req.tools ?? []).some((t) => t.name === 'delete_account')) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: LOAD_TOOL_DOMAIN_NAME, args: { domain: 'finance' } }],
            finishReason: 'tool_calls',
          };
        }
        return {
          content: '',
          toolCalls: [{ id: 'c2', name: 'delete_account', args: { account_id: acc.id } }],
          finishReason: 'tool_calls',
        };
      },
    });
    expect(turn1.stopReason).toBe('confirm');
    expect(await listAccounts(USER)).toHaveLength(1);

    const turn2 = await runAgent({
      userId: USER,
      threadId: 444,
      text: 'да',
      now: NOW,
      clock: () => NOW_MS + 1000,
      chatFn: async () => ({ content: 'Счёт удалён.', toolCalls: [], finishReason: 'stop' }),
    });
    expect(turn2.steps.some((s) => s.action?.name === 'delete_account' && s.ok)).toBe(true);
    expect(await listAccounts(USER)).toHaveLength(0);
  });

  it('diary topic forces lowStimulationMode and injects topicDirective before dateHeader', async () => {
    const requests: AgentChatRequest[] = [];
    await runAgent({
      userId: USER,
      threadId: 555,
      topicRole: 'diary',
      text: 'Устал сегодня',
      now: NOW,
      store: null,
      chatFn: async (req) => {
        requests.push(req);
        return { content: 'Я рядом.', toolCalls: [], finishReason: 'stop' };
      },
    });

    const systemPrompt = requests[0]!.systemPrompt;
    expect(systemPrompt).toContain('[КОНТЕКСТ ВЕТКИ]');
    expect(systemPrompt).toContain('low-stimulation');
    expect(systemPrompt).toContain('[РЕЖИМ СБЕРЕЖЕНИЯ ВНИМАНИЯ / EXECUTIVE OVERLOAD SHIELD]');
    expect(systemPrompt.indexOf('[КОНТЕКСТ ВЕТКИ]')).toBeLessThan(
      systemPrompt.indexOf('ТЕКУЩЕЕ ВРЕМЯ И КАЛЕНДАРЬ:'),
    );
  });

  it('load_tool_domain never leaks as a raw tool name in humanizeToolName, progressText, or graders', () => {
    for (const locale of ['ru', 'en', 'sr', 'ja'] as const) {
      const label = humanizeToolName(LOAD_TOOL_DOMAIN_NAME, locale);
      expect(label).not.toContain(LOAD_TOOL_DOMAIN_NAME);
      expect(label.length).toBeGreaterThan(2);
    }
    const progress = progressText({ stage: 'tool', step: 0, tool: LOAD_TOOL_DOMAIN_NAME });
    expect(progress).not.toContain(LOAD_TOOL_DOMAIN_NAME);
    expect(progress).toContain('Подключаю');
    expect(findRawToolNameLeaks(`Сейчас вызову ${LOAD_TOOL_DOMAIN_NAME}`)).toEqual([
      LOAD_TOOL_DOMAIN_NAME,
    ]);
  });

  it('General lazy-loads hidden finance tools at tail (prefix cache intact), executes add_liability, and stays idempotent', async () => {
    const requests: AgentChatRequest[] = [];
    const result = await runAgent({
      userId: USER,
      threadId: null,
      text: 'Добавь обязательство Подписка облака на 50 EUR, платёж 15 числа',
      now: NOW,
      store: null,
      chatFn: async (req) => {
        requests.push(req);
        if (requests.length === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: LOAD_TOOL_DOMAIN_NAME, args: { domain: 'finance' } }],
            finishReason: 'tool_calls',
          };
        }
        if (requests.length === 2) {
          return {
            content: '',
            toolCalls: [
              { id: 'c2', name: LOAD_TOOL_DOMAIN_NAME, args: { domain: 'finance' } },
              {
                id: 'c3',
                name: 'add_liability',
                args: { name: 'Подписка облака', monthly_payment: 50, payment_day: 15 },
              },
            ],
            finishReason: 'tool_calls',
          };
        }
        return { content: 'Обязательство добавлено.', toolCalls: [], finishReason: 'stop' };
      },
    });

    expect(result.stopReason).toBe('final');
    const req0Tools = requests[0]!.tools ?? [];
    const req1Tools = requests[1]!.tools ?? [];
    const req2Tools = requests[2]!.tools ?? [];

    expect(req0Tools.some((t) => t.name === 'add_liability')).toBe(false);
    expect(req0Tools[req0Tools.length - 1]!.name).toBe(LOAD_TOOL_DOMAIN_NAME);
    expect(req1Tools.slice(0, req0Tools.length)).toEqual(req0Tools);
    expect(req1Tools.slice(req0Tools.length).some((t) => t.name === 'add_liability')).toBe(true);
    expect(req2Tools).toEqual(req1Tools);

    const liabilities = await listLiabilities(USER, 'active');
    expect(liabilities.some((l) => l.name === 'Подписка облака')).toBe(true);
  });

  it('General persists loaded domains across turns in active session (< 1h) with byte-identical toolSpecs and resets on 1h expiry or store.clear', async () => {
    const store = createTopicThreadStore(null);

    const turn1Requests: AgentChatRequest[] = [];
    const turn1 = await runAgent({
      userId: USER,
      threadId: null,
      text: 'Покажи настройки',
      now: NOW,
      clock: () => NOW_MS,
      store,
      chatFn: async (req) => {
        turn1Requests.push(req);
        if (turn1Requests.length === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: LOAD_TOOL_DOMAIN_NAME, args: { domain: 'config' } }],
            finishReason: 'tool_calls',
          };
        }
        if (turn1Requests.length === 2) {
          return {
            content: '',
            toolCalls: [{ id: 'c2', name: 'get_settings', args: {} }],
            finishReason: 'tool_calls',
          };
        }
        return { content: 'Вот настройки.', toolCalls: [], finishReason: 'stop' };
      },
    });
    expect(turn1.stopReason).toBe('final');
    const turn1PostLoadTools = turn1Requests[1]!.tools ?? [];
    expect(turn1PostLoadTools.some((t) => t.name === 'update_settings')).toBe(true);

    // Turn 2 within 1h idle re-hydrates config automatically at tail with identical specs
    const turn2Requests: AgentChatRequest[] = [];
    const turn2 = await runAgent({
      userId: USER,
      threadId: null,
      text: 'Поставь таймзону Europe/Belgrade',
      now: new Date(NOW_MS + 60_000),
      clock: () => NOW_MS + 60_000,
      store,
      chatFn: async (req) => {
        turn2Requests.push(req);
        if (turn2Requests.length === 1) {
          return {
            content: '',
            toolCalls: [
              { id: 'c3', name: 'update_settings', args: { timezone: 'Europe/Belgrade' } },
            ],
            finishReason: 'tool_calls',
          };
        }
        return { content: 'Таймзона обновлена.', toolCalls: [], finishReason: 'stop' };
      },
    });
    expect(turn2.stopReason).toBe('final');
    expect(turn2Requests[0]!.tools).toEqual(turn1PostLoadTools);
    expect((await getUser(USER))?.timezone).toBe('Europe/Belgrade');

    // Turn 3 with read-only access re-hydrates ONLY read tools from config
    const readOnlyRequests: AgentChatRequest[] = [];
    await runAgent({
      userId: USER,
      threadId: null,
      toolAccess: 'read-only',
      text: 'Привет',
      now: new Date(NOW_MS + 120_000),
      clock: () => NOW_MS + 120_000,
      store,
      chatFn: async (req) => {
        readOnlyRequests.push(req);
        return { content: 'Привет!', toolCalls: [], finishReason: 'stop' };
      },
    });
    const roNames = (readOnlyRequests[0]!.tools ?? []).map((t) => t.name);
    expect(roNames).toContain('get_settings');
    expect(roNames).not.toContain('update_settings');
    expect(roNames).not.toContain('reset_or_rollback_settings');

    // Turn 4 after >= 1h idle starts clean with 29 Daily Core tools (no config in tail)
    const expiredRequests: AgentChatRequest[] = [];
    await runAgent({
      userId: USER,
      threadId: null,
      text: 'Привет снова',
      now: new Date(NOW_MS + 120_000 + THREAD_STALE_AFTER_MS + 1000),
      clock: () => NOW_MS + 120_000 + THREAD_STALE_AFTER_MS + 1000,
      store,
      chatFn: async (req) => {
        expiredRequests.push(req);
        return { content: 'Привет!', toolCalls: [], finishReason: 'stop' };
      },
    });
    const expiredNames = (expiredRequests[0]!.tools ?? []).map((t) => t.name);
    expect(expiredNames).toHaveLength(29);
    expect(expiredNames).not.toContain('get_settings');

    // Reload config, then verify store.clear (/new) also drops loaded domains
    await runAgent({
      userId: USER,
      threadId: null,
      text: 'Настройки',
      now: new Date(NOW_MS + 120_000 + THREAD_STALE_AFTER_MS + 2000),
      clock: () => NOW_MS + 120_000 + THREAD_STALE_AFTER_MS + 2000,
      store,
      chatFn: async (req) => {
        if (!(req.tools ?? []).some((t) => t.name === 'get_settings')) {
          return {
            content: '',
            toolCalls: [{ id: 'c4', name: LOAD_TOOL_DOMAIN_NAME, args: { domain: 'config' } }],
            finishReason: 'tool_calls',
          };
        }
        return { content: 'Ок.', toolCalls: [], finishReason: 'stop' };
      },
    });
    await store.clear(USER);
    const clearedRequests: AgentChatRequest[] = [];
    await runAgent({
      userId: USER,
      threadId: null,
      text: 'После /new',
      now: new Date(NOW_MS + 120_000 + THREAD_STALE_AFTER_MS + 3000),
      clock: () => NOW_MS + 120_000 + THREAD_STALE_AFTER_MS + 3000,
      store,
      chatFn: async (req) => {
        clearedRequests.push(req);
        return { content: 'Чисто.', toolCalls: [], finishReason: 'stop' };
      },
    });
    expect(clearedRequests[0]!.tools ?? []).toHaveLength(29);
    expect((clearedRequests[0]!.tools ?? []).some((t) => t.name === 'get_settings')).toBe(false);
  });

  it('extractLoadedDomainsFromThread ignores failed, unconfirmed, and invalid domains while preserving chronological order', () => {
    const domains = extractLoadedDomainsFromThread([
      { role: 'user', content: 'Настрой и проверь лекарства' },
      {
        role: 'assistant',
        content: '',
        meta: toolCallsMeta([
          { id: 'c1', name: LOAD_TOOL_DOMAIN_NAME, args: { domain: 'unknown_domain' } },
          { id: 'c2', name: LOAD_TOOL_DOMAIN_NAME, args: { domain: 'config' } },
          { id: 'c3', name: LOAD_TOOL_DOMAIN_NAME, args: { domain: 'trash' } },
          { id: 'c4', name: LOAD_TOOL_DOMAIN_NAME, args: { domain: 'medications' } },
        ]),
      },
      {
        role: 'user',
        content: 'bad',
        meta: observationMeta({ id: 'c1', name: LOAD_TOOL_DOMAIN_NAME, ok: true }),
      },
      {
        role: 'user',
        content: 'failed',
        meta: observationMeta({ id: 'c2', name: LOAD_TOOL_DOMAIN_NAME, ok: false }),
      },
      {
        role: 'user',
        content: 'ok',
        meta: observationMeta({ id: 'c3', name: LOAD_TOOL_DOMAIN_NAME, ok: true }),
      },
      // c4 has no observation -> fail-closed ignore
      { role: 'user', content: 'А теперь аптечка и снова корзина' },
      {
        role: 'assistant',
        content: '',
        meta: toolCallsMeta([
          { id: 'c5', name: LOAD_TOOL_DOMAIN_NAME, args: { domain: 'medications' } },
          { id: 'c6', name: LOAD_TOOL_DOMAIN_NAME, args: { domain: 'trash' } },
        ]),
      },
      {
        role: 'user',
        content: 'ok',
        meta: observationMeta({ id: 'c5', name: LOAD_TOOL_DOMAIN_NAME, ok: true }),
      },
      {
        role: 'user',
        content: 'ok',
        meta: observationMeta({ id: 'c6', name: LOAD_TOOL_DOMAIN_NAME, ok: true }),
      },
    ]);
    expect(domains).toEqual(['trash', 'medications']);
  });

  it('pending confirmation in General for a dynamically loaded destroy tool executes on "да"', async () => {
    const acc = await createAccount(USER, {
      name: 'TempGeneral',
      currency: 'EUR',
      initialBalanceCents: 0,
    });
    const store = createTopicThreadStore(null);

    const turn1 = await runAgent({
      userId: USER,
      threadId: null,
      text: 'Удали счёт TempGeneral',
      now: NOW,
      clock: () => NOW_MS,
      store,
      chatFn: async (req) => {
        if (!(req.tools ?? []).some((t) => t.name === 'delete_account')) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: LOAD_TOOL_DOMAIN_NAME, args: { domain: 'finance' } }],
            finishReason: 'tool_calls',
          };
        }
        return {
          content: '',
          toolCalls: [{ id: 'c2', name: 'delete_account', args: { account_id: acc.id } }],
          finishReason: 'tool_calls',
        };
      },
    });
    expect(turn1.stopReason).toBe('confirm');
    expect(await listAccounts(USER)).toHaveLength(1);

    const turn2 = await runAgent({
      userId: USER,
      threadId: null,
      text: 'да',
      now: NOW,
      clock: () => NOW_MS + 1000,
      store,
      chatFn: async () => ({ content: 'Счёт удалён.', toolCalls: [], finishReason: 'stop' }),
    });
    expect(turn2.steps.some((s) => s.action?.name === 'delete_account' && s.ok)).toBe(true);
    expect(await listAccounts(USER)).toHaveLength(0);
  });
});

describe('Bot/service topic updates guard & triage thread isolation', () => {
  it('silently ignores bot-authored forum_topic_created service messages in handleUpdate and routeMessage', async () => {
    const BOT_ID = 999999;
    const serviceMsg: Message = {
      message_id: 501,
      message_thread_id: 908336,
      is_topic_message: true,
      forum_topic_created: { name: '📥 Инбокс' },
      chat: { id: CHAT, type: 'private' },
      from: { id: BOT_ID, is_bot: true, first_name: 'LifeOS', username: 'lifeos_bot' },
      date: Math.floor(NOW_MS / 1000),
    };

    await handleUpdate(serviceMsg);
    await routeMessage(serviceMsg);

    expect(callsOf('sendMessage')).toHaveLength(0);
    expect(await getUser(BOT_ID)).toBeNull();
  });

  it('silently ignores user-triggered forum service messages without text/media (even if onboardingStep is new)', async () => {
    await updateUser(USER, { onboardingStep: 'new' });
    const events: Message[] = [
      {
        message_id: 502,
        message_thread_id: 908337,
        is_topic_message: true,
        forum_topic_created: { name: '🎯 Фокус' },
        chat: { id: CHAT, type: 'private' },
        from: { id: USER, is_bot: false, first_name: 'Tester' },
        date: Math.floor(NOW_MS / 1000),
      },
      {
        message_id: 503,
        message_thread_id: 908337,
        is_topic_message: true,
        forum_topic_closed: {},
        chat: { id: CHAT, type: 'private' },
        from: { id: USER, is_bot: false, first_name: 'Tester' },
        date: Math.floor(NOW_MS / 1000),
      },
      {
        message_id: 504,
        message_thread_id: 908337,
        is_topic_message: true,
        forum_topic_reopened: {},
        chat: { id: CHAT, type: 'private' },
        from: { id: USER, is_bot: false, first_name: 'Tester' },
        date: Math.floor(NOW_MS / 1000),
      },
      {
        message_id: 505,
        message_thread_id: 908337,
        is_topic_message: true,
        forum_topic_edited: { name: '🎯 Фокус 2' },
        chat: { id: CHAT, type: 'private' },
        from: { id: USER, is_bot: false, first_name: 'Tester' },
        date: Math.floor(NOW_MS / 1000),
      },
      {
        message_id: 506,
        chat: { id: CHAT, type: 'private' },
        general_forum_topic_hidden: {},
        from: { id: USER, is_bot: false, first_name: 'Tester' },
        date: Math.floor(NOW_MS / 1000),
      },
      {
        message_id: 507,
        chat: { id: CHAT, type: 'private' },
        general_forum_topic_unhidden: {},
        from: { id: USER, is_bot: false, first_name: 'Tester' },
        date: Math.floor(NOW_MS / 1000),
      },
    ];

    for (const msg of events) {
      await handleUpdate(msg);
      await routeMessage(msg);
    }

    expect(callsOf('sendMessage')).toHaveLength(0);
  });

  it('silently ignores callback_query from bots in handleUpdate and routeCallback', async () => {
    const BOT_ID = 999999;
    const cb = {
      id: 'cb-bot-1',
      from: { id: BOT_ID, is_bot: true, first_name: 'LifeOS', username: 'lifeos_bot' },
      data: 'triage:inbox',
      message: makeMessage('Инбокс', 908336),
    };

    await handleUpdate(null, { update: { callback_query: cb } });
    await routeCallback(cb);

    expect(callsOf('answerCallbackQuery')).toHaveLength(0);
    expect(callsOf('sendMessage')).toHaveLength(0);
  });

  it('handleTriage inside a topic isolates agent thread in kv instead of General agent_state', async () => {
    await createNote(USER, 'Купить батарейки', { column: 'raw' });

    await handleUpdate(makeMessage('/triage', 777));

    const generalThread = await loadThread(USER);
    const topicThreadRaw = await kvGet(topicThreadKvKey(USER, 777));
    expect(generalThread).toEqual([]);
    expect(topicThreadRaw).toBeTruthy();
    const parsedTopicThread = JSON.parse(topicThreadRaw!);
    expect(Array.isArray(parsedTopicThread)).toBe(true);
    expect(parsedTopicThread.length).toBeGreaterThan(0);
  });
});

describe('Room welcomes, /whatsnew auto-delivery & admin broadcast', () => {
  it('/topics setup and topics:setup callback send localized welcome messages inside each created room', async () => {
    let nextThread = 1001;
    (api as Record<string, unknown>).createForumTopic = vi.fn(async (params: { name: string }) => ({
      message_thread_id: nextThread++,
      name: params.name,
    }));

    await routeMessage(makeMessage('/topics setup'));

    const sent = callsOf('sendMessage');
    const welcomes = sent.filter((c) => typeof c.params.message_thread_id === 'number');
    expect(welcomes).toHaveLength(5);
    expect(welcomes.map((w) => w.params.message_thread_id)).toEqual([1001, 1002, 1003, 1004, 1005]);
    expect(String(welcomes[0]!.params.text)).toContain('Инбокс');
    expect(String(welcomes[4]!.params.text)).toContain('только чтения');

    // Callback topics:setup in another user's chat (English)
    const USER2 = 771002;
    setConfigOverrides({ betaWhitelist: [USER, USER2], adminIds: [USER] });
    await ensureUser(USER2, 'Alice');
    await updateUser(USER2, { language: 'en', onboardingStep: 'completed' });
    resetApi();
    let nextThread2 = 2001;
    (api as Record<string, unknown>).createForumTopic = vi.fn(async (params: { name: string }) => ({
      message_thread_id: nextThread2++,
      name: params.name,
    }));

    await routeCallback({
      id: 'cb-topics-setup',
      from: { id: USER2, first_name: 'Alice', language_code: 'en' },
      data: 'topics:setup',
      message: { message_id: 55, chat: { id: USER2, type: 'private' }, date: 1000, text: 'Final' },
    });

    const sent2 = callsOf('sendMessage');
    const welcomes2 = sent2.filter((c) => typeof c.params.message_thread_id === 'number');
    expect(welcomes2).toHaveLength(5);
    expect(String(welcomes2[4]!.params.text)).toContain('read-only');
  });

  it('/topics setup delivers missing welcomes to pre-existing bound rooms, persists welcomedAt, and /topics welcome resends', async () => {
    // Pre-existing bindings created before welcomedAt existed
    await saveUserPrefs(USER, {
      topics: {
        bindings: {
          inbox: { threadId: 501, name: '📥 Инбокс' },
          focus: { threadId: 502, name: '🎯 Фокус' },
          finance: { threadId: 503, name: '💳 Финансы' },
          diary: { threadId: 504, name: '📓 Дневник' },
          partner: { threadId: 505, name: '🧠 Thought Partner' },
        },
      },
    });

    await routeMessage(makeMessage('/topics setup'));
    const sent = callsOf('sendMessage');
    expect(sent[0]!.params.message_thread_id).toBeUndefined();
    expect(String(sent[0]!.params.text)).toContain('отправил приветственные сообщения в 5 комнат');
    const welcomes = sent.filter((c) => typeof c.params.message_thread_id === 'number');
    expect(welcomes).toHaveLength(5);
    expect(welcomes.map((w) => w.params.message_thread_id)).toEqual([501, 502, 503, 504, 505]);

    const prefsAfter = await loadUserPrefs(USER);
    for (const role of TOPIC_ROLES) {
      expect(prefsAfter.topics?.bindings?.[role]?.welcomedAt).toBeTruthy();
    }

    // Second /topics setup is completely idempotent (0 welcomes)
    resetApi();
    await routeMessage(makeMessage('/topics setup'));
    const sentRepeat = callsOf('sendMessage');
    expect(sentRepeat).toHaveLength(1);
    expect(String(sentRepeat[0]!.params.text)).toContain(t('ru', 'topics.setupAlreadyDone'));

    // Explicit /topics welcome resends welcomes to all bound rooms
    resetApi();
    await routeMessage(makeMessage('/topics welcome'));
    const sentResend = callsOf('sendMessage');
    expect(String(sentResend[0]!.params.text)).toContain('5');
    expect(sentResend.filter((c) => typeof c.params.message_thread_id === 'number')).toHaveLength(5);
  });

  it('deliverRoomWelcomes never falls back to General on 400 thread-not-found and recreates missing topic', async () => {
    await saveUserPrefs(USER, {
      topics: {
        bindings: {
          inbox: { threadId: 601, name: '📥 Инбокс' },
          focus: { threadId: 602, name: '🎯 Фокус', welcomedAt: '2026-12-04T10:00:00.000Z' },
          finance: { threadId: 603, name: '💳 Финансы', welcomedAt: '2026-12-04T10:00:00.000Z' },
          diary: { threadId: 604, name: '📓 Дневник', welcomedAt: '2026-12-04T10:00:00.000Z' },
          partner: { threadId: 605, name: '🧠 Thought Partner', welcomedAt: '2026-12-04T10:00:00.000Z' },
        },
      },
    });

    const defaultSend = api.sendMessage as (params: Record<string, unknown>) => Promise<unknown>;
    (api as Record<string, unknown>).sendMessage = vi.fn(async (params: Record<string, unknown>) => {
      if (params.message_thread_id === 601) {
        throw new BotApiError('sendMessage', 400, 'Bad Request: message thread not found');
      }
      return defaultSend(params);
    });
    (api as Record<string, unknown>).createForumTopic = vi.fn(async (params: { name: string }) => ({
      message_thread_id: 777,
      name: params.name,
    }));

    await routeMessage(makeMessage('/topics setup'));

    const sent = callsOf('sendMessage');
    // Only the summary message goes to General (no welcome leak into General)
    const generalMessages = sent.filter((c) => c.params.message_thread_id === undefined);
    expect(generalMessages).toHaveLength(1);
    expect(String(generalMessages[0]!.params.text)).toContain('отправил приветственные сообщения в 1 комнат');

    const recreatedWelcomes = sent.filter((c) => c.params.message_thread_id === 777);
    expect(recreatedWelcomes).toHaveLength(1);
    expect(String(recreatedWelcomes[0]!.params.text)).toContain('Инбокс');

    const prefsAfter = await loadUserPrefs(USER);
    expect(prefsAfter.topics?.bindings?.inbox?.threadId).toBe(777);
    expect(prefsAfter.topics?.bindings?.inbox?.welcomedAt).toBeTruthy();
  });

  it('/whatsnew displays release card, marks seen, and avoids duplicate auto-show', async () => {
    await db.run('UPDATE users SET created_at = :createdAt WHERE id = :id', {
      createdAt: '2026-11-01T10:00:00.000Z',
      id: USER,
    });

    await routeMessage(makeMessage('/whatsnew'));

    const sent = callsOf('sendMessage');
    expect(sent).toHaveLength(1);
    expect(String(sent[0]!.params.text)).toContain('Что нового');
    expect(await kvGet(whatsNewSeenKey(USER))).toBe(CURRENT_RELEASE_ID);

    resetApi();
    await deliverWhatsNewQuietly(USER, CHAT);
    expect(callsOf('sendMessage')).toHaveLength(0);
  });

  it('deliverWhatsNewQuietly stays silent when autoWhatsNew is disabled, delivers once when enabled, and skips new users', async () => {
    await db.run('UPDATE users SET created_at = :createdAt WHERE id = :id', {
      createdAt: '2026-11-01T10:00:00.000Z',
      id: USER,
    });

    // Disabled by default (quiet public release)
    await deliverWhatsNewQuietly(USER, CHAT);
    expect(callsOf('sendMessage')).toHaveLength(0);

    // Enabled via overlay flag -> delivers once
    setOverlayOverride({
      manifest: { features: { autoWhatsNew: true } },
    } as unknown as OverlayOverride);

    await deliverWhatsNewQuietly(USER, CHAT);
    expect(callsOf('sendMessage')).toHaveLength(1);
    expect(String(callsOf('sendMessage')[0]!.params.text)).toContain('5 комнат');

    resetApi();
    await deliverWhatsNewQuietly(USER, CHAT);
    expect(callsOf('sendMessage')).toHaveLength(0);

    // Fresh / onboarding-new user is skipped even with autoWhatsNew: true
    const NEW_USER = 771003;
    await ensureUser(NEW_USER, 'Newbie');
    await updateUser(NEW_USER, { onboardingStep: 'new' });
    await deliverWhatsNewQuietly(NEW_USER, NEW_USER);
    expect(callsOf('sendMessage')).toHaveLength(0);
  });

  it('/whatsnew broadcast is admin-only, previews eligible count, delivers localized cards, skips seen, and survives 403', async () => {
    const NON_ADMIN = 771010;
    const USER_EN = 771011;
    const USER_BLOCKED = 771012;
    const USER_SEEN = 771013;
    setConfigOverrides({
      betaWhitelist: [USER, NON_ADMIN, USER_EN, USER_BLOCKED, USER_SEEN],
      adminIds: [USER],
    });

    await ensureUser(NON_ADMIN, 'Bob');
    await updateUser(NON_ADMIN, { language: 'ru', onboardingStep: 'completed' });
    await ensureUser(USER_EN, 'Emma');
    await updateUser(USER_EN, { language: 'en', onboardingStep: 'completed' });
    await ensureUser(USER_BLOCKED, 'Blocked');
    await updateUser(USER_BLOCKED, { language: 'ru', onboardingStep: 'completed' });
    await ensureUser(USER_SEEN, 'Seen');
    await updateUser(USER_SEEN, { language: 'ru', onboardingStep: 'completed' });

    // Non-admin is rejected
    await routeMessage({
      ...makeMessage('/whatsnew broadcast'),
      chat: { id: NON_ADMIN, type: 'private' },
      from: { id: NON_ADMIN, first_name: 'Bob', language_code: 'ru' },
    });
    expect(String(callsOf('sendMessage')[0]!.params.text)).toContain('только администратору');

    // Mark USER_SEEN as already seen via /whatsnew
    await routeMessage({
      ...makeMessage('/whatsnew'),
      chat: { id: USER_SEEN, type: 'private' },
      from: { id: USER_SEEN, first_name: 'Seen', language_code: 'ru' },
    });

    resetApi();
    await routeMessage(makeMessage('/whatsnew broadcast'));
    const previewCall = callsOf('sendMessage')[0]!;
    expect(String(previewCall.params.text)).toContain('Получателей: <b>4</b>');

    // Confirm broadcast with one user returning 403
    resetApi();
    const defaultMockSend = api.sendMessage as (params: Record<string, unknown>) => Promise<unknown>;
    (api as Record<string, unknown>).sendMessage = vi.fn(async (params: Record<string, unknown>) => {
      if (params.chat_id === USER_BLOCKED) {
        throw new BotApiError('sendMessage', 403, 'Forbidden: bot was blocked by the user');
      }
      return defaultMockSend(params);
    });

    await routeCallback({
      id: 'cb-broadcast-confirm',
      from: { id: USER, first_name: 'Admin', language_code: 'ru' },
      data: 'whatsnew:broadcast_confirm',
      message: { message_id: 99, chat: { id: CHAT, type: 'private' }, date: 1000, text: 'Preview' },
    });

    const delivered = callsOf('sendMessage');
    const deliveredToEn = delivered.find((c) => c.params.chat_id === USER_EN);
    const deliveredToSeen = delivered.find((c) => c.params.chat_id === USER_SEEN);
    expect(deliveredToEn).toBeDefined();
    expect(String(deliveredToEn!.params.text)).toContain("What's new");
    expect(deliveredToSeen).toBeUndefined();

    const edits = callsOf('editMessageText');
    expect(edits.length).toBeGreaterThan(0);
    const summaryText = String(edits[edits.length - 1]!.params.text);
    expect(summaryText).toContain('Отправлено: <b>3</b>');
    expect(summaryText).toContain('Пропущено (уже видели): <b>1</b>');
    expect(summaryText).toContain('Ошибки доставки: <b>1</b>');
  });
});
