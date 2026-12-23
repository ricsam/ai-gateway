export interface ShutdownOptions {
  /** Take no new connections. Resolves when every client that stayed has its response. */
  stopServer: () => Promise<void>;
  /** The number of model calls that are not settled yet, those of clients that left included. */
  runningCalls: () => number;
  callsFinished: () => Promise<void>;
  /** How long, in milliseconds, clients may take to receive the rest of their responses once every call is settled. */
  deliveryLimit: number;
  exit: (code: number) => void;
}

/**
 * Create the handler of SIGTERM and SIGINT. It ends the process once every model call is read to its end and charged: a
 * call that is cut off can't be charged. How long that may take is up to whoever sent the signal, since Kubernetes and
 * Docker kill the process after their grace period. A second signal ends it at once.
 */
export function createShutdown({ stopServer, runningCalls, callsFinished, deliveryLimit, exit }: ShutdownOptions): (signal: string) => Promise<void> {
  let stopping = false;
  return async (signal) => {
    if (stopping) return exit(1);
    stopping = true;
    const delivered = stopServer();
    const running = runningCalls();
    if (running) {
      console.log(`[serve] ${signal}: finishing ${running} model call${running === 1 ? "" : "s"} before stopping (a second signal stops at once)`);
      await callsFinished();
      console.log("[serve] Every model call is finished; stopping");
    }
    await Promise.race([delivered, Bun.sleep(deliveryLimit)]);
    exit(0);
  };
}
