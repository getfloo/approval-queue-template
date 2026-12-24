import { expect, it, vi } from "vitest";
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

it.skipIf(!local)("isolates requests by consumer and saves only the first decision", async () => {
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
