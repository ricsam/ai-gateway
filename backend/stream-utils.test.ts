import { describe, expect, test } from "bun:test";
import { clientStream } from "./stream-utils";

const bytes = (text: string) => new TextEncoder().encode(text);

function open() {
  const request = new AbortController();
  let leaves = 0;
  const client = clientStream(request.signal, () => { leaves++; });
  return { client, request, leaves: () => leaves };
}

describe("clientStream", () => {
  test("sends to a client that stays, whether it reads or not", async () => {
    const { client, request, leaves } = open();
    for (let i = 0; i < 1000; i++) expect(client.send(bytes("x"))).toBe(true);
    client.close();
    expect(await new Response(client.body).text()).toBe("x".repeat(1000));
    // Bun can report the connection's end after the response's.
    request.abort();
    expect([client.left, leaves()]).toEqual([false, 0]);
  });

  test("discards what comes after the client left, however it leaves", async () => {
    for (const leave of [
      (stream: ReturnType<typeof open>) => { stream.request.abort(); },
      (stream: ReturnType<typeof open>) => stream.client.body.cancel(),
      async (stream: ReturnType<typeof open>) => { await stream.client.body.cancel(); stream.request.abort(); },
    ]) {
      const stream = open();
      expect(stream.client.send(bytes("first"))).toBe(true);
      await leave(stream);
      expect(stream.client.send(bytes("second"))).toBe(false);
      expect([stream.client.left, stream.leaves()]).toEqual([true, 1]);
      stream.client.close();
      stream.client.fail(new Error("late"));
      expect(stream.leaves()).toBe(1);
    }
  });

  test("starts without a client that left before", () => {
    const request = new AbortController();
    request.abort();
    let leaves = 0;
    const client = clientStream(request.signal, () => { leaves++; });
    expect([client.left, client.send(bytes("x")), leaves]).toEqual([true, false, 1]);
  });

  test("breaks the response off with an error", async () => {
    const { client, leaves } = open();
    client.send(bytes("first"));
    client.fail(new Error("broken off"));
    await expect(new Response(client.body).text()).rejects.toThrow("broken off");
    expect([client.send(bytes("second")), leaves()]).toEqual([false, 0]);
  });
});
