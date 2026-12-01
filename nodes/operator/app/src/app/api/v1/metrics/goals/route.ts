// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/metrics/goals`
 * Purpose: Read this node's goals with their KPI cards and hypotheses (the Goals view read model).
 * Scope: Auth and logging here (the query string, e.g. `history`, is forwarded to the handler); the read, contract validation and error mapping are the published `@cogni-dao/metrics/http` handler, bound in the metrics facade.
 * Invariants: AUTH_VIA_GETSESSIONUSER (bearer agent key or session cookie); responses are no-store.
 * Side-effects: IO (metric service reads/writes)
 * Links: app/_facades/metrics.server.ts, story.0021
 * @public
 */

import { NextResponse } from "next/server";
import {
  metricHandlers,
  metricHttpError,
  metricResponse,
} from "@/app/_facades/metrics.server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { EVENT_NAMES } from "@/shared/observability";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = wrapRouteHandlerWithLogging(
  { routeId: "metrics.goalsRead", auth: { mode: "required", getSessionUser } },
  async (ctx, request, user) => {
    if (!user)
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    try {
      const result = await metricHandlers().goals(
        new URL(request.url).searchParams
      );
      if (result.ok) {
        const data = result.body;
        // App-local event: ctx.log directly (logEvent types only the shared EventName).
        ctx.log.info(
          {
            event: EVENT_NAMES.GOALS_PROGRESS_READ,
            reqId: ctx.reqId,
            routeId: ctx.routeId,
            goalCount: data.goals.length,
            metricCount: data.goals.reduce((n, g) => n + g.kpis.length, 0),
            hypothesisCount: data.goals.reduce(
              (n, g) => n + g.hypotheses.length,
              0
            ),
            outcome: "success",
          },
          EVENT_NAMES.GOALS_PROGRESS_READ
        );
      }
      return metricResponse(result);
    } catch (error) {
      return metricHttpError(error);
    }
  }
);
