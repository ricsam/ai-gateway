import { describe, expect, test } from "bun:test";
import { callLimit, callsFinished, runningCalls, trackCall } from "./provider-calls";

describe("running provider calls", () => {
  test("count until they settle, and pass their outcome on", async () => {
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<never>();
    const before = runningCalls();
    const tracked = [trackCall(first.promise), trackCall(second.promise)] as const;
    expect(runningCalls()).toBe(before + 2);
    first.resolve("answer");
    expect(await tracked[0]).toBe("answer");
    expect(runningCalls()).toBe(before + 1);
    second.reject(new Error("broken off"));
    await expect(tracked[1]).rejects.toThrow("broken off");
    expect(runningCalls()).toBe(before);
  });

  test("callsFinished waits for all of them, also for one that starts while it waits", async () => {
    const order: string[] = [];
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    void trackCall(first.promise);
    const finished = callsFinished().then(() => order.push("finished"));
    void trackCall(second.promise);
    first.resolve();
    await Bun.sleep(1);
    order.push("second ends");
    second.resolve();
    await finished;
    expect(order).toEqual(["second ends", "finished"]);
    await callsFinished();
  });

  test("the limit is not struck by a client", () => {
    expect(callLimit().aborted).toBe(false);
  });
});
