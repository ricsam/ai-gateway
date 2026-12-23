/**
 * The calls to model providers that are running.
 *
 * Bedrock reports what an answer used only when it is complete. So the gateway
 * sees its calls through and charges the reported usage, also when the client
 * has left. The server waits for all running calls before it stops
 * (scripts/serve.ts).
 */
const running = new Set<Promise<unknown>>();

/** Register a call as running until its answer is read and settled. */
export function trackCall<T>(call: Promise<T>): Promise<T> {
  running.add(call);
  const forget = () => { running.delete(call); };
  call.then(forget, forget);
  return call;
}

export function runningCalls(): number {
  return running.size;
}

/** Resolves when no call is running, those that start in the meantime included. */
export async function callsFinished(): Promise<void> {
  while (running.size) await Promise.allSettled(running);
}

/**
 * Amazon Bedrock ends a call to Claude or Nova after 60 minutes:
 * https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-anthropic-claude-messages.html
 * A call that runs for longer has lost its connection without noticing, and would never end.
 */
const CALL_LIMIT = 65 * 60_000;

/** The signal that ends a call which can't end by itself any more. */
export function callLimit(): AbortSignal {
  return AbortSignal.timeout(CALL_LIMIT);
}
