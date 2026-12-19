/**
 * NemoIR Web Runtime — raw IR JSON decoder.
 *
 * Strict zod schema that decodes the `workflow.json` emitted by
 * `nemo compile --target web`. The JSON uses serde's snake_case field
 * names and `kind`-tagged unions, matching `compiler/crates/nemoir-ir/src/lib.rs`.
 *
 * This module only validates structure + web-target defensiveness. It does
 * not replicate the full graph reachability / type-checking that the Rust
 * `nemoir_ir::validate` does — that runs at compile time. Here we defensively
 * reject web-incompatible constructs (`path` types, `fs.*`/`os.shell`
 * capabilities, deterministic `tool` stages) so a hand-authored manifest
 * cannot bypass the compile-time contract.
 */

import { z } from "zod";
import {
  isWebAllowedCapability,
  WEB_DETERMINISTIC_ONLY_CAPABILITIES,
} from "./capabilities.js";
import {
  isDynamicJsonArg,
  isJsonContainerKind,
  jsonArgPath,
  jsonLiteralIssue,
} from "./json-args.js";

// ---------------------------------------------------------------------------
// Raw IR JSON types (snake_case, matching serde output)
// ---------------------------------------------------------------------------

export const RefJson = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("input"),
    name: z.string(),
  }),
  z.object({
    kind: z.literal("node_output"),
    node: z.string(),
    field: z.string(),
  }),
  z.object({
    kind: z.literal("bound"),
    name: z.string(),
  }),
]);
export type RefJson = z.infer<typeof RefJson>;

export type ExprJson =
  | { kind: "not"; expr: ExprJson }
  | { kind: "method_call"; receiver: ExprJson; method: string; args?: ExprJson[] }
  | { kind: "ref"; ref: RefJson }
  | { kind: "literal"; type: string; value?: unknown }
  | { kind: "and"; exprs?: ExprJson[] }
  | { kind: "or"; exprs?: ExprJson[] }
  | { kind: "compare"; op: string; left: ExprJson; right: ExprJson }
  | { kind: "binop"; op: string; left: ExprJson; right: ExprJson }
  | { kind: "json_object"; fields: Record<string, ExprJson> }
  | { kind: "json_array"; items: ExprJson[] };

/**
 * Decode a `json_object` expression's `fields` map.
 *
 * `z.record` assigns decoded entries onto a fresh object and silently drops a
 * `__proto__` key, so a JSON object with that ordinary data key would lose it.
 * This decoder walks the raw object's own keys and rebuilds the map with
 * `Object.fromEntries`, which defines each key as an own data property.
 */
const JsonObjectFieldsJson = z.unknown().transform((raw, ctx) => {
  if (!isPlainJsonObject(raw)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "json_object fields must be a JSON object",
    });
    return z.NEVER;
  }
  const entries: [string, ExprJson][] = [];
  let ok = true;
  for (const key of Object.keys(raw)) {
    const parsed = ExprJson.safeParse(raw[key]);
    if (!parsed.success) {
      ok = false;
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key, ...issue.path],
          message: issue.message,
        });
      }
      continue;
    }
    entries.push([key, parsed.data]);
  }
  if (!ok) return z.NEVER;
  return Object.fromEntries(entries) as Record<string, ExprJson>;
});

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export const ExprJson: z.ZodType<ExprJson, z.ZodTypeDef, unknown> = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("not"),
    expr: z.lazy(() => ExprJson),
  }),
  z.object({
    kind: z.literal("method_call"),
    receiver: z.lazy(() => ExprJson),
    method: z.string(),
    args: z.array(z.lazy(() => ExprJson)).default([]),
  }),
  z.object({
    kind: z.literal("ref"),
    ref: RefJson,
  }),
  z.object({
    kind: z.literal("literal"),
    type: z.string(),
    // Literals may carry structured values (objects/arrays) for `json`-typed
    // exec params; the DSL emits these natively (grammar `json_value`), so the
    // decoder accepts any JSON value here rather than only scalars.
    value: z.unknown(),
  }),
  z.object({
    kind: z.literal("and"),
    exprs: z.array(z.lazy(() => ExprJson)).default([]),
  }),
  z.object({
    kind: z.literal("or"),
    exprs: z.array(z.lazy(() => ExprJson)).default([]),
  }),
  z.object({
    kind: z.literal("compare"),
    op: z.string(),
    left: z.lazy(() => ExprJson),
    right: z.lazy(() => ExprJson),
  }),
  z.object({
    kind: z.literal("binop"),
    op: z.string(),
    left: z.lazy(() => ExprJson),
    right: z.lazy(() => ExprJson),
  }),
  // Dynamic JSON containers. They are valid only as the `input` argument of
  // a `browser.js.run` stage and only when the subtree embeds a reference;
  // static JSON stays an ordinary `literal` with type `json`. Placement is
  // enforced by `validateForWeb`.
  z.object({
    kind: z.literal("json_object"),
    fields: JsonObjectFieldsJson,
  }),
  z.object({
    kind: z.literal("json_array"),
    items: z.array(z.lazy(() => ExprJson)),
  }),
]);

export const GuardJson = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("always") }),
  z.object({ kind: z.literal("has_value"), ref: RefJson }),
  z.object({ kind: z.literal("missing"), ref: RefJson }),
  z.object({ kind: z.literal("eq"), left: ExprJson, right: ExprJson }),
  z.object({ kind: z.literal("if"), cond: ExprJson }),
]);
export type GuardJson = z.infer<typeof GuardJson>;

// BindArg has kind="arg" and a name, linking a trigger param to a bound var
export const BindArgJson = z.object({
  kind: z.literal("arg"),
  name: z.string(),
});

// ArgValue for RequiredCapability.args is { kind: "ref", ref: RefJson }
export const ArgValueJson = z.object({
  kind: z.literal("ref"),
  ref: RefJson,
});

export const StageExecutionJson = z.object({
  kind: z.literal("model").or(z.literal("tool")),
  capability: z.string().optional(),
  args: z.record(z.string(), ExprJson).optional(),
}).default({ kind: "model" as const });

export const ReadJson = z.object({
  ref: RefJson,
  optional: z.boolean(),
  origin: z.string().default(""),
});

export const WriteJson = z.object({
  name: z.string(),
  type: z.string(),
  optional: z.boolean(),
});

export const TransitionJson = z.object({
  to: z.string(),
  priority: z.number(),
  reason: z.string(),
  guard: GuardJson,
});

export const StageCapabilityJson = z.object({
  capability: z.string(),
});

export const NodeJson = z.object({
  id: z.string(),
  annotations: z.array(z.string()).default([]),
  prompt: z.string(),
  reads: z.array(ReadJson),
  writes: z.array(WriteJson),
  requires: z.array(StageCapabilityJson),
  transitions: z.array(TransitionJson),
  execution: StageExecutionJson,
});

export const TriggerJson = z.object({
  capability: z.string(),
  bind: z.record(z.string(), BindArgJson).default({}),
});

export const RequiredCapabilityJson = z.object({
  capability: z.string(),
  args: z.record(z.string(), ArgValueJson).default({}),
});

export const PolicyJson = z.object({
  id: z.string(),
  kind: z.string(),
  trigger: TriggerJson,
  requires: z.array(RequiredCapabilityJson).optional(),
  condition: ExprJson.nullable().optional(),
});

export const InputJson = z.object({
  id: z.string(),
  type: z.string(),
});

export const WorkflowIrJson = z.object({
  ir_version: z.string(),
  kind: z.string(),
  source: z.object({
    frontend: z.string(),
    file: z.string(),
  }),
  workflow: z.object({
    id: z.string(),
    entry: z.string(),
    exits: z.array(z.string()),
    transition_semantics: z.object({
      selection: z.string(),
      no_match: z.string(),
    }),
  }),
  inputs: z.array(InputJson),
  capabilities: z.array(z.string()),
  policies: z.array(PolicyJson),
  nodes: z.array(NodeJson),
});
export type WorkflowIrJson = z.infer<typeof WorkflowIrJson>;

// ---------------------------------------------------------------------------
// Web-target defensiveness checks (post-decode)
// ---------------------------------------------------------------------------

/** Check whether an IR type string references the `path` type. */
function typeUsesPath(ty: string): boolean {
  return ty.includes("path");
}

/**
 * The dynamic-code capability must be paired with an inspectable approval
 * policy. The runtime uses the bound `code` value to render the source in the
 * generated UI's `user.confirm` prompt.
 */
function isSandboxApprovalPolicy(policy: z.infer<typeof PolicyJson>): boolean {
  if (policy.kind !== "before" || policy.trigger.capability !== "browser.js.sandbox") {
    return false;
  }
  const codeBinding = policy.trigger.bind.code;
  if (!codeBinding || codeBinding.kind !== "arg" || codeBinding.name !== "code") {
    return false;
  }
  return (policy.requires ?? []).some(
    (req) => req.capability === "user.confirm" && Object.keys(req.args).length === 0,
  );
}

export interface WebValidationIssue {
  readonly path: string;
  readonly message: string;
}

type NodeJsonT = z.infer<typeof NodeJson>;
type WriteInfo = { type: string; optional: boolean };

/** Direct sub-expressions of an expression, for structural walks. */
function childExprs(expr: ExprJson): ExprJson[] {
  switch (expr.kind) {
    case "not":
      return [expr.expr];
    case "method_call":
      return [expr.receiver, ...(expr.args ?? [])];
    case "and":
    case "or":
      return [...(expr.exprs ?? [])];
    case "compare":
    case "binop":
      return [expr.left, expr.right];
    case "json_object":
      return Object.keys(expr.fields).map((k) => expr.fields[k]);
    case "json_array":
      return [...expr.items];
    case "ref":
    case "literal":
      return [];
  }
}

/** Report any JSON container used outside the `browser.js.run` input argument. */
function rejectMisplacedJsonContainers(
  expr: ExprJson,
  path: string,
  where: string,
  issues: WebValidationIssue[],
): void {
  if (isJsonContainerKind(expr.kind)) {
    issues.push({
      path,
      message: `${where} uses a '${expr.kind}' expression, which is only valid as the 'input' argument of a browser.js.run stage`,
    });
    return;
  }
  for (const child of childExprs(expr)) {
    rejectMisplacedJsonContainers(child, path, where, issues);
  }
}

/**
 * Validate the `input` argument of a `browser.js.run` stage.
 *
 * Accepts JSON literals, refs, and `json_object`/`json_array` containers that
 * embed at least one ref. Every ref must resolve when the stage runs: a
 * declared workflow input, or a declared output of another stage that this
 * stage reads. Policy-local bound refs are rejected. Returns whether the
 * expression contains a ref.
 */
function validateJsRunInputExpr(
  node: NodeJsonT,
  expr: ExprJson,
  segments: (string | number)[],
  inputTypes: ReadonlyMap<string, string>,
  writesPerNode: ReadonlyMap<string, ReadonlyMap<string, WriteInfo>>,
  issues: WebValidationIssue[],
): boolean {
  const path = `nodes.${node.id}.execution.args.input`;
  const at = jsonArgPath("input", segments);
  const prefix = `deterministic stage "${node.id}" (capability browser.js.run) ${at}`;
  switch (expr.kind) {
    case "literal": {
      const issue = jsonLiteralIssue(expr.type, expr.value);
      if (issue !== null) {
        issues.push({ path, message: `${prefix}: ${issue}` });
      } else if (segments.length > 0 && expr.type !== "json") {
        issues.push({ path, message: `${prefix}: nested literals must use type 'json'` });
      }
      return false;
    }
    case "ref": {
      const ref = expr.ref;
      if (ref.kind === "bound") {
        issues.push({
          path,
          message: `${prefix} references bound variable '${ref.name}', which exists only inside policies`,
        });
      } else if (ref.kind === "input") {
        if (!inputTypes.has(ref.name)) {
          issues.push({
            path,
            message: `${prefix} references undeclared workflow input '${ref.name}'`,
          });
        }
      } else if (ref.node === node.id) {
        issues.push({
          path,
          message: `${prefix} references its own output '${ref.node}.${ref.field}', which is not available while the stage runs`,
        });
      } else if (writesPerNode.get(ref.node)?.get(ref.field) === undefined) {
        issues.push({
          path,
          message: `${prefix} references undeclared stage output '${ref.node}.${ref.field}'`,
        });
      } else if (
        !node.reads.some(
          (r) => r.ref.kind === "node_output" && r.ref.node === ref.node && r.ref.field === ref.field,
        )
      ) {
        issues.push({
          path,
          message: `${prefix} references '${ref.node}.${ref.field}', which is not among the stage's reads`,
        });
      }
      return true;
    }
    case "json_object":
    case "json_array": {
      let hasRef = false;
      if (expr.kind === "json_object") {
        for (const key of Object.keys(expr.fields)) {
          if (validateJsRunInputExpr(node, expr.fields[key], [...segments, key], inputTypes, writesPerNode, issues)) {
            hasRef = true;
          }
        }
      } else {
        expr.items.forEach((item, i) => {
          if (validateJsRunInputExpr(node, item, [...segments, i], inputTypes, writesPerNode, issues)) {
            hasRef = true;
          }
        });
      }
      if (!hasRef) {
        issues.push({
          path,
          message: `${prefix}: '${expr.kind}' contains no references; encode static JSON as a literal of type 'json'`,
        });
      }
      return hasRef;
    }
    default:
      issues.push({
        path,
        message: `${prefix}: expression kind '${expr.kind}' is not a JSON value; use a JSON literal, a ref, or a json_object/json_array container`,
      });
      return false;
  }
}

/**
 * Defensively reject web-incompatible constructs in a decoded IR.
 *
 * This mirrors `nemoir_backend_web::validate_for_web` as a runtime
 * backstop: if someone hand-authors a `workflow.json` with `path` types
 * or `fs.*` capabilities, the runtime rejects it at load time.
 */
export function validateForWeb(ir: WorkflowIrJson): WebValidationIssue[] {
  const issues: WebValidationIssue[] = [];

  // Resolve input types by name (inputs are never optional in the IR).
  const inputTypes = new Map<string, string>(
    ir.inputs.map((inp) => [inp.id, inp.type]),
  );
  // Resolve node output writes as node -> (field -> write).
  const writesPerNode = new Map<string, Map<string, WriteInfo>>();
  for (const node of ir.nodes) {
    const writes = new Map<string, WriteInfo>();
    for (const w of node.writes) {
      writes.set(w.name, { type: w.type, optional: w.optional });
    }
    writesPerNode.set(node.id, writes);
  }

  // Top-level capabilities
  for (const cap of ir.capabilities) {
    if (!isWebAllowedCapability(cap)) {
      issues.push({
        path: "capabilities",
        message: `capability "${cap}" is not supported on the web target`,
      });
    }
  }

  // Inputs: reject path
  for (const inp of ir.inputs) {
    if (typeUsesPath(inp.type)) {
      issues.push({
        path: `inputs.${inp.id}`,
        message: `input "${inp.id}" has unsupported type "${inp.type}" on the web target`,
      });
    }
  }

  // Nodes
  for (const node of ir.nodes) {
    // Writes: reject path
    for (const w of node.writes) {
      if (typeUsesPath(w.type)) {
        issues.push({
          path: `nodes.${node.id}.writes.${w.name}`,
          message: `write "${w.name}" has unsupported type "${w.type}" on the web target`,
        });
      }
    }
    // Requires: only user.elicit / user.confirm
    for (const req of node.requires) {
      if (!isWebAllowedCapability(req.capability)) {
        issues.push({
          path: `nodes.${node.id}.requires`,
          message: `stage "${node.id}" requires unsupported capability "${req.capability}"`,
        });
      }
    }
    // Deterministic tool stages: allowed only for browser-supported capabilities
    if (node.execution.kind === "tool" && node.execution.capability) {
      if (!isWebAllowedCapability(node.execution.capability) &&
          !WEB_DETERMINISTIC_ONLY_CAPABILITIES.includes(node.execution.capability)) {
        issues.push({
          path: `nodes.${node.id}.execution`,
          message: `deterministic stage "${node.id}" uses capability "${node.execution.capability}" which is not supported on the web target`,
        });
      }
      // browser.js.run code must be a compile-time string literal.
      if (node.execution.capability === "browser.js.run") {
        const codeExpr = node.execution.args?.["code"];
        if (!codeExpr) {
          issues.push({
            path: `nodes.${node.id}.execution.args`,
            message: `deterministic stage "${node.id}" (capability browser.js.run) is missing the required 'code' argument`,
          });
        } else if (codeExpr.kind !== "literal" || codeExpr.type !== "string") {
          issues.push({
            path: `nodes.${node.id}.execution.args.code`,
            message: `deterministic stage "${node.id}" (capability browser.js.run) requires a literal string for the 'code' argument; input/output refs are not allowed`,
          });
        }
      }

      // browser.js.sandbox is the deliberately dynamic path. Its source may
      // be a string literal, workflow input, or prior stage output; never an
      // arbitrary expression. The catalog declares `code: String`, so the
      // referenced value must resolve to a non-optional string. The mandatory
      // approval policy is checked below.
      if (node.execution.capability === "browser.js.sandbox") {
        const codeExpr = node.execution.args?.["code"];
        if (!codeExpr) {
          issues.push({
            path: `nodes.${node.id}.execution.args`,
            message: `deterministic stage "${node.id}" (capability browser.js.sandbox) is missing the required 'code' argument`,
          });
        } else if (
          !(
            (codeExpr.kind === "literal" && codeExpr.type === "string") ||
            codeExpr.kind === "ref"
          )
        ) {
          issues.push({
            path: `nodes.${node.id}.execution.args.code`,
            message: `deterministic stage "${node.id}" (capability browser.js.sandbox) requires 'code' to be a string literal or input/output ref`,
          });
        } else if (codeExpr.kind === "ref") {
          const ref = codeExpr.ref;
          if (ref.kind === "input") {
            const ty = inputTypes.get(ref.name ?? "");
            if (ty !== undefined && ty !== "string") {
              issues.push({
                path: `nodes.${node.id}.execution.args.code`,
                message: `deterministic stage "${node.id}" (capability browser.js.sandbox) 'code' must resolve to a non-optional string, but input '${ref.name}' has type '${ty}'`,
              });
            }
          } else if (ref.kind === "node_output") {
            const w = writesPerNode
              .get(ref.node ?? "")
              ?.get(ref.field ?? "");
            if (
              w !== undefined &&
              !(w.type === "string" && !w.optional)
            ) {
              issues.push({
                path: `nodes.${node.id}.execution.args.code`,
                message: `deterministic stage "${node.id}" (capability browser.js.sandbox) 'code' must resolve to a non-optional string, but output '${ref.node}.${ref.field}' has type '${w.type}${w.optional ? "?" : ""}'`,
              });
            }
          }
        }
      }

      // browser.js.run input: a JSON value, possibly assembled from refs.
      if (node.execution.capability === "browser.js.run") {
        const inputExpr = node.execution.args?.["input"];
        if (inputExpr) {
          validateJsRunInputExpr(node, inputExpr, [], inputTypes, writesPerNode, issues);
        } else {
          issues.push({
            path: `nodes.${node.id}.execution.args.input`,
            message: `deterministic stage "${node.id}" (capability browser.js.run) requires an 'input' argument`,
          });
        }
      }
    }
    // JSON containers are valid only as the browser.js.run input argument.
    for (const [argName, argExpr] of Object.entries(node.execution.args ?? {})) {
      if (
        node.execution.kind === "tool" &&
        isDynamicJsonArg(node.execution.capability ?? "", argName)
      ) {
        continue;
      }
      rejectMisplacedJsonContainers(
        argExpr,
        `nodes.${node.id}.execution.args.${argName}`,
        `exec arg '${argName}' of stage "${node.id}"`,
        issues,
      );
    }
    node.transitions.forEach((t, i) => {
      const guardExprs =
        t.guard.kind === "eq" ? [t.guard.left, t.guard.right] : t.guard.kind === "if" ? [t.guard.cond] : [];
      for (const e of guardExprs) {
        rejectMisplacedJsonContainers(
          e,
          `nodes.${node.id}.transitions.${i}`,
          `transition guard of stage "${node.id}"`,
          issues,
        );
      }
    });
    // Reject deterministic-only capabilities in model stages
    if (node.execution.kind === "model") {
      for (const req of node.requires) {
        if (WEB_DETERMINISTIC_ONLY_CAPABILITIES.includes(req.capability)) {
          issues.push({
            path: `nodes.${node.id}.requires`,
            message: `stage "${node.id}" requires capability "${req.capability}" which is only allowed in deterministic (exec:) stages`,
          });
        }
      }
    }
  }

  // Policies
  for (const policy of ir.policies) {
    if (policy.condition) {
      rejectMisplacedJsonContainers(
        policy.condition,
        `policies.${policy.id}.condition`,
        `condition of policy "${policy.id}"`,
        issues,
      );
    }
    if (!isWebAllowedCapability(policy.trigger.capability)) {
      issues.push({
        path: `policies.${policy.id}`,
        message: `policy "${policy.id}" triggers unsupported capability "${policy.trigger.capability}"`,
      });
    }
    // Deterministic-only capabilities cannot be used in policies
    if (
      WEB_DETERMINISTIC_ONLY_CAPABILITIES.includes(policy.trigger.capability) &&
      policy.trigger.capability !== "browser.js.sandbox"
    ) {
      issues.push({
        path: `policies.${policy.id}`,
        message: `policy "${policy.id}" triggers capability "${policy.trigger.capability}" which is deterministic-stage-only and cannot be used in policies`,
      });
    }
    if (
      policy.trigger.capability === "browser.js.sandbox" &&
      !isSandboxApprovalPolicy(policy)
    ) {
      issues.push({
        path: `policies.${policy.id}`,
        message: `policy "${policy.id}" must approve browser.js.sandbox with \`before browser.js.sandbox(code) requires user.confirm\``,
      });
    }
    if (policy.requires) {
      for (const req of policy.requires) {
        if (!isWebAllowedCapability(req.capability)) {
          issues.push({
            path: `policies.${policy.id}.requires`,
            message: `policy "${policy.id}" requires unsupported capability "${req.capability}"`,
          });
        }
        if (WEB_DETERMINISTIC_ONLY_CAPABILITIES.includes(req.capability)) {
          issues.push({
            path: `policies.${policy.id}.requires`,
            message: `policy "${policy.id}" requires capability "${req.capability}" which is deterministic-stage-only and cannot be used in policies`,
          });
        }
      }
    }
  }

  const sandboxIsUsed = ir.nodes.some(
    (node) => node.execution.kind === "tool" && node.execution.capability === "browser.js.sandbox",
  );
  if (sandboxIsUsed && !ir.policies.some(isSandboxApprovalPolicy)) {
    issues.push({
      path: "policies",
      message: "browser.js.sandbox requires an explicit approval policy: `before browser.js.sandbox(code) requires user.confirm`",
    });
  }
  if (sandboxIsUsed && !ir.capabilities.includes("user.confirm")) {
    issues.push({
      path: "capabilities",
      message: "browser.js.sandbox requires user.confirm to be declared in top-level capabilities",
    });
  }

  return issues;
}

/**
 * Decode and web-validate raw IR JSON.
 *
 * @throws {Error} if zod parsing fails or web-target checks fail.
 */
export function decodeWorkflowIr(raw: unknown): WorkflowIrJson {
  const ir = WorkflowIrJson.parse(raw);
  const issues = validateForWeb(ir);
  if (issues.length > 0) {
    const messages = issues.map((i) => `${i.path}: ${i.message}`);
    throw new Error(
      `workflow is not compatible with the web target:\n${messages.join("\n")}`,
    );
  }
  return ir;
}
