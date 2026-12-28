// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/operator-knowledge-store/tests/contribution-adapter`
 * Purpose: Focused unit coverage for Doltgres contribution adapter revision selection and metadata ordering.
 * Scope: Uses fake postgres.js clients; does not connect to Doltgres.
 * Invariants: CONTRIBUTION_DIFF_ANCHORED_TO_BASE, CONTRIBUTION_METADATA_BEFORE_BRANCH_DELETE.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-branch-design, packages/knowledge-store/src/adapters/doltgres/contribution-adapter.ts
 * @internal
 */

import type { ReservedSql, Sql } from "postgres";
import { describe, expect, it } from "vitest";

import { DoltgresKnowledgeContributionAdapter } from "../src/adapters/doltgres/contribution-adapter.js";
import {
  KnowledgeContributionEditSchema,
  type Principal,
} from "../src/domain/contribution-schemas.js";
import {
  CitationTargetNotFoundError,
  HypothesisMissingEvaluateAtError,
  KnowledgeWriteOutcomeUnknownError,
} from "../src/port/knowledge-store.port.js";

const record = {
  id: "contrib-agent-1-abc123",
  branch: "contrib/agent-1-abc123",
  base_commit: "base123",
  head_commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  commit_count: 3,
  state: "open",
  principal_kind: "agent",
  principal_id: "agent-1",
  message: "branch edit",
  merged_commit: null,
  closed_reason: null,
  idempotency_key: null,
  created_at: new Date("2026-05-19T00:00:00.000Z"),
  resolved_at: null,
  resolved_by: null,
} satisfies Record<string, unknown>;

const reviewer: Principal = {
  id: "user-1",
  kind: "user",
  role: "admin",
};

// Stateful native metadata fixture: identity, private branch ownership and clean
// reconciliation are observed rather than bypassing the released executor.
class NativeState {
  active = "main";
  dirty = false;
  observe(query: string): Record<string, unknown>[] | undefined {
    if (query.includes("current_database()"))
      return [{ dolt_writer_database: "knowledge_test" }];
    if (query.includes("active_branch()"))
      return [{ branch_name: this.active }];
    if (query.includes("dolt_checkout(")) {
      const args = [...query.matchAll(/'([^']*)'/g)].map((m) => m[1]);
      this.active = args[0] === "-b" ? (args[1] ?? "") : (args[0] ?? "");
      return [{ dolt_checkout: 0 }];
    }
    if (query.includes("dolt.merge_status")) return [{ is_merging: false }];
    if (query.includes("AS commit_hash"))
      return [{ commit_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }];
    if (query.includes("dolt_merge_base"))
      return [{ merge_base: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }];
    if (query.startsWith("SELECT hash, fast_forward"))
      return [{ hash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", conflicts: 0 }];
    if (query.includes("FROM dolt.status"))
      return this.dirty ? [{ table_name: "knowledge_contributions" }] : [];
    if (/^(INSERT|UPDATE|DELETE)/.test(query)) this.dirty = true;
    if (/^(INSERT INTO|UPDATE) knowledge_contribution/.test(query)) {
      if (!this.active.startsWith("dolt-op/"))
        throw new Error("Metadata DML escaped private operation branch");
      this.dirty = true;
    }
    if (query.includes("dolt_commit") || query.includes("dolt_reset"))
      this.dirty = false;
    return undefined;
  }
}

class FakeReservedSql {
  private readonly native = new NativeState();
  readonly queries: string[] = [];

  constructor(private readonly hasUseWhen = true) {}

  async unsafe(
    query: string
  ): Promise<Record<string, unknown>[] & { count?: number }> {
    this.queries.push(query);
    const native = this.native.observe(query);
    if (native !== undefined) return native;
    // Admission control takes a session advisory lock before any branch work
    // (bug.5391); a fake that cannot answer it would fail every write as busy.
    if (query.includes("pg_try_advisory_lock"))
      return [{ pg_try_advisory_lock: true }];
    if (query.includes("pg_advisory_unlock"))
      return [{ pg_advisory_unlock: true }];
    if (query.includes("dolt_hashof")) {
      return [{ dolt_hashof: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }];
    }
    if (query.includes("dolt_commit")) {
      return [{ dolt_commit: ["{bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb}"] }];
    }
    if (query.includes("FROM domains")) {
      return [{ "?column?": 1 }];
    }
    if (
      query.includes("information_schema.columns") &&
      query.includes("'use_when'")
    ) {
      return this.hasUseWhen ? [{ "?column?": 1 }] : [];
    }
    if (query.includes("dolt_merge")) {
      return [{ dolt_merge: ["cccccccccccccccccccccccccccccccc"] }];
    }
    if (query.includes("UPDATE knowledge_contributions")) {
      const rows: Record<string, unknown>[] & { count?: number } = [];
      rows.count = 1;
      return rows;
    }
    if (query.includes("FROM knowledge_contributions")) {
      return [record];
    }
    // cite-path lookups: both endpoints resolve, no incoming edges yet.
    if (query.includes("SELECT 1 FROM knowledge WHERE id")) {
      return [{ "?column?": 1 }];
    }
    if (query.includes("entry_type FROM knowledge")) {
      return [{ entry_type: "finding" }];
    }
    if (
      query.includes("source_type, entry_type, confidence_pct FROM knowledge")
    ) {
      return [
        { source_type: "external", entry_type: "finding", confidence_pct: 30 },
      ];
    }
    if (query.includes("citation_type FROM citations")) {
      return [];
    }
    if (query.includes("FROM knowledge_contribution_commits")) {
      return [
        {
          contribution_id: "contrib-agent-1-abc123",
          seq: 4,
          commit_hash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          principal_kind: "agent",
          principal_id: "agent-1",
          auth_source: "bearer",
          message: "append",
          edit_count: 1,
          source_ref: "contribution:contrib-agent-1-abc123:4",
          created_at: new Date("2026-05-19T00:00:00.000Z"),
        },
      ];
    }
    return [];
  }

  release(): void {
    this.queries.push("release");
  }
}

class FakeSql {
  readonly queries: string[] = [];
  readonly conn: FakeReservedSql;

  constructor(
    private readonly contributionRecord: Record<string, unknown> = record,
    hasUseWhen = true
  ) {
    this.conn = new FakeReservedSql(hasUseWhen);
  }

  async unsafe(query: string): Promise<Record<string, unknown>[]> {
    this.queries.push(query);
    if (query.includes("FROM knowledge_contributions")) {
      return [this.contributionRecord];
    }
    if (query.includes("dolt_diff")) {
      return [];
    }
    return [];
  }

  async reserve(): Promise<ReservedSql> {
    return this.conn as unknown as ReservedSql;
  }
}

// Injects specific dolt_diff rows per table so diff() output can be asserted.
class FakeDiffSql {
  readonly queries: string[] = [];
  readonly conn = new FakeReservedSql();

  constructor(
    private readonly knowledgeRows: Record<string, unknown>[],
    private readonly citationRows: Record<string, unknown>[]
  ) {}

  async unsafe(query: string): Promise<Record<string, unknown>[]> {
    this.queries.push(query);
    if (query.includes("FROM knowledge_contributions")) return [record];
    if (query.includes("dolt_diff") && query.includes("'citations'"))
      return this.citationRows;
    if (query.includes("dolt_diff")) return this.knowledgeRows;
    return [];
  }

  async reserve(): Promise<ReservedSql> {
    return this.conn as unknown as ReservedSql;
  }
}

// A ReservedSql whose dolt_merge() returns the full Doltgres
// (hash, fast_forward, conflicts, message) record — the real shape a merge of a
// non-trivial branch produces — parameterized so tests can drive both a clean
// merge and a conflicted one. Abort returns its own benign record.
class FakeMergeReservedSql {
  private readonly native = new NativeState();
  readonly queries: string[] = [];

  constructor(
    private readonly mergeRow: unknown[],
    // When set, the branch merge THROWS this raw message (Doltgres @autocommit
    // rollback behaviour) instead of returning a row — the real prod path.
    private readonly throwOnMerge?: string
  ) {}

  async unsafe(
    query: string
  ): Promise<Record<string, unknown>[] & { count?: number }> {
    this.queries.push(query);
    const native = this.native.observe(query);
    if (native !== undefined) return native;
    // Admission control takes a session advisory lock before any branch work
    // (bug.5391); a fake that cannot answer it would fail every write as busy.
    if (query.includes("pg_try_advisory_lock"))
      return [{ pg_try_advisory_lock: true }];
    if (query.includes("pg_advisory_unlock"))
      return [{ pg_advisory_unlock: true }];
    if (query.includes("dolt_merge('--abort')")) {
      return [{ dolt_merge: ["", "0", "0", "aborted"] }];
    }
    if (query.includes("dolt_merge(")) {
      if (this.throwOnMerge) throw new Error(this.throwOnMerge);
      return [{ dolt_merge: this.mergeRow }];
    }
    if (query.includes("dolt_commit")) {
      return [{ dolt_commit: ["{bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb}"] }];
    }
    if (query.includes("UPDATE knowledge_contributions")) {
      const rows: Record<string, unknown>[] & { count?: number } = [];
      rows.count = 1;
      return rows;
    }
    if (query.includes("FROM knowledge_contributions")) return [record];
    return [];
  }

  release(): void {
    this.queries.push("release");
  }
}

class FakeMergeSql {
  readonly queries: string[] = [];

  constructor(readonly conn: FakeMergeReservedSql) {}

  async unsafe(query: string): Promise<Record<string, unknown>[]> {
    this.queries.push(query);
    if (query.includes("FROM knowledge_contributions")) {
      return [record];
    }
    return [];
  }

  async reserve(): Promise<ReservedSql> {
    return this.conn as unknown as ReservedSql;
  }
}

function independentWriter(fake: {
  unsafe(query: string): Promise<Record<string, unknown>[]>;
  reserve(): Promise<ReservedSql>;
}): Sql {
  return {
    unsafe: fake.unsafe.bind(fake),
    reserve: fake.reserve.bind(fake),
    end: async () => undefined,
  } as unknown as Sql;
}

function adapterFor(
  fake: FakeSql | FakeDiffSql | FakeMergeSql
): DoltgresKnowledgeContributionAdapter {
  return new DoltgresKnowledgeContributionAdapter({
    sql: fake as unknown as Sql,
    branchSql: independentWriter(fake),
  });
}

describe("DoltgresKnowledgeContributionAdapter", () => {
  it("anchors contribution diff to the recorded base and head commits", async () => {
    const fake = new FakeSql();

    await adapterFor(fake).diff("contrib-agent-1-abc123");

    expect(
      fake.queries.some((q) =>
        q.includes(
          "dolt_diff('base123', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'knowledge')"
        )
      )
    ).toBe(true);
  });

  it("uses base commit as both sides for diff when no branch commit exists", async () => {
    const fake = new FakeSql({ ...record, head_commit: null, commit_count: 0 });

    await adapterFor(fake).diff("contrib-agent-1-abc123");

    expect(
      fake.queries.some((q) =>
        q.includes("dolt_diff('base123', 'base123', 'knowledge')")
      )
    ).toBe(true);
  });

  it("surfaces a bindings-only goal edit so the node-admin gate sees it (story.0021)", async () => {
    const row = {
      diff_type: "modified",
      from_id: "goal-x",
      to_id: "goal-x",
      from_title: "Goal: x",
      to_title: "Goal: x",
      from_content: "body",
      to_content: "body",
      from_entry_type: "goal",
      to_entry_type: "goal",
      from_domain: "strategy",
      to_domain: "strategy",
      from_kpi_bindings: JSON.stringify([
        {
          metricId: "a",
          comparator: "gte",
          target: { value: 1, unit: "items" },
        },
      ]),
      to_kpi_bindings: JSON.stringify([
        {
          metricId: "a",
          comparator: "gte",
          target: { value: 5, unit: "items" },
        },
      ]),
    };
    const entries = await adapterFor(new FakeDiffSql([row], [])).diff(
      "contrib-agent-1-abc123"
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      changeType: "modified",
      rowId: "goal-x",
    });
    // Identical bindings stay a phantom and are suppressed.
    const same = { ...row, to_kpi_bindings: row.from_kpi_bindings };
    expect(
      await adapterFor(new FakeDiffSql([same], [])).diff(
        "contrib-agent-1-abc123"
      )
    ).toHaveLength(0);
  });

  it("surfaces citation adds as links and suppresses phantom modified (bug.5004)", async () => {
    // knowledge diff returns a `modified` row whose DISPLAYED fields are identical
    // (a citation confidence-recompute side-effect); citations diff returns one add.
    const fake = new FakeDiffSql(
      [
        {
          diff_type: "modified",
          from_id: "operator-agent-orientation",
          to_id: "operator-agent-orientation",
          from_title: "orientation",
          to_title: "orientation",
          from_content: "body",
          to_content: "body",
          from_entry_type: "reference",
          to_entry_type: "reference",
          from_domain: "operator",
          to_domain: "operator",
        },
      ],
      [
        {
          diff_type: "added",
          to_id: "cit-1",
          to_citing_id: "operator-node-catalog",
          to_cited_id: "operator-agent-orientation",
          to_citation_type: "extends",
        },
      ]
    );

    const entries = await adapterFor(fake).diff("contrib-agent-1-abc123");

    // the phantom `modified` on the cited entry is dropped; only the link remains
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      changeType: "citation_added",
      after: {
        citingId: "operator-node-catalog",
        citedId: "operator-agent-orientation",
        citationType: "extends",
      },
    });
    // and the citations table is actually diffed
    expect(
      fake.queries.some((q) =>
        q.includes(
          "dolt_diff('base123', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'citations')"
        )
      )
    ).toBe(true);
  });

  it("normalizes persisted brace-wrapped refs before building diff refs", async () => {
    const fake = new FakeSql({
      ...record,
      base_commit: "{base123}",
      head_commit: "{aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa}",
    });

    await adapterFor(fake).diff("contrib-agent-1-abc123");

    expect(
      fake.queries.some((q) =>
        q.includes(
          "dolt_diff('base123', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'knowledge')"
        )
      )
    ).toBe(true);
  });

  it("commits merge metadata before deleting the contribution branch", async () => {
    const fake = new FakeSql();

    await adapterFor(fake).merge({
      contributionId: "contrib-agent-1-abc123",
      principal: reviewer,
    });

    const updateIndex = fake.conn.queries.findIndex((query) =>
      query.includes("SET state = 'merged'")
    );
    const commitIndex = fake.conn.queries.findIndex((query) =>
      query.includes("contrib-merge: contrib-agent-1-abc123")
    );
    const deleteIndex = fake.conn.queries.findIndex((query) =>
      query.includes("dolt_branch('-D'")
    );

    expect(updateIndex).toBeGreaterThan(-1);
    expect(commitIndex).toBeGreaterThan(updateIndex);
    expect(deleteIndex).toBeGreaterThan(commitIndex);
  });

  it("surfaces a merge conflict as a typed error and aborts, leaving the branch open (bug.5120)", async () => {
    // Doltgres reports a data conflict as a non-zero `conflicts` field in the
    // dolt_merge record WITHOUT throwing. The adapter must detect it, abort the
    // half-applied merge, and raise a typed ContributionConflictError rather
    // than blindly marking the contribution merged and letting the later
    // dolt_commit throw an opaque 500.
    const conn = new FakeMergeReservedSql(["", "0", "2", "conflicts found"]);
    const fake = new FakeMergeSql(conn);

    await expect(
      adapterFor(fake).merge({
        contributionId: "contrib-agent-1-abc123",
        principal: reviewer,
      })
    ).rejects.toThrow(/conflict/i);

    // it aborted the conflicted merge so the working set is clean for next time
    expect(conn.queries.some((q) => q.includes("dolt_merge('--abort')"))).toBe(
      true
    );
    // and it never marked the contribution merged or deleted the branch
    expect(conn.queries.some((q) => q.includes("SET state = 'merged'"))).toBe(
      false
    );
    expect(conn.queries.some((q) => q.includes("dolt_branch('-D'"))).toBe(
      false
    );
  });

  it("merges a branch whose dolt_merge returns the full clean record (no false conflict on intra-branch citations)", async () => {
    // A real branch carrying entries plus intra-branch citation edges produces
    // the full (hash, fast_forward, conflicts=0, message) record. The new
    // conflict parsing must treat conflicts=0 as success — not misread a later
    // field as a conflict — and complete the merge without aborting.
    const conn = new FakeMergeReservedSql([
      "merge999",
      "0",
      "0",
      "merge successful",
    ]);
    const fake = new FakeMergeSql(conn);

    const result = await adapterFor(fake).merge({
      contributionId: "contrib-agent-1-abc123",
      principal: reviewer,
    });

    expect(result.commitHash).toBe("merge999");
    expect(conn.queries.some((q) => q.includes("dolt_merge('--abort')"))).toBe(
      false
    );
    expect(conn.queries.some((q) => q.includes("SET state = 'merged'"))).toBe(
      true
    );
    expect(conn.queries.some((q) => q.includes("dolt_branch('-D'"))).toBe(true);
  });

  it("keeps a thrown native merge outcome unknown and private without replay (bug.5120)", async () => {
    // Doltgres throws on a conflicted merge with @autocommit on. The raw text
    // ("@@dolt_allow_commit_conflicts", branch refs, dolt_conflicts tables) must
    // NOT reach the admin — only a plain what-happened + how-to-fix message.
    const raw =
      "dolt_merge failed for contrib/x: Merge conflict detected, @autocommit transaction rolled back. set @@dolt_allow_commit_conflicts = 1";
    const conn = new FakeMergeReservedSql([], raw);
    const fake = new FakeMergeSql(conn);

    const err = await adapterFor(fake)
      .merge({ contributionId: "contrib-agent-1-abc123", principal: reviewer })
      .then(() => null)
      .catch((e: unknown) => e as Error);

    expect(err).toBeTruthy();
    expect(err).toBeInstanceOf(KnowledgeWriteOutcomeUnknownError);
    if (!(err instanceof KnowledgeWriteOutcomeUnknownError)) throw err;
    expect(err.retryable).toBe(false);
    expect(err.receipt).toMatchObject({
      code: "knowledge_write_outcome_unknown",
      retryable: false,
      lookup: {
        operationId: err.operationId,
        branch: "main",
        commitHash: null,
      },
    });
    expect(err.operationId).not.toBe("");
    expect(
      conn.queries.filter(
        (q) => q === "SELECT dolt_merge('contrib/agent-1-abc123')"
      )
    ).toHaveLength(1);
    expect(conn.queries.some((q) => q.includes("dolt_branch('-D'"))).toBe(
      false
    );
    // no raw Dolt/SQL leakage
    expect(err?.message).not.toMatch(
      /dolt_merge|@@dolt|autocommit|dolt_conflicts/i
    );
    expect(err?.message).not.toContain("contrib/x");
    // conflicted branch is never marked merged
    expect(conn.queries.some((q) => q.includes("SET state = 'merged'"))).toBe(
      false
    );
  });

  it("commits close metadata before deleting the contribution branch", async () => {
    const fake = new FakeSql();

    await adapterFor(fake).close({
      contributionId: "contrib-agent-1-abc123",
      principal: reviewer,
      reason: "superseded",
    });

    const updateIndex = fake.conn.queries.findIndex((query) =>
      query.includes("SET state = 'closed'")
    );
    const commitIndex = fake.conn.queries.findIndex((query) =>
      query.includes("contrib-close: contrib-agent-1-abc123")
    );
    const deleteIndex = fake.conn.queries.findIndex((query) =>
      query.includes("dolt_branch('-D'")
    );

    expect(updateIndex).toBeGreaterThan(-1);
    expect(commitIndex).toBeGreaterThan(updateIndex);
    expect(deleteIndex).toBeGreaterThan(commitIndex);
  });

  it("accepts Dolt commit refs returned with and without braces while appending", async () => {
    const fake = new FakeSql();

    const commit = await adapterFor(fake).appendCommit({
      contributionId: "contrib-agent-1-abc123",
      principal: { id: "agent-1", kind: "agent" },
      message: "append",
      edits: [
        {
          op: "insert",
          entry: {
            id: "row-1",
            domain: "meta",
            title: "row",
            content: "content",
          },
        },
      ],
    });

    expect(commit.commitHash).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    const checkout = fake.conn.queries.indexOf(
      "SELECT dolt_checkout('contrib/agent-1-abc123')"
    );
    const head = fake.conn.queries.indexOf(
      "SELECT dolt_hashof('HEAD') AS commit_hash",
      checkout + 1
    );
    const edit = fake.conn.queries.findIndex((q) =>
      q.startsWith("INSERT INTO knowledge (")
    );
    expect(checkout).toBeGreaterThanOrEqual(0);
    expect(head).toBeGreaterThan(checkout);
    expect(edit).toBeGreaterThan(head);
    expect(
      fake.conn.queries.some((query) =>
        query.includes("head_commit = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'")
      )
    ).toBe(true);
  });

  it("strips dangerous control chars from content + title on the insert-edit write (bug.5062)", async () => {
    const fake = new FakeSql();
    const chr = (code: number): string => String.fromCharCode(code);
    // Newline is legitimate markdown and must survive; the form feed (0x0c),
    // bell (0x07), and NUL (0x00) must be stripped before storage.
    const dirtyContent = `keep${chr(0x0a)}drop${chr(0x0c)}end${chr(0x00)}`;
    const dirtyTitle = `Title${chr(0x07)} bell`;

    await adapterFor(fake).appendCommit({
      contributionId: "contrib-agent-1-abc123",
      principal: { id: "agent-1", kind: "agent" },
      message: "insert dirty content",
      edits: [
        {
          op: "insert",
          entry: {
            id: "row-dirty",
            domain: "meta",
            title: dirtyTitle,
            content: dirtyContent,
          },
        },
      ],
    });

    const insert = fake.conn.queries.find((q) =>
      q.startsWith("INSERT INTO knowledge (")
    );
    expect(insert).toBeDefined();
    const sql = insert as string;
    // No raw dangerous control bytes reached the SQL...
    expect(sql).not.toContain(chr(0x0c));
    expect(sql).not.toContain(chr(0x07));
    expect(sql).not.toContain(chr(0x00));
    // ...the stripped fragments are now adjacent...
    expect(sql).toContain("dropend");
    expect(sql).toContain("Title bell");
    // ...and the legitimate newline is preserved.
    expect(sql).toContain(`keep${chr(0x0a)}drop`);
  });

  it("persists use_when on an insert edit (explicit column list regression)", async () => {
    // The adapter writes knowledge rows with hand-written column lists, so a
    // new column is silently dropped unless every list is updated. That is
    // exactly what shipped and had to be caught on a live candidate: the API
    // accepted `useWhen` and the stored row came back null.
    const fake = new FakeSql();

    await adapterFor(fake).appendCommit({
      contributionId: "contrib-agent-1-abc123",
      principal: { id: "agent-1", kind: "agent" },
      message: "new atom with a retrieval trigger",
      edits: [
        {
          op: "insert",
          entry: {
            id: "shelf-one-axis",
            domain: "method",
            title: "A shelf sorts on one axis",
            content: "Body.",
            useWhen: "designing a knowledge domain set",
          },
        },
      ],
    });

    const insert = fake.conn.queries.find(
      (q) => q.startsWith("INSERT INTO knowledge ") && q.includes("use_when")
    );
    expect(insert).toBeDefined();
    expect(insert).toContain("designing a knowledge domain set");
  });

  it.each([
    "goal",
    "hypothesis",
  ])("inserts a %s edit with evaluateAt + resolutionStrategy (bug.5504)", async (entryType) => {
    // A goal or bet proposed through a focused inbox carries its own deadline;
    // before bug.5504 the wire schema had no field for it, so neither could be
    // added through /contributions.
    const fake = new FakeSql();
    const edit = KnowledgeContributionEditSchema.parse({
      op: "insert",
      entry: {
        id: "goal-cognition-probe",
        domain: "strategy",
        title: "Goal: cognition probe renders verbatim",
        content: "Statement: probe.",
        entryType,
        evaluateAt: "2026-12-31T00:00:00.000Z",
        resolutionStrategy: "manual",
      },
    });

    await adapterFor(fake).appendCommit({
      contributionId: "contrib-agent-1-abc123",
      principal: { id: "agent-1", kind: "agent" },
      message: "propose a goal",
      edits: [edit],
    });

    const insert = fake.conn.queries.find((q) =>
      q.startsWith("INSERT INTO knowledge ")
    );
    expect(insert).toContain("evaluate_at, resolution_strategy");
    expect(insert).toContain(`'${entryType}'`);
    expect(insert).toContain("'2026-12-31T00:00:00.000Z', 'manual')");
  });

  it.each([
    "goal",
    "hypothesis",
  ])("rejects a %s insert edit without evaluateAt (HYPOTHESIS_HAS_EVALUATE_AT)", async (entryType) => {
    const fake = new FakeSql();
    await expect(
      adapterFor(fake).appendCommit({
        contributionId: "contrib-agent-1-abc123",
        principal: { id: "agent-1", kind: "agent" },
        message: "propose a goal without a date",
        edits: [
          {
            op: "insert",
            entry: {
              id: "goal-undated",
              domain: "strategy",
              title: "Goal: undated",
              content: "Statement: no date.",
              entryType,
            },
          },
        ],
      })
    ).rejects.toBeInstanceOf(HypothesisMissingEvaluateAtError);
    expect(
      fake.conn.queries.some((q) => q.startsWith("INSERT INTO knowledge "))
    ).toBe(false);
  });

  it("does not recompute a goal's confidence when a supports edge cites it", async () => {
    // Goals are human commitments: citations never move their confidence.
    const fake = new FakeSql();
    const original = fake.conn.unsafe.bind(fake.conn);
    fake.conn.unsafe = async (query: string) => {
      if (
        query.includes("source_type, entry_type, confidence_pct FROM knowledge")
      ) {
        fake.conn.queries.push(query);
        return [
          { source_type: "external", entry_type: "goal", confidence_pct: 70 },
        ];
      }
      return original(query);
    };
    await adapterFor(fake).appendCommit({
      contributionId: "contrib-agent-1-abc123",
      principal: { id: "agent-1", kind: "agent" },
      message: "cite a goal",
      edits: [
        {
          op: "cite",
          citingId: "evidence-row",
          citedId: "goal-a",
          citationType: "supports",
        },
      ],
    });
    expect(
      fake.conn.queries.some((q) =>
        q.startsWith("UPDATE knowledge SET confidence_pct")
      )
    ).toBe(false);
  });

  it("persists use_when on an update edit", async () => {
    const fake = new FakeSql();

    await adapterFor(fake).appendCommit({
      contributionId: "contrib-agent-1-abc123",
      principal: { id: "agent-1", kind: "agent" },
      message: "move the trigger out of content",
      edits: [
        {
          op: "update",
          targetRowId: "shelf-one-axis",
          entry: {
            id: "shelf-one-axis",
            domain: "method",
            title: "A shelf sorts on one axis",
            content: "Body without the trigger line.",
            useWhen: "designing a knowledge domain set",
          },
        },
      ],
    });

    const update = fake.conn.queries.find(
      (q) => q.startsWith("UPDATE knowledge SET") && q.includes("use_when")
    );
    expect(update).toBeDefined();
    expect(update).toContain("designing a knowledge domain set");
  });

  it("updates a historical branch that predates the optional use_when column", async () => {
    const fake = new FakeSql(record, false);

    await adapterFor(fake).appendCommit({
      contributionId: "contrib-agent-1-abc123",
      principal: { id: "agent-1", kind: "agent" },
      message: "refresh a long-lived visual",
      edits: [
        {
          op: "update",
          targetRowId: "node-birth-fastlane",
          entry: {
            id: "node-birth-fastlane",
            domain: "substrate",
            title: "Generated PR fast lane status",
            content: "Current visual.",
          },
        },
      ],
    });

    const update = fake.conn.queries.find((q) =>
      q.startsWith("UPDATE knowledge SET")
    );
    expect(update).toBeDefined();
    expect(update).not.toContain("use_when");
    expect(update).toContain("Current visual.");
  });

  it("inserts into a historical branch that predates the optional use_when column", async () => {
    const fake = new FakeSql(record, false);

    await adapterFor(fake).appendCommit({
      contributionId: "contrib-agent-1-abc123",
      principal: { id: "agent-1", kind: "agent" },
      message: "append a historical-branch atom",
      edits: [
        {
          op: "insert",
          entry: {
            id: "historical-branch-atom",
            domain: "substrate",
            title: "Historical branch atom",
            content: "Current content.",
          },
        },
      ],
    });

    const insert = fake.conn.queries.find((q) =>
      q.startsWith("INSERT INTO knowledge (")
    );
    expect(insert).toBeDefined();
    expect(insert).not.toContain("use_when");
    expect(insert).toContain("Current content.");
  });

  it("writes NULL use_when when the edit omits it", async () => {
    const fake = new FakeSql();

    await adapterFor(fake).appendCommit({
      contributionId: "contrib-agent-1-abc123",
      principal: { id: "agent-1", kind: "agent" },
      message: "atom without a trigger",
      edits: [
        {
          op: "insert",
          entry: {
            id: "no-trigger",
            domain: "method",
            title: "No trigger here",
            content: "Body.",
          },
        },
      ],
    });

    const insert = fake.conn.queries.find((q) =>
      q.startsWith("INSERT INTO knowledge ")
    );
    expect(insert).toContain("use_when");
    expect(insert).toMatch(/,\s*NULL,/);
  });

  describe("contribution confidence (task.0296, bug.0119)", () => {
    class ConfidenceConn extends FakeReservedSql {
      constructor(private readonly stored: number | null) {
        super();
      }
      override async unsafe(
        query: string
      ): Promise<Record<string, unknown>[] & { count?: number }> {
        if (query.startsWith("SELECT confidence_pct FROM knowledge")) {
          this.queries.push(query);
          return this.stored == null ? [] : [{ confidence_pct: this.stored }];
        }
        if (query.startsWith("UPDATE knowledge SET")) {
          this.queries.push(query);
          const rows: Record<string, unknown>[] & { count?: number } = [];
          rows.count = 1;
          return rows;
        }
        return super.unsafe(query);
      }
    }
    class ConfidenceSql extends FakeSql {
      constructor(
        stored: number | null,
        private readonly onMain: number | null
      ) {
        super();
        (this as { conn: FakeReservedSql }).conn = new ConfidenceConn(stored);
      }
      override async unsafe(query: string): Promise<Record<string, unknown>[]> {
        if (query.startsWith("SELECT confidence_pct FROM knowledge"))
          return this.onMain == null ? [] : [{ confidence_pct: this.onMain }];
        return super.unsafe(query);
      }
    }
    const update = (requested?: number) => ({
      op: "update" as const,
      targetRowId: "cognition-substrate-bootstrap",
      entry: {
        id: "cognition-substrate-bootstrap",
        domain: "meta",
        title: "bootstrap",
        content: "refined content",
        ...(requested === undefined ? {} : { confidencePct: requested }),
      },
    });
    const append = (fake: FakeSql, edit: ReturnType<typeof update>) =>
      adapterFor(fake).appendCommit({
        contributionId: "contrib-agent-1-abc123",
        principal: { id: "agent-1", kind: "agent" },
        message: "refine",
        edits: [edit],
      });

    it("keeps a stored 90 at 90 when an agent update omits confidencePct (bug.0119)", async () => {
      const fake = new ConfidenceSql(90, 90);
      const commit = await append(fake, update());
      const sql = fake.conn.queries.find((q) =>
        q.startsWith("UPDATE knowledge SET")
      );
      expect(sql).toContain("confidence_pct = 90");
      expect(commit.writtenRows).toEqual([
        {
          rowId: "cognition-substrate-bootstrap",
          op: "update",
          confidencePct: 90,
        },
      ]);
    });

    it("stores a raise within 20 of main and clamps an over-raise, reporting both", async () => {
      const within = new ConfidenceSql(40, 40);
      expect((await append(within, update(55))).writtenRows).toEqual([
        {
          rowId: "cognition-substrate-bootstrap",
          op: "update",
          confidencePct: 55,
        },
      ]);
      const over = new ConfidenceSql(40, 40);
      const commit = await append(over, update(90));
      expect(
        over.conn.queries.find((q) => q.startsWith("UPDATE knowledge SET"))
      ).toContain("confidence_pct = 60");
      expect(commit.writtenRows?.[0]).toMatchObject({
        confidencePct: 60,
        requestedPct: 90,
      });
    });

    it("clamps an agent insert to 30 and reports the stored value", async () => {
      const fake = new ConfidenceSql(null, null);
      const commit = await append(fake, {
        op: "insert",
        entry: {
          id: "fresh-atom",
          domain: "meta",
          title: "fresh",
          content: "c",
          confidencePct: 80,
        },
      } as unknown as ReturnType<typeof update>);
      expect(commit.writtenRows).toEqual([
        {
          rowId: "fresh-atom",
          op: "insert",
          confidencePct: 30,
          requestedPct: 80,
        },
      ]);
      expect(
        fake.conn.queries.find((q) => q.startsWith("INSERT INTO knowledge ("))
      ).toContain(", 30, 'external'");
    });
  });

  it("applies a cite edit as a citations insert and never rewrites the cited row (CITES_NEVER_MOVE_CONFIDENCE)", async () => {
    const fake = new FakeSql();

    await adapterFor(fake).appendCommit({
      contributionId: "contrib-agent-1-abc123",
      principal: { id: "agent-1", kind: "agent" },
      message: "link synthesis to atom",
      edits: [
        {
          op: "cite",
          citingId: "oss-cap-eval-harness",
          citedId: "oss-promptfoo",
          citationType: "supports",
        },
      ],
    });

    expect(
      fake.conn.queries.some(
        (q) =>
          q.includes("INSERT INTO citations") &&
          q.includes("'oss-cap-eval-harness'") &&
          q.includes("'oss-promptfoo'") &&
          q.includes("'supports'")
      )
    ).toBe(true);
    // knowledge-confidence-policy: a cite never rewrites the cited row.
    expect(
      fake.conn.queries.some((q) => q.startsWith("UPDATE knowledge SET"))
    ).toBe(false);
  });

  it("applies an uncite edit as a citations delete and never rewrites the cited row", async () => {
    const fake = new FakeSql();
    const original = fake.conn.unsafe.bind(fake.conn);
    fake.conn.unsafe = async (query: string) => {
      if (query.startsWith("SELECT cited_id FROM citations")) {
        fake.conn.queries.push(query);
        return [{ cited_id: "oss-promptfoo" }];
      }
      return original(query);
    };
    await adapterFor(fake).appendCommit({
      contributionId: "contrib-agent-1-abc123",
      principal: { id: "agent-1", kind: "agent" },
      message: "drop a stale link",
      edits: [
        {
          op: "uncite",
          citingId: "oss-cap-eval-harness",
          citedId: "oss-promptfoo",
          citationType: "supports",
          reason: "the harness no longer uses promptfoo",
        },
      ],
    });
    expect(
      fake.conn.queries.some(
        (q) =>
          q.startsWith("DELETE FROM citations") && q.includes("'oss-promptfoo'")
      )
    ).toBe(true);
    expect(
      fake.conn.queries.some((q) => q.startsWith("UPDATE knowledge SET"))
    ).toBe(false);
  });

  it("still recomputes a hypothesis when an EDO outcome validates it", async () => {
    const fake = new FakeSql();
    const original = fake.conn.unsafe.bind(fake.conn);
    fake.conn.unsafe = async (query: string) => {
      if (
        query.includes("source_type, entry_type, confidence_pct FROM knowledge")
      ) {
        fake.conn.queries.push(query);
        return [
          {
            source_type: "agent",
            entry_type: "hypothesis",
            confidence_pct: 30,
          },
        ];
      }
      if (query.includes("citation_type FROM citations WHERE cited_id")) {
        fake.conn.queries.push(query);
        return [{ citation_type: "validates" }];
      }
      if (query.includes("entry_type FROM knowledge")) {
        fake.conn.queries.push(query);
        return [{ entry_type: "hypothesis" }];
      }
      return original(query);
    };
    await adapterFor(fake).createEdoOutcome({
      principal: { id: "agent-1", kind: "agent" },
      message: "outcome resolves the hypothesis",
      entry: {
        id: "outcome-a",
        domain: "strategy",
        title: "Outcome A",
        content: "Measured result.",
      },
      hypothesisId: "hypo-a",
      edge: "validates",
    });
    expect(
      fake.conn.queries.some(
        (q) =>
          q.includes("UPDATE knowledge SET confidence_pct") &&
          q.includes("'hypo-a'")
      )
    ).toBe(true);
  });

  // bug.5024: a branch contribution citing a row that was merged to main AFTER
  // the branch forked. The target resolves on main but not on the branch HEAD;
  // the cite must still succeed (main ∪ branch resolution) and skip the
  // branch-local confidence recompute (no branch row to UPDATE).
  it("accepts a cross-plane cite (target on main, absent from branch) and skips recompute", async () => {
    const fake = new CrossPlaneFakeSql({
      mainEntryTypes: new Map([["cicd-agent-playbook", "finding"]]),
      branchEntryTypes: new Map([["oss-langgraph", "finding"]]),
    });

    const adapter = new DoltgresKnowledgeContributionAdapter({
      sql: fake as unknown as Sql,
      branchSql: independentWriter(fake),
    });
    const commit = await adapter.appendCommit({
      contributionId: "contrib-agent-1-abc123",
      principal: { id: "agent-1", kind: "agent" },
      message: "cite a merged-main atom from a branch entry",
      edits: [
        {
          op: "cite",
          citingId: "oss-langgraph",
          citedId: "cicd-agent-playbook",
          citationType: "supports",
        },
      ],
    });

    expect(commit.commitHash).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    // The edge is recorded on the branch even though the target is main-only.
    expect(
      fake.conn.queries.some(
        (q) =>
          q.includes("INSERT INTO citations") &&
          q.includes("'cicd-agent-playbook'")
      )
    ).toBe(true);
    // main was consulted for the cited entry_type when the branch lookup missed.
    expect(
      fake.queries.some(
        (q) =>
          q.includes("entry_type FROM knowledge") &&
          q.includes("'cicd-agent-playbook'")
      )
    ).toBe(true);
    // No branch-local recompute: the cited row isn't on the branch to UPDATE.
    expect(
      fake.conn.queries.some((q) =>
        q.includes("UPDATE knowledge SET confidence_pct")
      )
    ).toBe(false);
    expect(
      fake.conn.queries.some((q) => q.includes("source_type FROM knowledge"))
    ).toBe(false);
  });

  it("accepts a work-item tracking cite and skips confidence recompute", async () => {
    const fake = new CrossPlaneFakeSql({
      mainEntryTypes: new Map([["work-knowledge-write-planes", "finding"]]),
      branchEntryTypes: new Map(),
      mainWorkItemIds: new Set(["task.5017"]),
    });

    const adapter = new DoltgresKnowledgeContributionAdapter({
      sql: fake as unknown as Sql,
      branchSql: independentWriter(fake),
    });
    await adapter.appendCommit({
      contributionId: "contrib-agent-1-abc123",
      principal: { id: "agent-1", kind: "agent" },
      message: "link work item to durable knowledge",
      edits: [
        {
          op: "cite",
          citingId: "task.5017",
          citedId: "work-knowledge-write-planes",
          citationType: "tracks",
        },
      ],
    });

    expect(
      fake.queries.some(
        (q) => q.includes("FROM work_items") && q.includes("'task.5017'")
      )
    ).toBe(true);
    expect(
      fake.conn.queries.some(
        (q) =>
          q.includes("INSERT INTO citations") &&
          q.includes("'task.5017'") &&
          q.includes("'work-knowledge-write-planes'") &&
          q.includes("'tracks'")
      )
    ).toBe(true);
    expect(
      fake.conn.queries.some((q) =>
        q.includes("UPDATE knowledge SET confidence_pct")
      )
    ).toBe(false);
  });

  it("rejects a work-item tracking cite when the work item is absent from main", async () => {
    const fake = new CrossPlaneFakeSql({
      mainEntryTypes: new Map([["work-knowledge-write-planes", "finding"]]),
      branchEntryTypes: new Map(),
      mainWorkItemIds: new Set(),
    });

    const adapter = new DoltgresKnowledgeContributionAdapter({
      sql: fake as unknown as Sql,
      branchSql: independentWriter(fake),
    });
    await expect(
      adapter.appendCommit({
        contributionId: "contrib-agent-1-abc123",
        principal: { id: "agent-1", kind: "agent" },
        message: "link missing work item",
        edits: [
          {
            op: "cite",
            citingId: "task.9999",
            citedId: "work-knowledge-write-planes",
            citationType: "tracks",
          },
        ],
      })
    ).rejects.toBeInstanceOf(CitationTargetNotFoundError);
  });

  it("rejects a work-item tracking cite when the knowledge endpoint is branch-only", async () => {
    const fake = new CrossPlaneFakeSql({
      mainEntryTypes: new Map(),
      branchEntryTypes: new Map([["branch-only-entry", "finding"]]),
      mainWorkItemIds: new Set(["task.5017"]),
    });

    const adapter = new DoltgresKnowledgeContributionAdapter({
      sql: fake as unknown as Sql,
      branchSql: independentWriter(fake),
    });
    await expect(
      adapter.appendCommit({
        contributionId: "contrib-agent-1-abc123",
        principal: { id: "agent-1", kind: "agent" },
        message: "link branch-only knowledge to work",
        edits: [
          {
            op: "cite",
            citingId: "branch-only-entry",
            citedId: "task.5017",
            citationType: "tracks",
          },
        ],
      })
    ).rejects.toBeInstanceOf(CitationTargetNotFoundError);
  });

  it("throws CitationTargetNotFoundError when the cited row is on neither branch nor main", async () => {
    const fake = new CrossPlaneFakeSql({
      mainEntryTypes: new Map(),
      branchEntryTypes: new Map(),
    });

    const adapter = new DoltgresKnowledgeContributionAdapter({
      sql: fake as unknown as Sql,
      branchSql: independentWriter(fake),
    });
    await expect(
      adapter.appendCommit({
        contributionId: "contrib-agent-1-abc123",
        principal: { id: "agent-1", kind: "agent" },
        message: "cite a bogus id",
        edits: [
          {
            op: "cite",
            citingId: "oss-langgraph",
            citedId: "does-not-exist-anywhere",
            citationType: "supports",
          },
        ],
      })
    ).rejects.toBeInstanceOf(CitationTargetNotFoundError);
  });
});

/**
 * Fakes that distinguish the branch (reserved connection) plane from the merged
 * `main` (pool) plane so the cross-plane cite path (bug.5024) can be exercised.
 * `entry_type FROM knowledge` reads resolve against the per-plane id maps; the
 * citing-row existence check (`SELECT 1 ...`) always resolves on the branch.
 */
function idFromQuery(query: string): string | undefined {
  return query.match(/id = '([^']+)'/)?.[1];
}

class CrossPlaneFakeReservedSql {
  private readonly native = new NativeState();
  readonly queries: string[] = [];

  constructor(private readonly branchEntryTypes: Map<string, string>) {}

  async unsafe(
    query: string
  ): Promise<Record<string, unknown>[] & { count?: number }> {
    this.queries.push(query);
    const native = this.native.observe(query);
    if (native !== undefined) return native;
    // Admission control takes a session advisory lock before any branch work
    // (bug.5391); a fake that cannot answer it would fail every write as busy.
    if (query.includes("pg_try_advisory_lock"))
      return [{ pg_try_advisory_lock: true }];
    if (query.includes("pg_advisory_unlock"))
      return [{ pg_advisory_unlock: true }];
    if (query.includes("dolt_hashof"))
      return [{ dolt_hashof: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }];
    if (query.includes("dolt_commit"))
      return [{ dolt_commit: ["{bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb}"] }];
    if (query.includes("SELECT 1 FROM knowledge WHERE id"))
      return [{ "?column?": 1 }];
    if (query.includes("entry_type FROM knowledge")) {
      const t = this.branchEntryTypes.get(idFromQuery(query) ?? "");
      return t ? [{ entry_type: t }] : [];
    }
    if (query.includes("source_type FROM knowledge"))
      return [{ source_type: "external" }];
    if (query.includes("citation_type FROM citations")) return [];
    if (query.includes("UPDATE knowledge_contributions")) {
      const rows: Record<string, unknown>[] & { count?: number } = [];
      rows.count = 1;
      return rows;
    }
    if (query.includes("FROM knowledge_contributions")) return [record];
    if (query.includes("FROM knowledge_contribution_commits")) {
      return [
        {
          contribution_id: "contrib-agent-1-abc123",
          seq: 4,
          commit_hash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          principal_kind: "agent",
          principal_id: "agent-1",
          auth_source: "bearer",
          message: "append",
          edit_count: 1,
          source_ref: "contribution:contrib-agent-1-abc123:4",
          created_at: new Date("2026-05-19T00:00:00.000Z"),
        },
      ];
    }
    return [];
  }

  release(): void {
    this.queries.push("release");
  }
}

class CrossPlaneFakeSql {
  readonly queries: string[] = [];
  readonly conn: CrossPlaneFakeReservedSql;
  private readonly mainEntryTypes: Map<string, string>;
  private readonly mainWorkItemIds: Set<string>;

  constructor(opts: {
    mainEntryTypes: Map<string, string>;
    branchEntryTypes: Map<string, string>;
    mainWorkItemIds?: Set<string>;
  }) {
    this.mainEntryTypes = opts.mainEntryTypes;
    this.mainWorkItemIds = opts.mainWorkItemIds ?? new Set();
    this.conn = new CrossPlaneFakeReservedSql(opts.branchEntryTypes);
  }

  async unsafe(query: string): Promise<Record<string, unknown>[]> {
    this.queries.push(query);
    if (query.includes("FROM knowledge_contributions")) return [record];
    if (query.includes("FROM work_items")) {
      return this.mainWorkItemIds.has(idFromQuery(query) ?? "")
        ? [{ "?column?": 1 }]
        : [];
    }
    if (query.includes("entry_type FROM knowledge")) {
      const t = this.mainEntryTypes.get(idFromQuery(query) ?? "");
      return t ? [{ entry_type: t }] : [];
    }
    if (query.includes("dolt_diff")) return [];
    return [];
  }

  async reserve(): Promise<ReservedSql> {
    return this.conn as unknown as ReservedSql;
  }
}
