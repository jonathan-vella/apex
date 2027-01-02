declare module "*/project-paths.mjs" {
  export function isPrivatePolicyReference(value: unknown): boolean;
  export function resolvePrivatePolicyReference(root: string, reference: string, expectedProject?: string): string;
  export function validateProjectIdentifier(project: unknown): string;
}

declare module "*/workspace-containment.mjs" {
  export function resolveContainedPath(
    workspaceRoot: string,
    targetPath: string,
    options?: { allowMissing?: boolean; allowRoot?: boolean; caseInsensitive?: boolean },
  ): { realRoot: string; realPath: string; relativePosix: string };
  export function toPosixArtifactPath(
    workspaceRoot: string,
    targetPath: string,
    options?: { allowMissing?: boolean; allowRoot?: boolean; caseInsensitive?: boolean },
  ): string;
}

declare module "*/check-h2-order.mjs" {
  export function checkH2Order(options?: {
    project?: string | null;
    artifact?: string | null;
    filePath?: string | null;
    root?: string;
  }): { status: string; exitCode: number; [key: string]: unknown };
}

declare module "*/cost-estimate.mjs" {
  export function validateCostRequest(
    rawRequest: unknown,
    options?: { cwd?: string },
  ): { ok: boolean; normalized?: unknown; unresolved_items?: string[]; [key: string]: unknown };
  export function bindCostRequest(
    rawRequest: unknown,
    options?: { requestPath?: string; cwd?: string },
  ): {
    request_binding_path: string;
    request_binding_sha256: string;
    request_snapshot: unknown;
    request_sha256: string;
  };
  export function validateEstimate(
    estimate: unknown,
    options?: { cwd?: string; requestPath?: string },
  ): { ok: boolean; errors: string[]; warnings: string[] };
  export function publishEstimate(options?: Record<string, unknown>): unknown;
  export function executePricingQueryLifecycle(options: {
    mode: "reserve-query" | "issue-query" | "capture-response";
    requestPath: string;
    queryPath: string;
    outputPath: string;
    callId: string;
    retryOf?: string;
    nativeCallId?: string;
    responsePath?: string;
    eventsDir?: string;
    cwd?: string;
  }): Record<string, unknown>;
  export function executePricingQueryBatch(options: {
    requestPath: string;
    outputPath: string;
    items: Array<{
      callId?: string;
      call_id?: string;
      query: Record<string, unknown>;
      queryPath?: string;
      query_path?: string;
      retryOf?: string;
      retry_of?: string;
    }>;
    cwd?: string;
  }): {
    prepared: Array<{ call_id: string; query_path: string; dispatch: boolean; attempt: Record<string, unknown> }>;
    dispatchable_call_ids: string[];
    already_issued_call_ids: string[];
    counts: Record<string, number>;
    remaining_requests: number;
  };
  export function captureMcpResponse(options?: Record<string, unknown>): { status: string; [key: string]: unknown };
  export function captureMcpResponseFromEvents(options?: Record<string, unknown>): {
    status: string;
    [key: string]: unknown;
  };
  export function captureMcpResponsesBatch(options: {
    output: string;
    items: Array<{
      call_id: string;
      query: Record<string, unknown>;
      native_call_id: string;
      response_path?: string;
    }>;
    events_dir?: string | null;
    cwd?: string;
  }): {
    ok: boolean;
    captured: Array<{ call_id: string; native_call_id: string; evidence: Record<string, unknown> }>;
    failed: Array<{ call_id: string; native_call_id: string; error: string; evidence?: Record<string, unknown> }>;
  };
  export function extractPricingResponseFromEvents(options?: Record<string, unknown>): {
    native_call_id: string;
    content: string;
    event_file: string;
    timestamp: string | null;
  };
  export function isContainedTempOffloadFile(candidatePath: string): string | null;
}

declare module "*/fetch-retail-price-evidence.mjs" {
  export function fetchRetailEvidence(
    request: Record<string, unknown>,
    fetcher?: typeof fetch,
    options?: { outputPath?: string; retryTransient?: boolean; cwd?: string },
  ): Promise<{ status: string; requests_used?: number; [key: string]: unknown }>;
}

declare module "*/deterministic-pricer.mjs" {
  export function fetchCatalogForRequest(options: {
    requestPath: string;
    outputPath?: string | null;
    bypassCache?: boolean;
    cacheOnly?: boolean;
    queryOverrides?: Array<Record<string, unknown>>;
    cacheDir?: string | null;
    cacheTtlMs?: number;
    fetcher?: typeof fetch;
    cwd?: string;
  }): Promise<{ ok: boolean; [key: string]: unknown }>;
  export function buildAndPublishEstimate(options: {
    requestPath: string;
    outputPath?: string | null;
    manifestPath?: string | null;
    selections?: Array<Record<string, unknown>>;
    overwrite?: boolean;
    renderMarkdown?: boolean;
    cwd?: string;
  }): { estimate: Record<string, unknown>; summary: string; [key: string]: unknown };
}

declare module "*/derive-sku-allowlist.mjs" {
  export function deriveProjection(governance: unknown): Record<string, unknown> | null;
  export function runDeriveSkuAllowlist(options?: {
    project?: string | null;
    all?: boolean;
    checkOnly?: boolean;
    root?: string;
    quiet?: boolean;
  }): { checkOnly: boolean; projects: string[]; findings: unknown[]; mutated: number };
}

declare module "*/format-bicep-tree.mjs" {
  export function formatBicepTree(options?: {
    projectDir?: string;
    workspaceRoot?: string | null;
    check?: boolean;
    bicepBin?: string;
  }): { ok: boolean; exitCode: number; fileCount: number; driftedFiles: string[]; message: string };
}

declare module "*/record-review.mjs" {
  export function preflightReviewRequest(input: unknown, root?: string): unknown;
  export function reviewFileEnvelope(requestPath: string, root?: string): Record<string, string> | undefined;
  export function recordReview(options: {
    events?: string;
    eventsDir?: string;
    workerId?: string;
    parentId?: string;
    requestId?: string;
    output: string;
    root?: string;
    refreshContractCache?: boolean;
  }): { output: string; review_execution: Record<string, unknown> };
}

declare module "*/render-sku-manifest-md.mjs" {
  export function renderSkuManifestFile(options?: {
    project?: string | null;
    inPath?: string | null;
    outPath?: string | null;
    root?: string;
  }): { written: boolean; outPath: string; relativeOutPath: string; revision: unknown; rendered: string };
}

declare module "*/apex-onboard.mjs" {
  export function loadRepoDefaults(workspaceRoot: string): {
    found: boolean;
    path: string;
    defaults: Record<string, unknown> | null;
    errors: string[];
  };
}

declare module "*/requirements-discovery.mjs" {
  export function buildDiscoveryForm(
    stage: string,
    answers?: Record<string, unknown>,
    evidence?: unknown,
    options?: Record<string, unknown>,
  ): unknown;
}

declare module "*/validate-challenge-findings-decisions.mjs" {
  export function validateDecisionSidecars(options?: {
    files?: string[];
    all?: boolean;
    root?: string;
    schema?: unknown;
    quiet?: boolean;
  }): { ok: boolean; results: Array<{ file: string; valid: boolean; errors: unknown[] }> };
}

declare module "*/validate-challenger-findings.mjs" {
  export const STRUCTURED_REVIEWER: string;
  export function cacheInputs(artifactPath: string, root?: string, reviewer?: string): Record<string, unknown>;
  export function validateReview(doc: unknown, options?: { root?: string; verifyCurrent?: boolean }): string[];
}

declare module "*/validate-iac-contract-consistency.mjs" {
  export function validateIacContractConsistency(options?: {
    root?: string;
    patterns?: string[];
  }): { ok: boolean; files: string[]; errors: number; warnings: number };
}

declare module "*/validate-iac-contract.mjs" {
  export function validateIacContracts(options?: {
    root?: string;
    patterns?: string[];
    readiness?: boolean;
    stage?: string;
    schema?: unknown;
  }): { ok: boolean; files: string[]; errors: number; warnings: number };
}

declare module "*/validate-iac-handoff.mjs" {
  export function validateIacHandoffs(options?: {
    root?: string;
    patterns?: string[];
    skipTreeHash?: boolean;
    schema?: unknown;
  }): { ok: boolean; files: string[]; errors: number; warnings: number };
}

declare module "*/validate-policy-property-map.mjs" {
  export function validatePolicyPropertyMaps(options?: {
    root?: string;
    patterns?: string[];
    schema?: unknown;
  }): { ok: boolean; files: string[]; errors: number; warnings: number };
}

declare module "*/validate-sku-manifest.mjs" {
  export function validateSkuManifests(options?: {
    root?: string;
    project?: string | null;
    targetPath?: string | null;
    quiet?: boolean;
  }): { ok: boolean; files: string[]; errors: string[]; warnings: string[]; errorCount: number; warningCount: number };
}

declare module "*/validate-iac-security-baseline.mjs" {
  export function validateIacSecurityBaseline(options?: {
    root?: string;
    projectDir?: string | null;
    publicWebApps?: string[];
  }): {
    ok: boolean;
    files: string[];
    violations: Array<{ file: string; line: number | null; message: string }>;
    warnings: Array<{ file: string; line: number | null; message: string }>;
    errorCount: number;
    warningCount: number;
    note: string;
  };
}

declare module "*/validate-policy-precheck.mjs" {
  export function validatePolicyPrechecks(options?: {
    root?: string;
    patterns?: string[];
    strict?: boolean;
    previewPath?: string | null;
    expectedIdsPath?: string | null;
    ignoredEvidencePath?: string | null;
    tool?: string;
  }): {
    ok: boolean;
    files: string[];
    passed: unknown[];
    errors: Array<{ file: string; message: string }>;
    warnings: Array<{ file: string; message: string }>;
    errorCount: number;
    warningCount: number;
  };
}

declare module "*/summarize-deployment-preview.mjs" {
  export function readPreviewEvidence(
    inputPath: string,
    tool?: string,
    expectedPath?: string,
    ignoredPath?: string,
  ): Record<string, unknown>;
}

declare module "*/validate-environment-manifest.mjs" {
  export function validateEnvironmentManifests(options?: {
    root?: string;
    patterns?: string[];
    redact?: boolean;
    quiet?: boolean;
  }): {
    ok: boolean;
    files: string[];
    results: unknown[];
    errors: Array<{ file: string; message: string }>;
    errorCount: number;
  };
}

declare module "*/validate-plan-avm-pins.mjs" {
  export function validatePlanAvmPins(options?: {
    root?: string;
    patterns?: string[];
    mode?: string;
    allowNetwork?: boolean;
  }): Promise<{
    ok: boolean;
    files: string[];
    passed: unknown[];
    infos: unknown[];
    errors: Array<{ file?: string; where?: string; message: string }>;
    errorCount: number;
  }>;
}

declare module "*/resolve-deployment-inputs.mjs" {
  export function resolveDeploymentInputs(input: Record<string, unknown>): Record<string, unknown>;
}
