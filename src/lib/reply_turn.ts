/**
 * Учёт ответов внутри одного апдейта («хода»).
 *
 * Изолят обрабатывает апдейты последовательно, поэтому ход — это одна
 * обрабатываемая единица: `handleUpdate` открывает его, он же закрывает.
 *
 * Зачем: `LLM_ERROR_TEXT` — не ответ, а извинение за его отсутствие. 13.11 в
 * 10:10 пользователь получил «Не удалось получить ответ от модели…», а сразу
 * за ним — полноценную сводку, которую в том же ходе собрал детерминированный
 * путь (`handlers/router.ts`). Два сообщения об одном запросе, одно из которых
 * врёт: ответ ведь был.
 *
 * Поэтому заглушку сбоя не отправляют сразу, а откладывают до конца хода
 * (`deferReplyNotice`). Если за ход ушёл хоть один настоящий ответ — сводка,
 * задача, заметка, напоминание — отложенная заглушка выбрасывается
 * (`endReplyTurn`). Если ход так и промолчал, её отправляет `flushReplyNotices`
 * в `handlers/router.ts`: пользователь должен знать, что модель не ответила.
 */

/** Отложенная заглушка: чат, текст и (при наличии) ветка, ждущие конца хода. */
export interface DeferredReplyNotice {
  chatId: number;
  text: string;
  threadId?: number | null;
}

let turnOpen = false;
let activeThreadId: number | null = null;
let repliesInTurn = 0;
let notices: DeferredReplyNotice[] = [];

function normalizeThreadId(threadId: number | null | undefined): number | null {
  return typeof threadId === 'number' && Number.isInteger(threadId) && threadId > 0
    ? threadId
    : null;
}

/** Открывает ход: счётчик ответов, ветка и очередь заглушек обновляются. */
export function beginReplyTurn(threadId?: number | null): void {
  turnOpen = true;
  activeThreadId = normalizeThreadId(threadId);
  repliesInTurn = 0;
  notices = [];
}

/** Текущий `message_thread_id` открытого хода (или `null` для General / вне хода). */
export function currentReplyThreadId(): number | null {
  return turnOpen ? activeThreadId : null;
}

/** Открыт ли ход. Вне `handleUpdate` (юнит-тест, эндпоинт) — нет. */
export function isReplyTurnOpen(): boolean {
  return turnOpen;
}

/**
 * Учитывает ушедший ответ. Ход без открытой скобки игнорирует вызов: заглушку
 * в этом случае отправляют сразу, как раньше.
 */
export function noteReply(count = 1): void {
  if (!turnOpen) return;
  if (!Number.isFinite(count) || count <= 0) return;
  repliesInTurn += Math.trunc(count);
}

/**
 * Откладывает заглушку до конца хода.
 *
 * @returns `true` — заглушка отложена; `false` — ход не открыт, отправляйте
 * её сами немедленно (прежнее поведение).
 */
export function deferReplyNotice(
  chatId: number,
  text: string,
  threadId?: number | null,
): boolean {
  if (!turnOpen) return false;
  if (!text.trim()) return false;
  const effectiveThreadId =
    threadId === undefined ? activeThreadId : normalizeThreadId(threadId);
  notices.push(
    effectiveThreadId !== null
      ? { chatId, text, threadId: effectiveThreadId }
      : { chatId, text },
  );
  return true;
}

/**
 * Закрывает ход и возвращает заглушки, которые всё ещё нужны: они уходят
 * только если за ход не было ни одного другого ответа.
 */
export function endReplyTurn(): DeferredReplyNotice[] {
  const pending = turnOpen && repliesInTurn === 0 ? notices : [];
  turnOpen = false;
  activeThreadId = null;
  repliesInTurn = 0;
  notices = [];
  return pending;
}
