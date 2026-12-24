CREATE TABLE "vcs_merge_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"node_id" uuid NOT NULL,
	"repo_owner" text NOT NULL,
	"repo_name" text NOT NULL,
	"pr_number" integer NOT NULL,
	"head_sha" text NOT NULL,
	"merge_sha" text,
	"enqueued" boolean NOT NULL,
	"merge_method" text NOT NULL,
	"merge_actor_principal_id" text NOT NULL,
	"authz_path" text NOT NULL,
	"policy_mode" text NOT NULL,
	"gate_outcome" text NOT NULL,
	"work_item_ids" jsonb NOT NULL,
	"work_authors" jsonb NOT NULL,
	"readiness_digests" jsonb NOT NULL,
	"readiness_snapshots" jsonb NOT NULL,
	"candidate_release_checked" text NOT NULL,
	"waived" boolean DEFAULT false NOT NULL,
	"waiver_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "vcs_merge_receipts_node_created_idx" ON "vcs_merge_receipts" USING btree ("node_id","created_at");--> statement-breakpoint
CREATE INDEX "vcs_merge_receipts_repo_pr_idx" ON "vcs_merge_receipts" USING btree ("repo_owner","repo_name","pr_number");