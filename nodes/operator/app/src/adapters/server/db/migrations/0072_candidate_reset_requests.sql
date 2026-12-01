CREATE TABLE "candidate_reset_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor" text NOT NULL,
	"target_sha" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "candidate_reset_requests_target_sha_check" CHECK ("candidate_reset_requests"."target_sha" ~ '^[0-9a-f]{40}$')
);
