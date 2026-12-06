// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import { appErrorCode } from "./qualification";

describe("appErrorCode NODE_SEES_ITS_OWN_FAILURE (bug.5653)", () => {
  it.each([
    ['{"error":"paper_helper_unreachable"}', "paper_helper_unreachable"],
    [
      '{"error":"qualification_db_budget_exhausted","x":1}',
      "qualification_db_budget_exhausted",
    ],
    ['{"error":"Bearer eyJhbGciOi.x.y"}', "status"],
    ['{"error":"UPPER_CASE"}', "status"],
    ['{"error":"has space"}', "status"],
    [`{"error":"${"a".repeat(65)}"}`, "status"],
    ['{"error":["paper_helper_unreachable"]}', "status"],
    ['{"error":{"code":"x"}}', "status"],
    ['{"error":null}', "status"],
    ['{"error":503}', "status"],
    ['{"__proto__":{"error":"polluted"}}', "status"],
    ['["paper_helper_unreachable"]', "status"],
    ["null", "status"],
    ['"paper_helper_unreachable"', "status"],
    ["<html>503 Service Unavailable</html>", "status"],
    ["", "status"],
  ])("%s -> %s", (body, code) => {
    expect(appErrorCode(body)).toBe(code);
  });
});
