// Fire-once JSON webhook POST with a timeout (X4). The caller decides what to do with failures.

export function createWebhookSender(fetchImpl: typeof fetch, timeoutMs: number): (url: string, payload: unknown) => Promise<void> {
  return async (url, payload) => {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`webhook answered HTTP ${response.status}`);
  };
}
