import { expect, it, vi } from "vitest";
import { getRequest, listRequests } from "@/lib/requests";
import { GET, POST } from "@/app/api/requests/route";
import { POST as decide } from "@/app/api/requests/[id]/decision/route";

vi.mock("server-only", () => ({}));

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
