import type { Response } from "express";

const unavailableCodes = [
  "DEPENDENCIES_UNAVAILABLE",
  "PUBLIC_MAP_UNAVAILABLE",
  "PUBLIC_PROJECTION_INVALID",
  "PUBLIC_SEARCH_RETRY_REQUIRED",
  "PUBLICATION_EVIDENCE_UNAVAILABLE",
  "REGION_POLICY_UNAVAILABLE",
  "SITE_DATA_UNAVAILABLE",
] as const;

export type RequestFailurePhase = "database_schema" | "region_lookup" | "public_search" | "listing_lookup" | "public_map";

export interface RequestFailureDiagnostic {
  event: "request_unavailable";
  requestId: string;
  status: 503;
  operation: "readiness" | "renter_home" | "renter_search" | "renter_detail" | "renter_map";
  phase: RequestFailurePhase;
  code: typeof unavailableCodes[number];
}

export type RequestFailureReporter = (diagnostic: RequestFailureDiagnostic) => void | Promise<void>;

export function reportUnavailableRequest(
  report: RequestFailureReporter | undefined,
  response: Response,
  { operation, phase, code }: Pick<RequestFailureDiagnostic, "operation" | "phase"> & { code: string },
) {
  if (!report) return;
  const requestId = response.getHeader("X-Request-Id");
  if (typeof requestId !== "string") return;
  const safeCode = unavailableCodes.find(allowed => allowed === code) ?? "SITE_DATA_UNAVAILABLE";
  try {
    // Reporting is best effort for both synchronous and asynchronous sinks.
    void Promise.resolve(report({ event: "request_unavailable", requestId, status: 503, operation, phase, code: safeCode }))
      .catch(() => undefined);
  } catch {
    // A failing sink must never replace the underlying response.
  }
}
