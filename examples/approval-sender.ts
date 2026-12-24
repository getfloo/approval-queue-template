// One durable file per app environment and sender. Keep credentials in the
// transport, never in the event. Requires Node 24 and a writable local disk.
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

const purchase = z.object({
  sourceId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  title: z.string().trim().min(1),
  category: z.literal("purchase"),
  justification: z.string().trim().min(1),
  amount: z.number().nonnegative().int(),
}).strict();

const receipt = z.object({
  id: z.uuid(), requestedById: z.string(), requestedVia: z.literal("api"),
  status: z.enum(["pending", "approved", "rejected"]),
  title: z.string(), category: z.literal("purchase"), justification: z.string(), amount: z.number(),
});

export function openSender(file: string, consumer: string) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS outbox (
      consumer TEXT NOT NULL, source_id TEXT NOT NULL, payload TEXT NOT NULL,
      request_id TEXT, status TEXT, PRIMARY KEY(consumer, source_id)
    ) STRICT`);

  function save(event: z.input<typeof purchase>) {
    const fields = purchase.parse(event);
    const payload = JSON.stringify(fields);
    db.prepare(`INSERT INTO outbox (consumer, source_id, payload) VALUES (?, ?, ?)
      ON CONFLICT (consumer, source_id) DO NOTHING`).run(consumer, fields.sourceId, payload);
    if (read(fields.sourceId).payload !== payload) throw Error("Source ID already has a different purchase");
  }

  function read(id: string) {
    const row = db.prepare("SELECT payload, request_id, status FROM outbox WHERE consumer=? AND source_id=?")
      .get(consumer, id);
    if (!row || typeof row.payload !== "string") throw Error("Unknown purchase");
    return { payload: row.payload, requestId: row.request_id, status: row.status };
  }

  async function send(id: string, post: (payload: string) => Promise<Response>) {
    const row = read(id);
    if (row.requestId) return row;
    return reconcile(id, await post(row.payload));
  }

  async function reconcile(id: string, response: Response) {
    const row = read(id);
    if (response.status !== 200 && response.status !== 201) {
      throw Error(`Check submission before retrying (HTTP ${response.status})`);
    }
    const saved = receipt.parse((await response.json()).request);
    const original = purchase.parse(JSON.parse(row.payload));
    if (saved.requestedById !== consumer || saved.title !== original.title ||
      saved.justification !== original.justification || saved.amount !== original.amount) {
      throw Error("Response does not match purchase");
    }
    // A delayed pending reply cannot replace a decision learned by a retry.
    db.prepare(`UPDATE outbox SET request_id=?, status=?
      WHERE consumer=? AND source_id=? AND (request_id IS NULL OR request_id=?)
        AND (status IS NULL OR status='pending')`).run(saved.id, saved.status, consumer, id, saved.id);
    const current = read(id);
    if (current.requestId !== saved.id) throw Error("Conflicting request ID");
    return current;
  }

  return {
    save, read, send, reconcile, close: () => db.close(),
    unsent: () => db.prepare("SELECT source_id FROM outbox WHERE consumer=? AND request_id IS NULL")
      .all(consumer).map(row => String(row.source_id)),
  };
}
