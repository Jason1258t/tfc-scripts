/**
 * HTTP GET для пост-деплой smoke-проверки: возвращает только метаданные ответа.
 * Тело ответа не читается, а отменяется, чтобы большой/медленный файл не держал
 * соединение (и TLS) открытым после проверки статуса. Таймаут действует и на очистку
 * тела; таймер очищается на всех путях.
 */
export async function smokeHttpGet(url, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    const result = {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
    };
    if (response.body) {
      let onAbort;
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(controller.signal.reason);
        if (controller.signal.aborted) onAbort();
        else controller.signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        await Promise.race([Promise.resolve().then(() => response.body.cancel()), aborted]);
        controller.signal.throwIfAborted();
      } catch (error) {
        // If response-body cancellation fails, abort the fetch as a fallback and
        // do not claim a successful smoke check with an unreleased response.
        controller.abort(error);
        throw error;
      } finally {
        controller.signal.removeEventListener('abort', onAbort);
      }
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}
