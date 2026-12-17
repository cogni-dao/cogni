CREATE TABLE "node_workload_selection" (
	"node_id" uuid NOT NULL,
	"env" text NOT NULL,
	"workload" text NOT NULL,
	"selected_attempt_id" uuid,
	"seq" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "node_workload_selection_pkey" PRIMARY KEY("node_id","env","workload")
);
