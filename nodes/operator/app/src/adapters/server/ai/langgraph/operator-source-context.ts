// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/ai/langgraph/operator-source-context`
 * Purpose: Retain Operator-owned local and reviewed-node grounding for the shared provider.
 * Scope: Source reads and provenance only; no execution or authority decisions.
 * Invariants: NO_REMOTE_TO_LOCAL_FALLBACK; MISSION_FROM_REVIEWED_BASE; HOST_OWNED_ARCHITECT.
 * Side-effects: IO through the injected source readers.
 * Links: hub inproc-provider-package-design, story.0085
 * @internal
 */
import { AiExecutionError } from "@cogni/ai-core";
import type {
  ProviderLogger,
  SourceContext,
  SourceContextFailure,
} from "@cogni-dao/langgraph-graphs/inproc";
import { findServiceLinkTarget } from "@/shared/config";
import type { ExecutionCodeSubject } from "../execution-scope";

/** Governing-index row fields architect selection needs. */
type ArchitectIndexRow = { readonly id: string };

/**
 * HOST_OWNED_ARCHITECT: pick the reviewed node's architect entry from the governing index.
 * Exactly one id ending in `-architect` wins; with several, `${nodeSlug}-architect` wins when a
 * slug is known; otherwise none (never guess between nodes).
 */
export function selectArchitectEntryId(
  index: ReadonlyArray<ArchitectIndexRow>,
  nodeSlug?: string
): string | null {
  const ids = index.map((r) => r.id).filter((id) => id.endsWith("-architect"));
  if (ids.length === 1) return ids[0] ?? null;
  if (ids.length > 1 && nodeSlug) {
    const want = `${nodeSlug}-architect`;
    return ids.includes(want) ? want : null;
  }
  return null;
}

/** Host-owned reader of one knowledge entry's full body (null when absent). */
export interface ArchitectBodyReader {
  /** Node slug used to break a tie between several `*-architect` entries. */
  readonly nodeSlug?: string;
  readonly read: (id: string) => Promise<string | null>;
}

/**
 * The host-owned grounding of a review whose subject is ANOTHER node (task.5448): that node's index, its
 * architect entry (id taken from the index), its origin, and its mission with provenance from its repo-spec at
 * the base SHA. The loader throws on a failed read; an `AiExecutionError` carries the typed code.
 */
export interface SubjectGrounding {
  readonly nodeId: string;
  readonly origin: string;
  readonly mission: {
    readonly content: string;
    readonly sourceRef: string;
    readonly buildSha: string | null;
  };
  readonly governingIndex: ReadonlyArray<{
    readonly id: string;
    readonly domain: string;
    readonly entryType: string;
    readonly useWhen: string;
  }>;
  readonly architect?: {
    readonly id: string;
    readonly content: string;
    readonly sourceRef: string;
  };
}

export type SubjectGroundingLoader = (
  subject: ExecutionCodeSubject
) => Promise<SubjectGrounding>;

export interface OperatorSourceDeps {
  readonly nodeId?: string | undefined;
  readonly nodeOrigin?: string | undefined;
  readonly nodeMission?: SourceContext["mission"] | undefined;
  readonly governingIndexReader?:
    | (() => Promise<NonNullable<SourceContext["governingIndex"]>>)
    | undefined;
  readonly architectReader?: ArchitectBodyReader | undefined;
  readonly subjectGroundingLoader?: SubjectGroundingLoader | undefined;
  readonly log: ProviderLogger;
}

export async function operatorSourceContext(
  deps: OperatorSourceDeps,
  hostArchitect: boolean,
  runId: string,
  graphName: string,
  otherSubject?: ExecutionCodeSubject
): Promise<SourceContext | SourceContextFailure> {
  try {
    let subjectGrounding: SubjectGrounding | undefined;
    if (otherSubject) {
      if (!deps.subjectGroundingLoader)
        throw new Error("subject_grounding_unavailable");
      try {
        subjectGrounding = await deps.subjectGroundingLoader(otherSubject);
        if (
          !subjectGrounding ||
          typeof subjectGrounding !== "object" ||
          Array.isArray(subjectGrounding)
        )
          throw new Error("subject_grounding_invalid");
      } catch (error) {
        deps.log.warn(
          {
            runId,
            graphName,
            errorCode: remoteSourceCode(error) ?? "internal",
          },
          "subject grounding failed; run fails before any model call"
        );
        throw error;
      }
    }

    // Host-owned governing index, read per run (best-effort) so a reviewed hub change is
    // seen without a rebuild. Held in the agent's context; the agent reads bodies on demand.
    const governingIndex = subjectGrounding
      ? subjectGrounding.governingIndex
      : deps.governingIndexReader
        ? await deps.governingIndexReader().catch((error) => {
            deps.log.warn(
              { err: error },
              "governing index read failed; proceeding without it"
            );
            return [];
          })
        : [];
    // HOST_OWNED_ARCHITECT (task.5455): opt-in graphs get the node's architect body from the
    // host, so grounding does not depend on the model choosing to read it. Best-effort: any
    // failure omits it (one structured warn) and the review proceeds without.
    let architect:
      | { id: string; content: string; sourceRef: string }
      | undefined = subjectGrounding?.architect;
    if (!subjectGrounding && hostArchitect && deps.architectReader) {
      const architectId = selectArchitectEntryId(
        governingIndex,
        deps.architectReader.nodeSlug
      );
      let reason: string | undefined;
      let readError: unknown;
      if (!architectId) {
        reason = "no_unique_architect_entry";
      } else {
        try {
          const content = await deps.architectReader.read(architectId);
          if (content?.trim()) {
            architect = {
              id: architectId,
              content,
              sourceRef: `hub:${architectId}`,
            };
          } else {
            reason = "empty_body";
          }
        } catch (error) {
          reason = "read_failed";
          readError = error;
        }
      }
      if (reason) {
        deps.log.warn(
          {
            runId,
            graphName,
            reason,
            ...(architectId ? { architectId } : {}),
            ...(readError ? { err: readError } : {}),
          },
          "host architect not injected; proceeding without it"
        );
      }
    }

    const target = otherSubject
      ? findServiceLinkTarget(otherSubject.nodeId)
      : undefined;
    if (otherSubject && !target)
      throw new AiExecutionError("invalid_request", "subject_not_linked");
    const nodeId = otherSubject?.nodeId ?? deps.nodeId;
    const origin = otherSubject ? target?.origin : deps.nodeOrigin;
    if (!nodeId?.trim() || !origin) throw new Error("host_source_unavailable");
    const url = new URL(origin);
    if (
      url.origin !== origin ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error("operator_origin_invalid");
    if (
      subjectGrounding &&
      (subjectGrounding.nodeId !== nodeId || subjectGrounding.origin !== origin)
    )
      throw new Error("operator_source_invalid");
    const mission = subjectGrounding
      ? subjectGrounding.mission
      : deps.nodeMission;
    if (mission) {
      if (!mission.content.trim() || !mission.sourceRef.trim())
        throw new Error("operator_mission_invalid");
      if (
        otherSubject &&
        (mission.sourceRef !==
          `${otherSubject.owner}/${otherSubject.repo}@${otherSubject.baseSha.slice(0, 12)}:.cogni/repo-spec.yaml#intent.mission` ||
          mission.buildSha !== (deps.nodeMission?.buildSha ?? null))
      )
        throw new Error("operator_mission_provenance_invalid");
    }
    const selectedArchitectId = selectArchitectEntryId(
      governingIndex,
      subjectGrounding ? undefined : deps.architectReader?.nodeSlug
    );
    if (
      architect &&
      (architect.id !== selectedArchitectId ||
        !architect.content.trim() ||
        architect.sourceRef !==
          (target
            ? `hub:${target.alias}:${selectedArchitectId}`
            : `hub:${selectedArchitectId}`))
    )
      throw new Error("operator_architect_invalid");
    return {
      nodeId,
      origin,
      ...(mission
        ? {
            mission: {
              content: mission.content,
              sourceRef: mission.sourceRef,
              buildSha: mission.buildSha,
            },
          }
        : {}),
      ...(governingIndex.length
        ? {
            governingIndex: governingIndex.map((row) => ({
              id: row.id,
              domain: row.domain,
              entryType: row.entryType,
              useWhen: row.useWhen,
            })),
          }
        : {}),
      ...(architect
        ? {
            architect: {
              id: architect.id,
              content: architect.content,
              sourceRef: architect.sourceRef,
            },
          }
        : {}),
    };
  } catch (error) {
    const code = remoteSourceCode(error);
    if (code) return { kind: "source_context_failure", code };
    throw error;
  }
}

/** Only these cross-copy Errors carry the reviewed-node source failure contract. */
function remoteSourceCode(
  error: unknown
): SourceContextFailure["code"] | undefined {
  if (
    error instanceof Error &&
    error.name === "AiExecutionError" &&
    "code" in error
  ) {
    const code = error.code;
    if (
      code === "remote_access_requested" ||
      code === "remote_policy_denied" ||
      code === "remote_unavailable"
    )
      return code;
  }
  return undefined;
}
