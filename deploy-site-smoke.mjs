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
      const aborted = new Promise((resolve) => {
        onAbort = resolve;
        if (controller.signal.aborted) resolve();
        else controller.signal.addEventListener('abort', resolve, { once: true });
      });
      try {
        const outcome = await Promise.race([
          response.body.cancel().then(
            () => 'cancelled',
            () => 'cancelled',
          ),
          aborted.then(() => 'aborted'),
        ]);
        if (outcome === 'aborted') throw controller.signal.reason;
      } finally {
        controller.signal.removeEventListener('abort', onAbort);
      }
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}
