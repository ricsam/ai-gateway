import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createShutdown, type ShutdownOptions } from "./shutdown";

describe("shutdown", () => {
  let lines: string[];
  let spy: { mockRestore(): void };
  beforeEach(() => { lines = []; spy = spyOn(console, "log").mockImplementation((line: string) => { lines.push(line); }); });
  afterEach(() => spy.mockRestore());

  /** A server with this many running calls, which end when `finish` is called. */
  function server(calls: number, options: Partial<ShutdownOptions> = {}) {
    const exits: number[] = [];
    const { promise, resolve: finish } = Promise.withResolvers<void>();
    let stopped = 0;
    const shutdown = createShutdown({
      stopServer: async () => { stopped++; }, runningCalls: () => calls, callsFinished: () => promise, deliveryLimit: 1_000,
      exit: (code) => { exits.push(code); }, ...options,
    });
    return { shutdown, finish, exits, stopped: () => stopped };
  }

  test("ends at once when no model call is running", async () => {
    const { shutdown, exits, stopped } = server(0);
    await shutdown("SIGTERM");
    expect([exits, stopped(), lines]).toEqual([[0], 1, []]);
  });

  test("takes no new connections, but waits for the running calls", async () => {
    const { shutdown, finish, exits, stopped } = server(2);
    const done = shutdown("SIGTERM");
    await Bun.sleep(5);
    expect([exits, stopped()]).toEqual([[], 1]);
    finish();
    await done;
    expect(exits).toEqual([0]);
    expect(lines).toEqual(["[serve] SIGTERM: finishing 2 model calls before stopping (a second signal stops at once)", "[serve] Every model call is finished; stopping"]);
  });

  test("ends at once on a second signal", async () => {
    const { shutdown, exits } = server(1);
    void shutdown("SIGINT");
    await shutdown("SIGINT");
    expect(exits).toEqual([1]);
  });

  test("doesn't wait forever for a client that doesn't take its response", async () => {
    const { shutdown, exits } = server(0, { stopServer: () => new Promise(() => {}), deliveryLimit: 5 });
    await shutdown("SIGTERM");
    expect(exits).toEqual([0]);
  });
});
