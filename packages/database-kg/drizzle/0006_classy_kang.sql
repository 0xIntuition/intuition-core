CREATE TABLE "kg"."ipfs_documents" (
	"cid" text PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"codec" text NOT NULL,
	"block" "bytea",
	"byte_length" integer,
	"source_gateway" text,
	"fetched_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"deferrals" integer DEFAULT 0 NOT NULL,
	"last_outcome" text,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claim_token" uuid,
	"claim_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_ipfs_documents_status" CHECK ("kg"."ipfs_documents"."status" IN ('pending', 'resolved', 'unavailable')),
	CONSTRAINT "chk_ipfs_documents_codec" CHECK ("kg"."ipfs_documents"."codec" IN ('raw', 'dag-pb', 'json', 'dag-json')),
	CONSTRAINT "chk_ipfs_documents_resolved" CHECK (("kg"."ipfs_documents"."status" = 'resolved') = ("kg"."ipfs_documents"."block" IS NOT NULL AND "kg"."ipfs_documents"."byte_length" IS NOT NULL AND "kg"."ipfs_documents"."source_gateway" IS NOT NULL AND "kg"."ipfs_documents"."fetched_at" IS NOT NULL)),
	CONSTRAINT "chk_ipfs_documents_byte_length" CHECK ("kg"."ipfs_documents"."block" IS NULL OR "kg"."ipfs_documents"."byte_length" = octet_length("kg"."ipfs_documents"."block")),
	CONSTRAINT "chk_ipfs_documents_claim" CHECK (("kg"."ipfs_documents"."claim_token" IS NULL) = ("kg"."ipfs_documents"."claim_expires_at" IS NULL)),
	CONSTRAINT "chk_ipfs_documents_claim_pending" CHECK ("kg"."ipfs_documents"."claim_token" IS NULL OR "kg"."ipfs_documents"."status" = 'pending')
);
--> statement-breakpoint
CREATE INDEX "idx_ipfs_documents_due" ON "kg"."ipfs_documents" USING btree ("deferrals","next_attempt_at","cid") WHERE "kg"."ipfs_documents"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "idx_nodes_ipfs_unresolved_cid" ON "kg"."nodes" USING btree (("parse_result"->'identifiers'->>'cid')) WHERE "kg"."nodes"."raw_type" = 'ipfs_uri' AND "kg"."nodes"."parse_result"->'ipfs'->>'status' IN ('pending', 'unavailable');