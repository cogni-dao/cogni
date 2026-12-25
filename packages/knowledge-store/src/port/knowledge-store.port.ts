// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/operator-knowledge-store/port`
 * Purpose: KnowledgeStorePort — typed capability for versioned domain knowledge.
 * Scope: Port interface + domain-registry types + typed errors. Does not contain implementations, I/O, or framework dependencies.
 * Invariants:
 *   - PORT_BEFORE_BACKEND: All knowledge access goes through this port.
 *   - PACKAGES_NO_ENV, PACKAGES_NO_LIFECYCLE.
 *   - DOMAIN_FK_ENFORCED_AT_WRITE: every write to knowledge verifies `domain` exists.
 *   - CITATION_TARGET_EXISTS_AT_WRITE: addCitation verifies each knowledge endpoint exists.
 *   - EDGE_TYPE_MATCHES_CITED_ENTRY_TYPE: addCitation checks target row entry_type contracts.
 *   - HYPOTHESIS_HAS_EVALUATE_AT: addKnowledge rejects hypothesis rows w/o evaluate_at.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-data-plane, https://node-template.cognidao.org/knowledge/knowledge-domain-management, https://node-template.cognidao.org/knowledge/knowledge-recall-path
 * @public
 */

import type {
  DomainPatch,
  KnowledgeHistoryEntry,
} from "@cogni/shared-knowledge-store";

export {
  DomainNotEmptyError,
  type DomainPatch,
} from "@cogni/shared-knowledge-store";

import type { ActiveGoal } from "../domain/dao-goals.js";
import type { GoverningIndexRow } from "../domain/governing.js";
import type { KnowledgeGraphNode } from "../domain/knowledge-graph.js";
import type {
  Citation,
  CitationType,
  DoltCommit,
  DoltDiffEntry,
  Knowledge,
  NewCitation,
  NewKnowledge,
} from "../domain/schemas.js";

// ---------------------------------------------------------------------------
// Domain registry types
// ---------------------------------------------------------------------------

export interface Domain {
  id: string;
  name: string;
  description: string | null;
  confidencePct: number;
  entryCount: number;
  createdAt: string; // ISO timestamp
}

export interface NewDomain {
  id: string;
  name: string;
  description?: string;
}

/** Direct-edge read model: no knowledge bodies or work-item outcomes. */
export interface CitationLinkSummary {
  id: string;
  citingId: string;
  citedId: string;
  citationType: CitationType;
  context: string | null;
  sourceTitle: string | null;
  targetTitle: string | null;
}

export interface CitationLinkPage {
  links: CitationLinkSummary[];
  nextCursor: string | null;
}

/** A bounded first page of tracked hypotheses and their recorded outcomes. */
export interface WorkEdoPage {
  items: Array<{
    hypothesis: Pick<Knowledge, "id" | "title" | "content" | "kpiBindings">;
    outcomes: Array<{ id: string; title: string; content: string }>;
    truncated: boolean;
  }>;
  truncated: boolean;
}

/**
 * The knowledge write plane is saturated or recovering; the caller may retry.
 *
 * Distinct from a state or validation error: nothing was decided about the
 * request, so replaying it is safe. Routes map this to 503, never 409 — a 409
 * would tell an agent its write was rejected on the merits (bug.5391).
 */
export class KnowledgeBusyError extends Error {
  readonly code = "KNOWLEDGE_BUSY" as const;
  readonly retryable = true as const;

  constructor(message = "Knowledge write plane is busy; retry shortly") {
    super(message);
    this.name = "KnowledgeBusyError";
  }
}

export class DomainNotRegisteredError extends Error {
  readonly domain: string;
  constructor(domain: string) {
    super(`domain '${domain}' not registered`);
    this.name = "DomainNotRegisteredError";
    this.domain = domain;
  }
}

export class DomainAlreadyRegisteredError extends Error {
  readonly domain: string;
  constructor(domain: string) {
    super(`domain '${domain}' already registered`);
    this.name = "DomainAlreadyRegisteredError";
    this.domain = domain;
  }
}

// ---------------------------------------------------------------------------
// Hypothesis-loop typed errors (https://node-template.cognidao.org/knowledge/knowledge-recall-path § Enforcement Points)
// ---------------------------------------------------------------------------

/**
 * Thrown when a hypothesis or goal row is written without `evaluate_at`.
 * Enforces `HYPOTHESIS_HAS_EVALUATE_AT` (goals: their `By:` deadline).
 */
export class HypothesisMissingEvaluateAtError extends Error {
  readonly entryId: string;
  readonly entryType: string;
  constructor(entryId: string, entryType = "hypothesis") {
    super(
      entryType === "goal"
        ? `goal '${entryId}' is missing evaluate_at — goal rows must declare their By: deadline`
        : `hypothesis '${entryId}' is missing evaluate_at — hypothesis rows must declare a resolution date`
    );
    this.name = "HypothesisMissingEvaluateAtError";
    this.entryId = entryId;
    this.entryType = entryType;
  }
}

/**
 * Thrown by `addCitation` when the cited row does not exist.
 * Enforces `CITATION_TARGET_EXISTS_AT_WRITE`.
 */
export class CitationTargetNotFoundError extends Error {
  readonly citedId: string;
  constructor(citedId: string) {
    super(`citation target '${citedId}' not found in knowledge`);
    this.name = "CitationTargetNotFoundError";
    this.citedId = citedId;
  }
}

/**
 * Thrown by `addCitation` when the cited row's `entry_type` does not match
 * the citation_type's contract. `derives_from`/`validates`/`invalidates`
 * require `cited.entry_type === 'hypothesis'`. Enforces
 * `EDGE_TYPE_MATCHES_CITED_ENTRY_TYPE`.
 */
export class CitationTypeMismatchError extends Error {
  readonly citationType: CitationType;
  readonly citedId: string;
  readonly citedEntryType: string;
  readonly expectedEntryType: string;
  constructor(
    citationType: CitationType,
    citedId: string,
    citedEntryType: string,
    expectedEntryType: string
  ) {
    super(
      `citation_type '${citationType}' requires cited entry_type='${expectedEntryType}', but '${citedId}' has entry_type='${citedEntryType}'`
    );
    this.name = "CitationTypeMismatchError";
    this.citationType = citationType;
    this.citedId = citedId;
    this.citedEntryType = citedEntryType;
    this.expectedEntryType = expectedEntryType;
  }
}

/**
 * Thrown by `core__knowledge_write` when an EDO entry_type
 * (`hypothesis`/`decision`/`outcome`) bypasses the atomic tool.
 * Enforces `RAW_WRITE_REJECTS_TYPES`.
 */
export class EdoEntryTypeRequiresAtomicToolError extends Error {
  readonly entryType: string;
  constructor(entryType: string) {
    super(
      `entry_type '${entryType}' must be written via the atomic core__edo_* tool, not core__knowledge_write`
    );
    this.name = "EdoEntryTypeRequiresAtomicToolError";
    this.entryType = entryType;
  }
}

// ---------------------------------------------------------------------------
// Port interface
// ---------------------------------------------------------------------------

/** Scoped row/edge API. It expires when withWrite returns; commit belongs to the adapter. */
export type KnowledgeWriteSession = Omit<
  KnowledgeStorePort,
  "withWrite" | "registerDomain" | "updateDomain" | "deleteDomain" | "commit"
>;

export class KnowledgeWriteOutcomeUnknownError extends Error {
  readonly code = "knowledge_write_outcome_unknown" as const;
  readonly retryable = false;
  constructor(
    readonly operationId: string,
    readonly branch: string,
    readonly commitHash?: string
  ) {
    super(
      `Knowledge write outcome requires inspection; do not replay ${operationId}. Inspect main and ${branch} using the operation receipt.`
    );
    this.name = "KnowledgeWriteOutcomeUnknownError";
  }
  get receipt(): {
    code: string;
    retryable: false;
    lookup: Readonly<Record<string, string | null>>;
  } {
    return {
      code: this.code,
      retryable: false,
      lookup: {
        operationId: this.operationId,
        branch: this.branch,
        commitHash: this.commitHash ?? null,
      },
    };
  }
}

export class KnowledgeWriteScopeRequiredError extends Error {
  constructor() {
    super(
      "Knowledge mutations require withWrite; retain one logical write and its commit in the same scope."
    );
    this.name = "KnowledgeWriteScopeRequiredError";
  }
}

export interface KnowledgeStorePort {
  /** One admitted, isolated logical write; never hold this scope across requests. */
  withWrite<T>(
    input: { operationId: string; message: string },
    run: (write: KnowledgeWriteSession) => Promise<T>
  ): Promise<T>;

  // --- Read ---
  getKnowledge(id: string): Promise<Knowledge | null>;
  /**
   * Rows on one shelf, newest first.
   *
   * `q` is a case-insensitive substring match against `useWhen` ONLY — the
   * retrieval trigger, the field that names the reader's situation. It is the
   * filter `/knowledge/index` needs to answer "which triggers match mine?"
   * without downloading bodies (task.5204). Rows whose `useWhen` is null never
   * match. Full-text over title/content stays `searchKnowledge`; these are two
   * questions, not one endpoint with modes.
   *
   * SCHEMA_REFINED_BY_READ_FILTER: rows whose `entryType` is in
   * `EDO_ENTRY_TYPES` are excluded unless `includeEdo: true` (chains/graph/
   * audit surfaces opt in).
   */
  listKnowledge(
    domain: string,
    opts?: {
      tags?: string[];
      limit?: number;
      q?: string;
      includeEdo?: boolean;
    }
  ): Promise<Knowledge[]>;
  /**
   * Case-insensitive substring match over title + content, newest first.
   * SCHEMA_REFINED_BY_READ_FILTER: `EDO_ENTRY_TYPES` rows are excluded unless
   * `includeEdo: true`.
   */
  searchKnowledge(
    domain: string,
    query: string,
    opts?: { limit?: number; includeEdo?: boolean }
  ): Promise<Knowledge[]>;
  /**
   * The approved DAO goals (ONE_GOAL_LIST): merged `entry_type = 'goal'` rows
   * with id prefix `goal-`, not deprecated, sorted by id. Returns []
   * when none are merged; every active goal, no count cap (NO_GOAL_CAP).
   * Contribution-branch rows are never visible here.
   */
  listActiveGoals(): Promise<ActiveGoal[]>;
  /**
   * The governing index (GOVERNING_SET_DEFINED_ONCE, guidance-routing-design):
   * every merged row across all domains that `selectGoverningIndex` keeps —
   * governing entryType, non-blank useWhen, no inbound `supersedes` edge —
   * sorted by domain then id. Built by its own unpaged query, never from a
   * sampled domain page (INDEX_BUILT_BY_OWN_QUERY). Rows carry routing
   * metadata only, never bodies (INDEX_CARRIES_NO_CONTENT).
   */
  listGoverningIndex(): Promise<GoverningIndexRow[]>;
  /**
   * Every entry projected to the knowledge-graph node shape — id, domain,
   * title, entryType, confidencePct, sourceType; never `content`
   * (INDEX_BUILT_BY_OWN_QUERY, same idiom as `listGoverningIndex`). ONE query,
   * all rows (EDO included, like the graph view), no limit: memory is bounded
   * by node count, not body bytes. Feeds `buildKnowledgeGraph` so the graph SSR
   * never materializes full bodies it discards (bug.5547).
   */
  listKnowledgeGraphNodes(): Promise<KnowledgeGraphNode[]>;
  /** List distinct domain values present in the `knowledge` table (legacy / back-compat). */
  listDomains(): Promise<string[]>;

  // --- Domain registry (DOMAIN_FK_ENFORCED_AT_WRITE) ---
  /** Returns true iff `id` is a row in the `domains` table. */
  domainExists(id: string): Promise<boolean>;
  /** Full `domains` rows + `entry_count` (LEFT JOIN knowledge, single query). */
  listDomainsFull(): Promise<Domain[]>;
  /**
   * Insert a new row in `domains` and auto-commit. Throws
   * `DomainAlreadyRegisteredError` on duplicate id.
   */
  registerDomain(input: NewDomain): Promise<Domain>;
  getDomain(id: string): Promise<Domain | null>;
  updateDomain(id: string, patch: DomainPatch): Promise<Domain>;
  deleteDomain(id: string): Promise<void>;

  // --- Write — rows (root adapters fail closed; use the withWrite scoped handle) ---
  /** Insert or return an identical existing request; differing payload requires explicit update. */
  upsertKnowledge(entry: NewKnowledge): Promise<Knowledge>;
  addKnowledge(entry: NewKnowledge): Promise<Knowledge>;
  updateKnowledge(
    id: string,
    update: Partial<NewKnowledge>
  ): Promise<Knowledge>;
  /**
   * Hard-delete a row. DELETE_IS_CLEAN — dead knowledge leaves the live table;
   * Dolt version history preserves content + commits + contributor chain. The
   * contribution `delete` op is the attributed agent path; this is the raw
   * primitive. Callers must clear inbound citations first (else the DAG dangles).
   */
  deleteKnowledge(id: string): Promise<void>;

  // --- Read — knowledge identity (knowledge-syntropy: CITATION_TARGET_EXISTS_AT_WRITE) ---
  /**
   * Returns `entry_type` if a row with `id` exists in `knowledge`, otherwise
   * null. Single SELECT — collapses the existence check + entry_type fetch
   * that `addCitation` needs into one roundtrip.
   */
  getKnowledgeEntryType(id: string): Promise<string | null>;
  /** Returns true iff `id` is a row in `knowledge`. Convenience wrapper. */
  knowledgeExists(id: string): Promise<boolean>;

  // --- Write — edges (knowledge-syntropy: CITATION_TARGET_EXISTS_AT_WRITE + EDGE_TYPE_MATCHES_CITED_ENTRY_TYPE) ---
  /**
   * Insert a row in `citations`. Adapter MUST verify every knowledge endpoint
   * exists (for knowledge-only edges this is the cited row; for work-item
   * `tracks` edges this is the single non-work endpoint) and its entry_type
   * matches the citation_type contract (EDGE_TYPE_MATCHES_CITED_ENTRY_TYPE).
   * Throws `CitationTargetNotFoundError` or `CitationTypeMismatchError`.
   * Idempotent on the unique (citing_id, cited_id, citation_type) index —
   * duplicate inserts return the existing row, not an error.
   */
  addCitation(edge: NewCitation): Promise<Citation>;

  /** List edges where citing_id = id (outgoing). */
  listCitationsByCitingId(citingId: string): Promise<Citation[]>;
  /** List edges where cited_id = id (incoming). Used by recomputeConfidence. */
  listCitationsByCitedId(citedId: string): Promise<Citation[]>;
  /** Five direct edges per page, with joined titles and an exclusive ID cursor. */
  listCitationLinks(
    endpointId: string,
    after?: string
  ): Promise<CitationLinkPage>;
  /** The hypotheses a work item tracks and their recorded outcomes (bounded first page; the work item's Expectations read). */
  readWorkEdo?(workItemId: string, signal?: AbortSignal): Promise<WorkEdoPage>;
  /**
   * List every citation edge in a single query. Used to assemble the full
   * knowledge graph without an N+1 over entries — the caller filters to edges
   * whose endpoints are both in the node set (see `buildKnowledgeGraph`).
   */
  listAllCitations(): Promise<Citation[]>;

  // --- Doltgres versioning ---
  /** Retired primitive: always fails closed. withWrite owns the single commit. */
  commit(message: string): Promise<string>;
  log(limit?: number): Promise<DoltCommit[]>;
  diff(fromRef: string, toRef: string): Promise<DoltDiffEntry[]>;
  currentCommit(): Promise<string>;
  /** Versions of one entry, newest first, with their change reasons (story.0023). */
  history?(id: string): Promise<KnowledgeHistoryEntry[]>;
}
