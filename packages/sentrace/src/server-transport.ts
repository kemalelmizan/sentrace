import { getGlobalObject } from "./dsn.ts";
import type { Transport, TransportMakeRequestResponse } from "./types.ts";

export function createServerTransport(endpointUrl: string): Transport {
  const pending = new Set<Promise<unknown>>();

  const send = (envelope: string): Promise<TransportMakeRequestResponse> => {
    const g = getGlobalObject() as { fetch?: typeof fetch };
    const fetchFn = typeof g.fetch === "function" ? g.fetch : undefined;
    if (!fetchFn) {
      return Promise.resolve({ statusCode: 0 });
    }

    const requestPromise = Promise.resolve()
      .then(() =>
        fetchFn(endpointUrl, {
          method: "POST",
          body: envelope,
          headers: {
            "Content-Type": "text/plain;charset=UTF-8"
          }
        })
      )
      .then((res) => ({ statusCode: res.status }))
      .catch((_err) => ({ statusCode: 0 }));

    pending.add(requestPromise);
    void requestPromise.then(
      () => {
        pending.delete(requestPromise);
      },
      () => {
        pending.delete(requestPromise);
      }
    );

    return requestPromise;
  };

  const flush = async (timeout = 2000): Promise<boolean> => {
    if (pending.size === 0) {
      return true;
    }

    const settled = Array.from(pending).map((p) =>
      p.then(
        () => undefined,
        () => undefined
      )
    );
    const allDone = Promise.all(settled).then(() => true);
    if (timeout <= 0) {
      return allDone;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeout);
    });

    const result = await Promise.race([allDone, timedOut]);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    return result;
  };

  return {
    send,
    flush
  };
}
