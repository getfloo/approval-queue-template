CREATE TABLE "request_receipts" (
	"via" text NOT NULL,
	"actor_id" text NOT NULL,
	"source_id" text NOT NULL,
	"input_hash" text NOT NULL,
	"request_id" uuid NOT NULL,
	CONSTRAINT "request_receipts_via_actor_id_source_id_pk" PRIMARY KEY("via","actor_id","source_id")
);
--> statement-breakpoint
ALTER TABLE "request_receipts" ADD CONSTRAINT "request_receipts_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "requests"("id") ON DELETE no action ON UPDATE no action;