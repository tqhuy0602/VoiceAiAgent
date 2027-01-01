import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { demoBoard } from "../src/board/demo.ts";
import { boardHandler } from "../src/board/server.ts";

async function setup(t: TestContext) {
  const store = demoBoard();
  const server = createServer(boardHandler(store, true)).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/board`;
  const advance = (id: number, stage: string) => fetch(`${url}/orders/${id}/${stage}`, {
    method: "POST", headers: { "X-Board-Action": "advance" },
  });
  return { url, advance, store };
}

test("board serves the UI and both feeds without caching guest data", async t => {
  const { url } = await setup(t);
  for (const path of ["", "/app.js", "/style.css"]) {
    assert.equal((await fetch(url + path)).status, 200);
  }
  const response = await fetch(url + "/data");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const data = await response.json() as { demo: boolean; orders: unknown[]; bookings: unknown[] };
  assert.equal(data.demo, true);
  assert.ok(data.orders.length && data.bookings.length);
  assert.equal((await fetch(url + "/.env")).status, 404);
  assert.equal((await fetch(url + "/data", { headers: { Origin: "https://example.com" } })).status, 403);
  assert.equal((await fetch(url + "/orders/1048/received", { method: "POST" })).status, 403);
});

test("kitchen rejects stale, canceled and invalid transitions", async t => {
  const { advance, store } = await setup(t);
  const responses = await Promise.all([advance(1048, "received"), advance(1048, "received")]);
  assert.deepEqual(responses.map(r => r.status).sort(), [204, 409]);
  assert.equal((await advance(1048, "preparing")).status, 204);
  assert.equal((await advance(1048, "delivered")).status, 404);
  assert.equal((await advance(1044, "received")).status, 409);
  assert.equal((await store.snapshot()).orders.find(o => o.id === 1048)?.status, "delivered");
});
