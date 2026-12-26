import { readFileSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { decide as reviewForm, submitRequest } from "@/app/actions";
import { getIdentity } from "@/lib/identity";
import { getRequest, listRequests } from "@/lib/requests";
import { GET, POST } from "@/app/api/requests/route";
import { POST as decide } from "@/app/api/requests/[id]/decision/route";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn(() => { throw new Error("redirect"); }) }));

// Simulate verified gateway identity inside the handler. No HTTP server or keys.
function request(id: string, body?: object, reviewer = false) {
  return new Request("http://localhost/api/requests", {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      "X-Floo-Auth-Method": "api_key",
      "X-Floo-Api-Consumer-Id": id,
      "X-Floo-Api-Key-Id": "fixture-" + id,
      "X-Floo-Api-Key-Scopes": reviewer ? "api,approvals.decide" : "api",
    },
    body: JSON.stringify(body),
  });
}

const local = process.env.DATABASE_URL === "postgres:///postgres" &&
  /^\/tmp\/floo-check\.[a-zA-Z0-9]{8}$/.test(process.env.PGHOST ?? "");

const restarted = process.env.FIXTURE_PHASE === "restarted";

it.skipIf(!local || restarted)("isolates requests by consumer and saves only the first decision", async () => {
  const response = await POST(request("sales", {
    title: "Packing supplies", category: "purchase", justification: "Restock tape", amount: 25,
  }));
  expect(response.status).toBe(201);
  const { request: saved } = await response.json();
  expect(saved.status).toBe("pending");
  const context = { params: Promise.resolve({ id: saved.id }) };
  const approve = { decision: "approved", comment: "In budget" };
  expect((await (await GET(request("other"))).json()).requests).toEqual([]);
  expect((await decide(request("sales", approve), context)).status).toBe(403);

  const results = await Promise.all(["finance-a", "finance-b"].map(id =>
    decide(request(id, approve, true), context)));
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  const winner = results[0].status === 200 ? "finance-a" : "finance-b";
  const history = await (await GET(request("sales"))).json();
  expect(history.requests).toMatchObject([{
    id: saved.id, status: "approved", decidedById: winner, decisionComment: "In budget",
  }]);
});

it.skipIf(!local || restarted)("recovers a lost response across key rotation without granting decision rights", async () => {
  const body = {
    sourceId: "po-417", title: "Boxes", category: "purchase", justification: "Shipping", amount: 35,
  };
  // Discard the response after the handler commits. Read independently as the same consumer.
  await POST(request("warehouse", body));
  const list = async () => (await (await GET(request("warehouse"))).json()).requests;
  const [original] = await list();
  const person = { kind: "user" as const, id: "warehouse", role: "member", name: "Pat", email: "pat@example.test" };
  expect(await getRequest(person, original.id)).toBeNull();
  expect(await listRequests(person)).toEqual([]);
  const rotated = () => {
    const retry = request("warehouse", body);
    retry.headers.set("X-Floo-Api-Key-Id", "replacement");
    return retry;
  };
  const response = await POST(rotated());
  expect(await list()).toHaveLength(1);
  expect(response.status).toBe(200);
  expect((await response.json()).request.id).toBe(original.id);
  const changed = await POST(request("warehouse", { ...body, amount: 36 }));
  expect(changed.status).toBe(409);
  expect(await list()).toEqual([original]);

  const context = { params: Promise.resolve({ id: original.id }) };
  const decision = { decision: "approved", comment: "Reviewed" };
  expect((await decide(request("warehouse", decision), context)).status).toBe(403);
  expect((await decide(request("finance", decision, true), context)).status).toBe(200);
  const again = await POST(rotated());
  expect(again.status).toBe(200);
  expect((await again.json()).request).toMatchObject({ id: original.id, status: "approved" });

  const race = await Promise.all([POST(request("branch", body)), POST(request("branch", body))]);
  expect(race.map(r => r.status).sort()).toEqual([200, 201]);
  const rows = await Promise.all(race.map(async r => (await r.json()).request));
  expect(rows[0].id).not.toBe(original.id);
  expect(rows[0]).toEqual(rows[1]);
  expect(rows[0]).toMatchObject({ status: "pending", requestedById: "branch" });
  expect((await (await GET(request("branch"))).json()).requests).toHaveLength(1);
});

it.skipIf(!local || !restarted)("returns the saved decision from a new process after restarting Postgres", async () => {
  const retry = await POST(request("warehouse", {
    justification: "Shipping", amount: 35, category: "purchase", title: "Boxes", sourceId: "po-417",
  }));
  expect(retry.status).toBe(200);
  const { request: saved } = await retry.json();
  expect(saved).toMatchObject({ status: "approved", decisionComment: "Reviewed" });
  const history = await (await GET(request("warehouse"))).json();
  expect(history.requests).toEqual([saved]);
});

// First sender process. The test transport holds the delayed reply outside the
// sender. The sender exits without an acknowledgement. Its only state is SQLite.
it.skipIf(!local || restarted)("persists the purchase before the first attempt", async () => {
  const { openSender } = await import("../examples/approval-sender");
  const sender = openSender(`${process.env.FIXTURE_DIR}/outbox.sqlite`, "dispatch");
  try {
    const event = {
      sourceId: "dispatch-9", category: "purchase" as const, title: "Labels", amount: 12, justification: "Shipping",
    };
    sender.save(event);
    expect(() => sender.save({ ...event, amount: 13 })).toThrow("different purchase");
    await expect(sender.send(event.sourceId, async payload => {
      const reply = await POST(request("dispatch", JSON.parse(payload)));
      expect(reply.status).toBe(201);
      const pending = await reply.json();
      writeFileSync(`${process.env.FIXTURE_DIR}/late.json`, JSON.stringify(pending));
      const decision = await decide(request("finance", { decision: "approved" }, true), {
        params: Promise.resolve({ id: pending.request.id }),
      });
      expect(decision.status).toBe(200);
      throw Error("Reply lost");
    })).rejects.toThrow("Reply lost");
    expect(sender.unsent()).toEqual(["dispatch-9"]);
  } finally {
    sender.close();
  }
});

it.skipIf(!local || !restarted)("reconciles the original purchase after both processes restart", async () => {
  const { openSender } = await import("../examples/approval-sender");
  const file = `${process.env.FIXTURE_DIR}/outbox.sqlite`;
  const other = openSender(file, "other-sender");
  expect(other.unsent()).toEqual([]);
  other.close();
  const sender = openSender(file, "dispatch");
  try {
    const [id] = sender.unsent();
    expect(id).toBe("dispatch-9");
    await expect(sender.send(id, async () => new Response(null, { status: 409 }))).rejects.toThrow("409");
    expect(sender.unsent()).toEqual([id]);
    const result = await sender.send(id, async payload => {
      const response = await POST(request("dispatch", JSON.parse(payload)));
      expect(response.status).toBe(200);
      return response;
    });
    expect(result.status).toBe("approved");
    const late = readFileSync(`${process.env.FIXTURE_DIR}/late.json`, "utf8");
    expect(await sender.reconcile(id, new Response(late, { status: 201 }))).toEqual(result);
    const mismatched = JSON.parse(late).request;
    await expect(sender.reconcile(id, Response.json({
      request: { ...mismatched, requestedById: "other-sender" },
    }))).rejects.toThrow("does not match");
    await expect(sender.reconcile(id, Response.json({
      request: { ...mismatched, id: crypto.randomUUID() },
    }))).rejects.toThrow("Conflicting request ID");
    expect(sender.unsent()).toEqual([]);
    expect(await sender.send(id, async () => { throw Error("Already acknowledged"); })).toEqual(result);
    const history = await (await GET(request("dispatch"))).json();
    expect(history.requests).toMatchObject([{ id: result.requestId, status: "approved" }]);
  } finally {
    sender.close();
  }
});

// Model a signed-in page request at the server action boundary.
function asUser(id: string, role: "member" | "admin") {
  const session = new Headers({
    "X-Floo-Auth-Method": "session",
    "X-Floo-User-Id": id,
    "X-Floo-User-Email": id + "@example.invalid",
    "X-Floo-User-Role": role,
  });
  vi.mocked(headers).mockResolvedValue(session as Awaited<ReturnType<typeof headers>>);
  return getIdentity();
}

it.skipIf(!local || restarted)("keeps a half-day request private and accepts one admin decision", async () => {
  const employee = await asUser("alex", "member");
  const leave = new FormData();
  leave.set("title", "Friday afternoon off");
  leave.set("category", "time_off");
  leave.set("justification", "Casey covers the desk.");
  leave.set("amount", "0.5");
  await expect(submitRequest({}, leave)).rejects.toThrow("redirect");
  const requests = await listRequests(employee);
  expect(requests).toHaveLength(1);
  const [saved] = requests;
  expect(saved).toMatchObject({ category: "time_off", amount: 0.5, status: "pending" });
  expect(redirect).toHaveBeenCalledWith("/requests/" + saved.id);

  const decision = new FormData();
  decision.set("decision", "approved");
  decision.set("comment", "Coverage confirmed.");
  expect(await reviewForm(saved.id, {}, decision)).toEqual({ error: "Only admins can approve or reject requests." });
  const peer = await asUser("casey", "member");
  expect(await getRequest(peer, saved.id)).toBeNull();
  expect(await listRequests(peer)).toEqual([]);

  const admin = await asUser("lee", "admin");
  expect(await getRequest(admin, saved.id)).toMatchObject({ status: "pending" });
  expect(await reviewForm(saved.id, {}, decision)).toEqual({});
  decision.set("decision", "rejected");
  decision.set("comment", "Late change");
  expect(await reviewForm(saved.id, {}, decision)).toEqual({ error: "Someone already approved this request." });
});

it.skipIf(!local || !restarted)("reopens the original time-off decision after restart", async () => {
  const employee = await asUser("alex", "member");
  expect(await listRequests(employee)).toMatchObject([{
    title: "Friday afternoon off", category: "time_off", amount: 0.5,
    status: "approved", decidedById: "lee", decidedVia: "app",
    decisionComment: "Coverage confirmed.", decidedAt: expect.any(Date),
  }]);
});
