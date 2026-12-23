export function isControllerClosedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /(?:controller|stream).*(?:closed|errored)|(?:closed|errored).*(?:controller|stream)/i.test(error.message);
}

/** The client's side of a streamed answer. */
export interface ClientStream {
  /** The body of the response. */
  readonly body: ReadableStream<Uint8Array>;
  /** Whether the client left before its response ended. */
  readonly left: boolean;
  /** Queue bytes for the client. Without one they are discarded, and the result is false. */
  send(bytes: Uint8Array): boolean;
  /** End the response. */
  close(): void;
  /** Break the response off, so that the client gets an error. */
  fail(error: unknown): void;
}

/**
 * Create the client's side of a streamed answer. It never holds up the provider's side: a slow client has its bytes
 * queued, and one that left has them discarded, so the answer can be read to its end either way. `onLeave` runs once,
 * when the client leaves before its response ended.
 */
export function clientStream(signal: AbortSignal, onLeave: () => void): ClientStream {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let left = false;
  let ended = false;
  const leave = () => {
    if (left || ended) return;
    left = true;
    signal.removeEventListener("abort", leave);
    onLeave();
  };
  /** Do something with the response unless it is over. Bun can close it before it tells that the client left. */
  const attempt = (action: () => void): boolean => {
    if (left || ended) return false;
    try {
      action();
      return true;
    } catch (error) {
      if (!isControllerClosedError(error)) throw error;
      leave();
      return false;
    }
  };
  const end = (action: () => void) => {
    attempt(action);
    ended = true;
    signal.removeEventListener("abort", leave);
  };
  const body = new ReadableStream<Uint8Array>({ start(created) { controller = created; }, cancel: leave });
  if (signal.aborted) leave();
  else signal.addEventListener("abort", leave);
  return {
    body,
    get left() { return left; },
    send: (bytes) => attempt(() => controller.enqueue(bytes)),
    close: () => end(() => controller.close()),
    fail: (error) => end(() => controller.error(error)),
  };
}
