/**
 * W3 P6 shared-subset cross-target conformance: the Web adapter.
 *
 * Loads the vendored copies of the frozen `demos/conformance/vectors/`
 * inputs, decodes the frozen Web-target `workflow.json` for each fixture,
 * runs the same scripted responses through `WorkflowRuntime`, reduces the
 * event stream with the same explicit normalization rule as the Python
 * adapter, and compares the resulting decision records against the single
 * frozen `expected.json`.
 *
 * The Python adapter (`demos/conformance/conformance.py` and
 * `demos/conformance/tests/test_conformance.py`) runs the same vectors on
 * the compiled Python target; `docs/submission/fixtures/verify_sync.py`
 * pins every vendored copy byte-for-byte. The `normalization.schema.json`
 * mirror below keeps the TypeScript validation and the checked-in JSON
 * Schema from drifting apart.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { toCanonicalBytes } from "../canonical.js";
import { NemoIRRuntimeError } from "../errors.js";
import type { WorkflowEvent } from "../events.js";
import { decodeWorkflowIr } from "../ir.js";
import { buildWorkflowManifest } from "../manifest.js";
import type { WorkflowManifest } from "../manifest.js";
import { WorkflowRuntime } from "../runtime.js";
import type { StageContext, StageExecutor } from "../runtime.js";
import { ToolRegistry } from "../tools.js";
import type { Tool } from "../tools.js";

import { PACKAGE_ROOT } from "./vectors.js";

const DEFAULT_CONFORMANCE_ROOT = join(PACKAGE_ROOT, "test-vectors", "conformance");
// The generator stages freshly derived inputs (and the expected records they
// are compared against) in a temporary root, so the same adapter can run
// before any checked-in copy is rewritten.
const CONFORMANCE_ROOT =
  process.env.NEMOIR_CONFORMANCE_ROOT ?? DEFAULT_CONFORMANCE_ROOT;

// ---------------------------------------------------------------------------
// Frozen vector types
// ---------------------------------------------------------------------------

interface StageScript {
  readonly output: Record<string, unknown>;
  readonly call?: {
    readonly capability: string;
    readonly tool: string;
    readonly args: Record<string, unknown>;
  };
}

interface Vector {
  readonly id: string;
  readonly inputs: Record<string, unknown>;
  readonly confirm?: boolean;
  readonly fetch_response?: Record<string, unknown>;
  readonly stages: Record<string, StageScript>;
}

interface WorkflowVectors {
  readonly workflow_id: string;
  readonly slug: string;
  readonly fixture: string;
  readonly ir_sha256: string;
  readonly web_workflow: string;
  readonly vectors: Vector[];
}

interface InputsFile {
  readonly schema_version: number;
  readonly workflows: WorkflowVectors[];
}

interface ExpectedFile {
  readonly schema_version: number;
  readonly records: unknown[];
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

// ---------------------------------------------------------------------------
// Normalization mirror
// ---------------------------------------------------------------------------

const GuardRecord = z
  .object({
    stage: z.string().min(1),
    to: z.string().min(1),
    priority: z.number().int().nonnegative(),
    guard: z.string().min(1),
  })
  .strict();

const VisitRecord = z
  .object({
    stage: z.string().min(1),
    output: z.record(z.unknown()),
  })
  .strict();

const TransitionRecord = z
  .object({
    from: z.string().min(1),
    to: z.string().min(1),
    priority: z.number().int().nonnegative(),
    reason: z.string().min(1),
  })
  .strict();

const PolicyRecord = z
  .object({
    stage: z.string().min(1),
    policy_id: z.string().min(1),
    kind: z.enum(["before", "deny"]),
    capability: z.string().min(1),
    decision: z.enum(["allowed", "denied"]),
  })
  .strict();

const DispatchRecord = z
  .object({
    stage: z.string().min(1),
    capability: z.string().min(1),
    tool: z.string().min(1),
  })
  .strict();

const ErrorRecord = z
  .object({
    type: z.string().min(1),
    message: z.string(),
  })
  .strict();

const NormalizedRecord = z
  .object({
    workflow: z.string().min(1),
    ir_sha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    vector: z.string().min(1),
    guards: z.array(GuardRecord),
    visits: z.array(VisitRecord),
    transitions: z.array(TransitionRecord),
    policies: z.array(PolicyRecord),
    dispatches: z.array(DispatchRecord),
    outcome: z.enum(["completed", "policy-denied", "error"]),
    error: ErrorRecord.nullable(),
    output: z.record(z.unknown()).nullable(),
  })
  .strict();

const MIRRORED_DEFS: Record<string, z.ZodObject<z.ZodRawShape>> = {
  guard: GuardRecord,
  visit: VisitRecord,
  transition: TransitionRecord,
  policy: PolicyRecord,
  dispatch: DispatchRecord,
  error: ErrorRecord,
};

const NORMALIZATION_SCHEMA = readJson<{
  required: string[];
  properties: Record<string, unknown>;
  $defs: Record<string, { required: string[]; properties: Record<string, unknown> }>;
}>(join(CONFORMANCE_ROOT, "normalization.schema.json"));

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

function irDigest(workflowJsonText: string): string {
  const parsed: unknown = JSON.parse(workflowJsonText);
  const digest = createHash("sha256").update(Buffer.from(toCanonicalBytes(parsed))).digest("hex");
  return `sha256:${digest}`;
}

function guardTable(manifest: WorkflowManifest): unknown[] {
  const rows: unknown[] = [];
  for (const stage of manifest.stages) {
    for (const transition of stage.transitions) {
      rows.push({
        stage: stage.id,
        to: transition.to,
        priority: transition.priority,
        guard: transition.guard.kind,
      });
    }
  }
  return rows;
}

function buildTools(manifest: WorkflowManifest, vector: Vector): ToolRegistry {
  const tools: Tool[] = [];
  if (manifest.capabilities.has("user.confirm")) {
    tools.push({
      name: "confirm",
      capability: "user.confirm",
      description: "Frozen confirmation response.",
      inputSchema: { message: "string" },
      handler: async () => {
        if (vector.confirm === undefined) {
          throw new Error(`vector '${vector.id}' has no frozen 'confirm' response`);
        }
        return vector.confirm;
      },
    });
  }
  if (manifest.capabilities.has("http.fetch")) {
    tools.push({
      name: "fetch_url",
      capability: "http.fetch",
      description: "Frozen HTTP fetch response.",
      inputSchema: { url: "string", method: "string", headers: "json", body: "json" },
      handler: async () => {
        if (vector.fetch_response === undefined) {
          throw new Error(`vector '${vector.id}' has no frozen 'fetch_response'`);
        }
        return vector.fetch_response;
      },
    });
  }
  return new ToolRegistry(tools);
}

function scriptedExecutor(vector: Vector): StageExecutor {
  return {
    async execute(ctx: StageContext): Promise<Record<string, unknown>> {
      const script = vector.stages[ctx.stage.id];
      if (script === undefined) {
        throw new Error(
          `vector '${vector.id}': stage '${ctx.stage.id}' was visited but has no frozen response`,
        );
      }
      if (script.call !== undefined) {
        await ctx.callTool(script.call.capability, { ...script.call.args }, script.call.tool);
      }
      return { ...script.output };
    },
  };
}

function metadataValue(metadata: Record<string, unknown>, ...names: string[]): unknown {
  for (const name of names) {
    if (metadata[name] !== undefined) return metadata[name];
  }
  return undefined;
}

function normalizeEvents(
  workflowId: string,
  sha: string,
  vectorId: string,
  guards: unknown[],
  events: WorkflowEvent[],
): unknown {
  const visits: unknown[] = [];
  const transitions: unknown[] = [];
  const policies: Array<Record<string, unknown>> = [];
  const pendingPolicies = new Map<unknown, number[]>();
  const dispatches: unknown[] = [];
  let terminal: WorkflowEvent | null = null;

  for (const event of events) {
    if (event.kind === "stage_completed") {
      visits.push({ stage: event.stageId, output: event.output ?? {} });
    } else if (event.kind === "transition_selected") {
      const metadata = event.metadata ?? {};
      transitions.push({
        from: event.stageId,
        to: event.transitionTo,
        priority: metadata.priority,
        reason: metadata.reason,
      });
    } else if (event.kind === "policy_checked") {
      // Every check gets its own decision record. A `deny` policy resolves
      // inline from its metadata; a `before` policy stays pending until its
      // required call completes and a later `policy_denied` resolves the
      // *most recent* unresolved check of that policy, so repeated
      // invocations are not all reported as denied (P6 review round 2).
      const metadata = event.metadata ?? {};
      const kind = metadataValue(metadata, "policy_kind", "policyKind");
      const policyId = metadataValue(metadata, "policy_id", "policyId");
      const denied = kind === "deny" && Boolean(metadata.denied);
      policies.push({
        stage: event.stageId,
        policy_id: policyId,
        kind,
        capability: event.capability,
        decision: denied ? "denied" : "allowed",
      });
      const unresolved = pendingPolicies.get(policyId) ?? [];
      unresolved.push(policies.length - 1);
      pendingPolicies.set(policyId, unresolved);
    } else if (event.kind === "policy_denied") {
      const policyId = metadataValue(event.metadata ?? {}, "policy_id", "policyId");
      const unresolved = pendingPolicies.get(policyId);
      if (unresolved === undefined || unresolved.length === 0) {
        throw new Error(
          `vector '${vectorId}': policy_denied for policy '${String(policyId)}' has no preceding policy_checked event`,
        );
      }
      const index = unresolved.pop();
      if (index !== undefined) {
        policies[index] = { ...policies[index], decision: "denied" };
      }
    } else if (event.kind === "tool_call_started") {
      dispatches.push({
        stage: event.stageId,
        capability: event.capability,
        tool: event.toolName,
      });
    }
    if (event.kind === "run_completed" || event.kind === "run_failed") {
      terminal = event;
    }
  }

  if (terminal === null) {
    throw new Error(`vector '${vectorId}': run produced no terminal event`);
  }

  const completed = terminal.kind === "run_completed";
  const reason = metadataValue(terminal.metadata ?? {}, "reason");
  return {
    workflow: workflowId,
    ir_sha256: sha,
    vector: vectorId,
    guards,
    visits,
    transitions,
    policies,
    dispatches,
    outcome: completed
      ? "completed"
      : reason === "PolicyDeniedError"
        ? "policy-denied"
        : "error",
    error: completed ? null : { type: reason ?? "RuntimeError", message: terminal.error ?? "" },
    output: completed && visits.length > 0 ? (visits[visits.length - 1] as { output: unknown }).output : null,
  };
}

async function runVector(
  manifest: WorkflowManifest,
  vector: Vector,
  sha: string,
  slug: string,
): Promise<unknown> {
  const events: WorkflowEvent[] = [];
  const runtime = new WorkflowRuntime({
    manifest,
    tools: buildTools(manifest, vector),
    stageExecutor: scriptedExecutor(vector),
  });
  try {
    await runtime.run(vector.inputs, {
      eventSink: (event) => {
        events.push(event);
      },
    });
  } catch (error) {
    if (!(error instanceof NemoIRRuntimeError)) throw error;
    // The terminal event recorded the failure; the record is built from the
    // event stream, never from the exception's string.
  }
  return normalizeEvents(manifest.workflowId, sha, `${slug}/${vector.id}`, guardTable(manifest), events);
}

/**
 * Hand the records this adapter actually observed to the generator.
 *
 * `generate_vectors.py` sets `NEMOIR_CONFORMANCE_OUT` before running this
 * file; the generator compares the written records with the Python adapter's
 * observations and only records agreement when the two sides match. Without
 * the variable (a plain `npm test`) nothing is written.
 */
function writeObservedRecords(records: unknown[]): void {
  const outPath = process.env.NEMOIR_CONFORMANCE_OUT;
  if (outPath === undefined || outPath === "") return;
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify({ schema_version: 1, records }, null, 2)}\n`, "utf8");
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("W3 P6 normalization schema mirror", () => {
  it("mirrors the checked-in JSON Schema field sets", () => {
    const recordKeys = Object.keys(NormalizedRecord.shape).sort();
    expect(recordKeys).toEqual([...NORMALIZATION_SCHEMA.required].sort());
    expect(recordKeys).toEqual(Object.keys(NORMALIZATION_SCHEMA.properties).sort());
    for (const [name, schema] of Object.entries(MIRRORED_DEFS)) {
      const def = NORMALIZATION_SCHEMA.$defs[name];
      const keys = Object.keys(schema.shape).sort();
      expect(keys, `$defs/${name}`).toEqual([...def.required].sort());
      expect(keys, `$defs/${name}`).toEqual(Object.keys(def.properties).sort());
    }
  });
});

describe("W3 P6 shared-subset cross-target conformance", () => {
  it("produces the frozen normalized decisions for both workflows", async () => {
    const inputs = readJson<InputsFile>(join(CONFORMANCE_ROOT, "inputs.json"));
    const expected = readJson<ExpectedFile>(join(CONFORMANCE_ROOT, "expected.json"));
    const records: unknown[] = [];

    for (const workflow of inputs.workflows) {
      const workflowJsonText = readFileSync(
        join(CONFORMANCE_ROOT, `${workflow.slug}.workflow.json`),
        "utf8",
      );
      const digest = irDigest(workflowJsonText);
      expect(digest, workflow.workflow_id).toBe(workflow.ir_sha256);
      const manifest = buildWorkflowManifest(decodeWorkflowIr(JSON.parse(workflowJsonText)));
      expect(manifest.workflowId).toBe(workflow.workflow_id);
      for (const vector of workflow.vectors) {
        records.push(await runVector(manifest, vector, digest, workflow.slug));
      }
    }

    for (const record of records) {
      NormalizedRecord.parse(record);
    }
    writeObservedRecords(records);
    expect(records).toEqual(expected.records);
  });

  it("pairs each vector's attempt with its own dispatch and decision", async () => {
    const inputs = readJson<InputsFile>(join(CONFORMANCE_ROOT, "inputs.json"));
    const approval = inputs.workflows.find((w) => w.workflow_id === "ApprovalPolicy");
    expect(approval).toBeDefined();
    const workflowJsonText = readFileSync(
      join(CONFORMANCE_ROOT, `${approval!.slug}.workflow.json`),
      "utf8",
    );
    const manifest = buildWorkflowManifest(decodeWorkflowIr(JSON.parse(workflowJsonText)));
    const digest = irDigest(workflowJsonText);

    for (const vector of approval!.vectors) {
      const record = NormalizedRecord.parse(
        await runVector(manifest, vector, digest, approval!.slug),
      );
      if (vector.id === "confirmed-fetch") {
        expect(record.outcome).toBe("completed");
        expect(record.policies.map((p) => p.decision)).toEqual(["allowed", "allowed"]);
        expect(record.dispatches.map((d) => `${d.capability}:${d.tool}`)).toEqual([
          "user.confirm:confirm",
          "http.fetch:fetch_url",
        ]);
      } else {
        expect(record.outcome).toBe("policy-denied");
        expect(record.output).toBeNull();
      }
      if (vector.id === "declined-confirmation") {
        expect(record.policies.map((p) => p.decision)).toEqual(["allowed", "denied"]);
        expect(record.dispatches.map((d) => d.capability)).toEqual(["user.confirm"]);
      }
      if (vector.id === "non-https-denied") {
        expect(record.policies.map((p) => p.decision)).toEqual(["denied"]);
        expect(record.dispatches).toEqual([]);
      }
    }
  });

  it("selects the first matching guard by priority on both workflows", async () => {
    const inputs = readJson<InputsFile>(join(CONFORMANCE_ROOT, "inputs.json"));
    const guardPriority = inputs.workflows.find((w) => w.workflow_id === "GuardPriority");
    expect(guardPriority).toBeDefined();
    const workflowJsonText = readFileSync(
      join(CONFORMANCE_ROOT, `${guardPriority!.slug}.workflow.json`),
      "utf8",
    );
    const manifest = buildWorkflowManifest(decodeWorkflowIr(JSON.parse(workflowJsonText)));
    const digest = irDigest(workflowJsonText);
    const byId = new Map(guardPriority!.vectors.map((v) => [v.id, v]));

    const overlapping = NormalizedRecord.parse(
      await runVector(manifest, byId.get("overlapping-guards")!, digest, guardPriority!.slug),
    );
    expect(overlapping.transitions[0]).toEqual({
      from: "Classify",
      to: "Accept",
      priority: 0,
      reason: "explicit_transition",
    });
    expect(overlapping.visits.map((v) => v.stage)).toEqual([
      "Classify",
      "Accept",
      "Inspect",
      "Finalize",
    ]);

    const skipped = NormalizedRecord.parse(
      await runVector(
        manifest,
        byId.get("optional-detail-missing")!,
        digest,
        guardPriority!.slug,
      ),
    );
    expect(skipped.transitions[1]).toEqual({
      from: "Accept",
      to: "Finalize",
      priority: 1,
      reason: "skip_next_stage_required_input_missing",
    });
    expect(skipped.visits.map((v) => v.stage)).toEqual(["Classify", "Accept", "Finalize"]);

    const fallThrough = NormalizedRecord.parse(
      await runVector(manifest, byId.get("fall-through")!, digest, guardPriority!.slug),
    );
    expect(fallThrough.transitions[0]).toEqual({
      from: "Classify",
      to: "Reject",
      priority: 2,
      reason: "explicit_transition",
    });
  });

  it("resolves repeated policy checks per invocation", () => {
    const events: WorkflowEvent[] = [
      policyChecked("policy.before"),
      policyChecked("policy.before"),
      policyDenied("policy.before"),
      runFailed(),
    ];
    const record = NormalizedRecord.parse(
      normalizeEvents("Workflow", `sha256:${"0".repeat(64)}`, "workflow/probe", [], events),
    );
    // The first invocation is allowed and only the second is denied. Marking
    // every check of a policy by the run-wide denial set misreported both.
    expect(record.policies.map((p) => p.decision)).toEqual(["allowed", "denied"]);
  });

  it("refuses a policy denial with no preceding check", () => {
    const events: WorkflowEvent[] = [policyDenied("policy.before"), runFailed()];
    expect(() =>
      normalizeEvents("Workflow", `sha256:${"0".repeat(64)}`, "workflow/probe", [], events),
    ).toThrow(/policy_denied for policy 'policy\.before' has no preceding policy_checked/);
  });
});

function probeEvent(
  kind: WorkflowEvent["kind"],
  fields: Partial<WorkflowEvent> = {},
): WorkflowEvent {
  return {
    kind,
    runId: "conformance-probe",
    sequence: 0,
    timestamp: "2026-09-30T00:00:00Z",
    ...fields,
  };
}

function policyChecked(policyId: string): WorkflowEvent {
  return probeEvent("policy_checked", {
    stageId: "Fetch",
    capability: "http.fetch",
    metadata: { policy_id: policyId, policy_kind: "before" },
  });
}

function policyDenied(policyId: string): WorkflowEvent {
  return probeEvent("policy_denied", {
    stageId: "Fetch",
    capability: "http.fetch",
    metadata: { policy_id: policyId },
  });
}

function runFailed(): WorkflowEvent {
  return probeEvent("run_failed", {
    stageId: "Fetch",
    metadata: { reason: "PolicyDeniedError" },
    error: "denied",
  });
}
