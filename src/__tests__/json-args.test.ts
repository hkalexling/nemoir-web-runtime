/**
 * JSON argument values for `browser.js.run` input.
 *
 * End-to-end through `WorkflowAgent`: IR decode and web validation, manifest
 * conversion, deterministic resolution, policy/tool dispatch, and a worker
 * stand-in that runs the generated worker body (`new Function("input", code)`)
 * behind structured-clone message boundaries, as a real dedicated Worker
 * does.
 *
 * Wire format under test:
 * - static values: `{"kind":"literal","type":"json","value":<any JSON>}`
 * - references: `{"kind":"ref","ref":{...}}`
 * - dynamic containers embedding refs:
 *   `{"kind":"json_object","fields":{"k":Expr}}`, `{"kind":"json_array","items":[Expr]}`
 */

import { describe, expect, it } from "vitest";

import { WorkflowAgent } from "../agent.js";
import { DeterministicStageExecutor } from "../deterministic.js";
import { DataUnavailableError } from "../errors.js";
import { evaluateGuard } from "../evaluator.js";
import { decodeWorkflowIr, validateForWeb, WorkflowIrJson } from "../ir.js";
import { buildWorkflowManifest, type ExprSpec } from "../manifest.js";
import { replayTrace } from "../replay.js";
import type { StageContext } from "../runtime.js";
import { ToolRegistry, type Tool } from "../tools.js";
import { TraceRecorder } from "../trace.js";
import { makeStage } from "./helpers.js";

// ---------------------------------------------------------------------------
// Worker stand-in
// ---------------------------------------------------------------------------

/**
 * Runs the same body as the generated `src/js.worker.ts`, cloning the message
 * in and the result out with `structuredClone` like `postMessage` does.
 */
class InterpreterWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminated = false;
  constructor(private readonly log: unknown[]) {}

  postMessage(message: unknown): void {
    const data = structuredClone(message) as { code: string; input: unknown };
    this.log.push(data);
    setTimeout(async () => {
      let result: unknown;
      try {
        const fn = new Function("input", data.code);
        result = await fn(data.input);
      } catch (err) {
        result = { __error: err instanceof Error ? err.message : String(err) };
      }
      if (!this.terminated) this.onmessage?.({ data: structuredClone(result) } as MessageEvent);
    }, 0);
  }

  terminate(): void {
    this.terminated = true;
  }

  addEventListener(): void {}
  removeEventListener(): void {}
}

function workerFactory(log: unknown[]): () => Worker {
  return () => new InterpreterWorker(log) as unknown as Worker;
}

// ---------------------------------------------------------------------------
// IR builders
// ---------------------------------------------------------------------------

/** Reports what the worker received, including own `__proto__` keys. */
const ECHO_CODE = [
  "return {",
  "  seen: input,",
  "  wire: JSON.stringify(input),",
  "  kind: input === null ? 'null' : Array.isArray(input) ? 'array' : typeof input,",
  "};",
].join("\n");

const lit = (value: unknown) => ({ kind: "literal", type: "json", value });
const inputRef = (name: string) => ({ kind: "ref", ref: { kind: "input", name } });
const outRef = (node: string, field: string) => ({
  kind: "ref",
  ref: { kind: "node_output", node, field },
});
const obj = (fields: Record<string, unknown>) => ({ kind: "json_object", fields });
const arr = (...items: unknown[]) => ({ kind: "json_array", items });

const ECHO_WRITES = [
  { name: "seen", type: "json", optional: false },
  { name: "wire", type: "string", optional: false },
  { name: "kind", type: "string", optional: false },
];

interface IrOptions {
  readonly inputs?: { id: string; type: string }[];
  /** Extra fields merged into the `Run` node. */
  readonly run?: Record<string, unknown>;
  /** Include a `Prep` stage before `Run` that produces outputs. */
  readonly prep?: { code: string; writes: { name: string; type: string; optional: boolean }[] };
  readonly reads?: unknown[];
  readonly policies?: unknown[];
  readonly capabilities?: string[];
}

/**
 * A deterministic-only web workflow: optional `Prep` js.run stage, then a
 * `Run` js.run stage whose `input` argument is `inputExpr`.
 */
function jsRunIr(inputExpr: unknown, opts: IrOptions = {}): Record<string, unknown> {
  const nodes: Record<string, unknown>[] = [];
  if (opts.prep) {
    nodes.push({
      id: "Prep",
      annotations: ["entry"],
      prompt: "",
      reads: [],
      writes: opts.prep.writes,
      requires: [{ capability: "browser.js.run" }],
      transitions: [{ to: "Run", priority: 0, reason: "fallthrough", guard: { kind: "always" } }],
      execution: {
        kind: "tool",
        capability: "browser.js.run",
        args: { code: { kind: "literal", type: "string", value: opts.prep.code }, input: lit({}) },
      },
    });
  }
  nodes.push({
    id: "Run",
    annotations: opts.prep ? ["exit"] : ["entry", "exit"],
    prompt: "",
    reads: opts.reads ?? [],
    writes: ECHO_WRITES,
    requires: [{ capability: "browser.js.run" }],
    transitions: [],
    execution: {
      kind: "tool",
      capability: "browser.js.run",
      args: { code: { kind: "literal", type: "string", value: ECHO_CODE }, input: inputExpr },
    },
    ...(opts.run ?? {}),
  });
  return {
    ir_version: "0.2",
    kind: "workflow_ir",
    source: { frontend: "test", file: "json-args.nemo" },
    workflow: {
      id: "JsonArgs",
      entry: opts.prep ? "Prep" : "Run",
      exits: ["Run"],
      transition_semantics: { selection: "first_match_by_priority", no_match: "error_unless_exit" },
    },
    inputs: opts.inputs ?? [
      { id: "essay", type: "string" },
      { id: "doc", type: "json" },
      { id: "n", type: "number" },
      { id: "flag", type: "bool" },
    ],
    capabilities: opts.capabilities ?? ["browser.js.run"],
    policies: opts.policies ?? [],
    nodes,
  };
}

/** Round-trip through JSON text so `__proto__` keys are own data, as in a fetched workflow.json. */
function asWire(ir: unknown): unknown {
  return JSON.parse(JSON.stringify(ir));
}

const PREP = {
  code: "return { title: 'Draft', tags: ['a', 'b'], meta: { words: 3 } };",
  writes: [
    { name: "title", type: "string", optional: false },
    { name: "tags", type: "json", optional: false },
    { name: "meta", type: "json", optional: false },
    { name: "missing", type: "string", optional: true },
  ],
};
const prepReads = (...fields: string[]) =>
  fields.map((field) => ({ ref: { kind: "node_output", node: "Prep", field }, optional: field === "missing", origin: "exec_arg" }));

async function runEcho(
  ir: unknown,
  inputs: Record<string, unknown>,
  log: unknown[] = [],
): Promise<{ seen: unknown; wire: string; kind: string }> {
  const agent = new WorkflowAgent(ir, { browserTools: { jsWorkerFactory: workerFactory(log) } });
  const result = await agent.run(inputs);
  return result.output as { seen: unknown; wire: string; kind: string };
}

function issuesFor(ir: unknown): string[] {
  return validateForWeb(WorkflowIrJson.parse(ir)).map((i) => i.message);
}

const BASE_INPUTS = { essay: "An essay.", doc: { title: "T" }, n: 2, flag: true };

// ---------------------------------------------------------------------------
// Static JSON literals
// ---------------------------------------------------------------------------

describe("browser.js.run input: static JSON literals", () => {
  const cases: [string, unknown, string][] = [
    ["object", { a: 1, nested: { b: [true, null] } }, "object"],
    ["array", [1, "two", { three: 3 }], "array"],
    ["number", 42.5, "number"],
    ["zero", 0, "number"],
    ["boolean", false, "boolean"],
    ["null", null, "null"],
    ["empty string", "", "string"],
  ];
  for (const [label, value, kind] of cases) {
    it(`passes a ${label} literal through unchanged`, async () => {
      const out = await runEcho(asWire(jsRunIr(lit(value))), BASE_INPUTS);
      expect(out.kind).toBe(kind);
      expect(out.seen).toEqual(value);
      expect(out.wire).toBe(JSON.stringify(value));
    });
  }

  it("passes a string literal as a string and never parses it as JSON", async () => {
    const text = '{"a":1}';
    const out = await runEcho(asWire(jsRunIr(lit(text))), BASE_INPUTS);
    expect(out.kind).toBe("string");
    expect(out.seen).toBe(text);
  });

  it("accepts a string literal tagged 'string' as the same string", async () => {
    const out = await runEcho(
      asWire(jsRunIr({ kind: "literal", type: "string", value: "[1,2]" })),
      BASE_INPUTS,
    );
    expect(out.kind).toBe("string");
    expect(out.seen).toBe("[1,2]");
  });

  it("treats expression-shaped JSON data as data, not code", async () => {
    const lookalike = {
      kind: "ref",
      ref: { kind: "input", name: "essay" },
      template: "{{essay}}",
      at: "@essay",
      container: { kind: "json_object", fields: { x: { kind: "ref", ref: { kind: "input", name: "n" } } } },
    };
    const out = await runEcho(asWire(jsRunIr(lit(lookalike))), BASE_INPUTS);
    expect(out.seen).toEqual(lookalike);
  });

  it("keeps a __proto__ data key in a literal", async () => {
    const ir = JSON.parse(
      JSON.stringify(jsRunIr(lit("PLACEHOLDER"))).replace(
        '"value":"PLACEHOLDER"',
        '"value":{"__proto__":{"polluted":true},"ok":1}',
      ),
    );
    const out = await runEcho(ir, BASE_INPUTS);
    expect(out.wire).toBe('{"__proto__":{"polluted":true},"ok":1}');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("does not let a tool mutate the manifest literal across runs", async () => {
    const seen: unknown[] = [];
    const mutating: Tool = {
      name: "mutating_js_run",
      capability: "browser.js.run",
      description: "records then mutates its input",
      inputSchema: { code: "string", input: "json" },
      handler: async (args) => {
        const input = args.input as { list: unknown[] };
        seen.push(JSON.stringify(input));
        input.list.push("mutated");
        return { seen: input, wire: "", kind: "object" };
      },
    };
    const agent = new WorkflowAgent(asWire(jsRunIr(lit({ list: [1] }))), { tools: [mutating] });
    await agent.run(BASE_INPUTS);
    await agent.run(BASE_INPUTS);
    expect(seen).toEqual(['{"list":[1]}', '{"list":[1]}']);
  });
});

// ---------------------------------------------------------------------------
// References and dynamic containers
// ---------------------------------------------------------------------------

describe("browser.js.run input: references and dynamic containers", () => {
  it("passes a referenced string input as a string", async () => {
    const out = await runEcho(asWire(jsRunIr(inputRef("essay"))), {
      ...BASE_INPUTS,
      essay: '{"looks":"like json"}',
    });
    expect(out.kind).toBe("string");
    expect(out.seen).toBe('{"looks":"like json"}');
  });

  it("passes a referenced json input with its types intact", async () => {
    const doc = { count: 3, ratio: 0.5, ok: false, none: null, list: [1, "x", [2]] };
    const out = await runEcho(asWire(jsRunIr(inputRef("doc"))), { ...BASE_INPUTS, doc });
    expect(out.seen).toEqual(doc);
  });

  it("assembles an object with embedded input refs and static members", async () => {
    const expr = obj({
      essay: inputRef("essay"),
      count: inputRef("n"),
      flag: inputRef("flag"),
      doc: inputRef("doc"),
      fixed: lit({ version: 2, tags: ["x"] }),
      none: lit(null),
      label: lit("static"),
    });
    const out = await runEcho(asWire(jsRunIr(expr)), BASE_INPUTS);
    expect(out.seen).toEqual({
      essay: "An essay.",
      count: 2,
      flag: true,
      doc: { title: "T" },
      fixed: { version: 2, tags: ["x"] },
      none: null,
      label: "static",
    });
    // Field order follows the IR.
    expect(Object.keys(out.seen as object)).toEqual(["essay", "count", "flag", "doc", "fixed", "none", "label"]);
  });

  it("assembles arrays and mixed nesting", async () => {
    const expr = arr(inputRef("n"), lit("two"), obj({ inner: arr(inputRef("essay"), lit([1, 2])) }), lit(null));
    const out = await runEcho(asWire(jsRunIr(expr)), BASE_INPUTS);
    expect(out.seen).toEqual([2, "two", { inner: ["An essay.", [1, 2]] }, null]);
  });

  it("nests containers to arbitrary depth", async () => {
    const depth = 200;
    let expr: unknown = inputRef("essay");
    let expected: unknown = "An essay.";
    for (let i = 0; i < depth; i += 1) {
      expr = i % 2 === 0 ? obj({ [`k${i}`]: expr }) : arr(lit(i), expr);
      expected = i % 2 === 0 ? { [`k${i}`]: expected } : [i, expected];
    }
    const out = await runEcho(asWire(jsRunIr(expr)), BASE_INPUTS);
    expect(out.seen).toEqual(expected);
  });

  it("resolves prior stage outputs declared in the stage's reads", async () => {
    const expr = obj({ title: outRef("Prep", "title"), tags: outRef("Prep", "tags"), meta: obj({ m: outRef("Prep", "meta") }) });
    const ir = asWire(jsRunIr(expr, { prep: PREP, reads: prepReads("title", "tags", "meta") }));
    const out = await runEcho(ir, BASE_INPUTS);
    expect(out.seen).toEqual({ title: "Draft", tags: ["a", "b"], meta: { m: { words: 3 } } });
  });

  it("resolves an absent optional read to null", async () => {
    const ir = asWire(jsRunIr(obj({ missing: outRef("Prep", "missing") }), { prep: PREP, reads: prepReads("missing") }));
    const out = await runEcho(ir, BASE_INPUTS);
    expect(out.wire).toBe('{"missing":null}');
  });

  it("keeps __proto__ keys from dynamic fields and referenced values", async () => {
    const wire = JSON.stringify(jsRunIr(obj({ PLACEHOLDER: inputRef("doc"), plain: lit(1) }))).replace(
      '"PLACEHOLDER"',
      '"__proto__"',
    );
    const ir = JSON.parse(wire);
    const decoded = decodeWorkflowIr(ir);
    const fields = (decoded.nodes[0].execution.args!.input as { fields: Record<string, unknown> }).fields;
    expect(Object.keys(fields)).toEqual(["__proto__", "plain"]);
    expect(Object.getPrototypeOf(fields)).toBe(Object.prototype);

    const doc = JSON.parse('{"__proto__":{"admin":true},"x":1}');
    const out = await runEcho(ir, { ...BASE_INPUTS, doc });
    expect(out.wire).toBe('{"__proto__":{"__proto__":{"admin":true},"x":1},"plain":1}');
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });

  it("deep-copies referenced host values", async () => {
    const doc = { list: [1, 2] };
    const seen: unknown[] = [];
    const mutating: Tool = {
      name: "mutating_js_run",
      capability: "browser.js.run",
      description: "mutates its input",
      inputSchema: { code: "string", input: "json" },
      handler: async (args) => {
        const input = args.input as { d: { list: unknown[] } };
        seen.push(input.d === doc);
        input.d.list.push(3);
        return { seen: null, wire: "", kind: "object" };
      },
    };
    const agent = new WorkflowAgent(asWire(jsRunIr(obj({ d: inputRef("doc") }))), { tools: [mutating] });
    await agent.run({ ...BASE_INPUTS, doc });
    expect(seen).toEqual([false]);
    expect(doc.list).toEqual([1, 2]);
  });

  it("records and replays a traced run with a dynamic container", async () => {
    const recorder = new TraceRecorder({
      profile: "replay",
      provenance: { frontend: "test", target: "web", compilerVersion: "test", irVersion: "0.2", irSha256: `sha256:${"ab".repeat(32)}` },
      vaultPassphrase: "json-args-passphrase",
    });
    const expr = obj({ ["__proto__"]: inputRef("essay"), nested: arr(inputRef("n"), lit({ k: "v" })) });
    const agent = new WorkflowAgent(asWire(jsRunIr(expr)), { browserTools: { jsWorkerFactory: workerFactory([]) } });
    const result = await agent.run(BASE_INPUTS, { trace: recorder });
    expect((result.output as { seen: unknown }).seen).toEqual({ ["__proto__"]: "An essay.", nested: [2, { k: "v" }] });
    const report = await replayTrace(recorder.archiveBytes!, "json-args-passphrase");
    expect(report.divergences).toEqual([]);
    expect(report.matched).toBe(true);
    expect(report.replayedStatus).toBe("complete");
  });
});

// ---------------------------------------------------------------------------
// Run-time rejection
// ---------------------------------------------------------------------------

describe("browser.js.run input: run-time rejection", () => {
  it("rejects a reference to an input the host did not provide, before the worker runs", async () => {
    const log: unknown[] = [];
    const { essay: _omit, ...rest } = BASE_INPUTS;
    void _omit;
    await expect(runEcho(asWire(jsRunIr(obj({ e: inputRef("essay") }))), rest, log)).rejects.toThrow(
      /input\["e"\] .* references workflow input 'essay', which was not provided/,
    );
    expect(log).toEqual([]);
  });

  it("rejects non-JSON host values", async () => {
    for (const doc of [new Date(0), { bad: Number.NaN }, { nested: [new Map()] }, { f: undefined }]) {
      const log: unknown[] = [];
      await expect(runEcho(asWire(jsRunIr(arr(inputRef("doc")))), { ...BASE_INPUTS, doc }, log)).rejects.toThrow(
        /input\[0\] .* not JSON-safe/,
      );
      expect(log).toEqual([]);
    }
  });

  it("does not resolve prototype members as inputs", async () => {
    const ir = asWire(jsRunIr(obj({ c: inputRef("constructor") }), { inputs: [{ id: "constructor", type: "json" }] }));
    await expect(runEcho(ir, {})).rejects.toThrow(/workflow input 'constructor', which was not provided/);
  });

  it("rejects a hand-built manifest whose node_output ref is not a read", async () => {
    const stage = makeStage("Run", {
      requires: new Set(["browser.js.run"]),
      execution: {
        kind: "tool",
        capability: "browser.js.run",
        args: new Map<string, ExprSpec>([
          ["code", { kind: "literal", type: "string", value: "return {}" }],
          ["input", { kind: "json_object", fields: new Map([["t", { kind: "ref", ref: { kind: "node_output", node: "Prep", field: "title" } }]]) }],
        ]),
      },
    });
    const calls: unknown[] = [];
    const executor = new DeterministicStageExecutor({ tools: new ToolRegistry([]), toolForStage: new Map([["Run", "js_run"]]) });
    const ctx = {
      workflowId: "w",
      stage,
      inputs: {},
      readableContext: {},
      allowedCapabilities: stage.requires,
      options: {} as StageContext["options"],
      callTool: async (...a: unknown[]) => { calls.push(a); return {}; },
      eventEmitter: null,
    } as unknown as StageContext;
    await expect(executor.execute(ctx)).rejects.toThrow(/'Prep.title', which is not among the stage's reads/);
    expect(calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Decode-time validation
// ---------------------------------------------------------------------------

describe("browser.js.run input: decode-time validation", () => {
  it("accepts the canonical forms", () => {
    const ir = jsRunIr(obj({ e: inputRef("essay"), t: outRef("Prep", "title"), a: arr(lit(1), inputRef("n")) }), {
      prep: PREP,
      reads: prepReads("title"),
    });
    expect(issuesFor(ir)).toEqual([]);
  });

  it("requires input even when the code ignores it", () => {
    const ir = asWire(jsRunIr(undefined));
    expect(issuesFor(ir).some((m) => m.includes("requires an 'input' argument"))).toBe(true);
  });

  const rejected: [string, unknown, RegExp, IrOptions?][] = [
    ["a nested scalar tag", arr(inputRef("n"), { kind: "literal", type: "number", value: 1 }), /nested literals must use type 'json'/],
    ["an undeclared input", obj({ x: inputRef("nope") }), /input\["x"\] references undeclared workflow input 'nope'/],
    ["an empty input name", arr(inputRef("")), /input\[0\] references undeclared workflow input ''/],
    ["a bound variable", obj({ x: { kind: "ref", ref: { kind: "bound", name: "code" } } }), /bound variable 'code', which exists only inside policies/],
    ["an unknown stage output", obj({ x: outRef("Ghost", "f") }), /undeclared stage output 'Ghost.f'/],
    ["the stage's own output", obj({ x: outRef("Run", "seen") }), /its own output 'Run.seen'/],
    ["an output that is not read", obj({ x: outRef("Prep", "title") }), /'Prep.title', which is not among the stage's reads/, { prep: PREP }],
    ["a container without refs", obj({ a: lit(1), b: arr(lit(2)) }), /'json_object' contains no references/],
    ["an empty array container", arr(), /'json_array' contains no references/],
    ["a non-JSON expression kind", obj({ x: inputRef("essay"), y: { kind: "not", expr: lit(true) } }), /input\["y"\]: expression kind 'not' is not a JSON value/],
    ["a top-level non-JSON expression", { kind: "binop", op: "add", left: inputRef("n"), right: lit(1) }, /input: expression kind 'binop' is not a JSON value/],
    ["a mistyped literal", obj({ x: inputRef("essay"), y: { kind: "literal", type: "string", value: { a: 1 } } }), /literal of type 'string' must carry a string value/],
    ["a path literal", { kind: "literal", type: "path", value: "/etc/passwd" }, /literal of type 'path' is not a JSON value/],
  ];
  for (const [label, expr, pattern, opts] of rejected) {
    it(`rejects ${label}`, () => {
      const messages = issuesFor(jsRunIr(expr, opts));
      expect(messages.some((m) => pattern.test(m)), messages.join("\n")).toBe(true);
      expect(() => decodeWorkflowIr(jsRunIr(expr, opts))).toThrow(/not compatible with the web target/);
    });
  }

  it("rejects fields that are not a JSON object", () => {
    expect(() => WorkflowIrJson.parse(jsRunIr({ kind: "json_object", fields: [inputRef("essay")] }))).toThrow(
      /json_object fields must be a JSON object/,
    );
    expect(() => WorkflowIrJson.parse(jsRunIr({ kind: "json_array", items: { a: inputRef("essay") } }))).toThrow();
  });

  it("rejects malformed nested expressions with their path", () => {
    const result = WorkflowIrJson.safeParse(jsRunIr(obj({ ok: inputRef("essay"), bad: { kind: "mystery" } })));
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain('"bad"');
  });

  it("rejects containers in the code argument", () => {
    const ir = jsRunIr(inputRef("essay"));
    ((ir.nodes as { execution: { args: Record<string, unknown> } }[])[0].execution.args).code = obj({ c: inputRef("essay") });
    const messages = issuesFor(ir);
    expect(messages.some((m) => /exec arg 'code' .* 'json_object' expression/.test(m))).toBe(true);
    expect(messages.some((m) => /requires a literal string for the 'code' argument/.test(m))).toBe(true);
  });

  it("rejects containers for other capabilities' json arguments", () => {
    const cases: [string, Record<string, unknown>][] = [
      ["browser.storage.write", { key: { kind: "literal", type: "string", value: "k" }, value: obj({ e: inputRef("essay") }) }],
      ["http.fetch", { url: { kind: "literal", type: "string", value: "https://example.test" }, method: { kind: "literal", type: "string", value: "POST" }, body: arr(inputRef("essay")) }],
      ["browser.js.sandbox", { code: { kind: "literal", type: "string", value: "return {}" }, input: obj({ e: inputRef("essay") }) }],
    ];
    for (const [capability, args] of cases) {
      const ir = jsRunIr(inputRef("essay"), {
        capabilities: ["browser.js.run", capability, "user.confirm"],
        policies: capability === "browser.js.sandbox"
          ? [{ id: "approve", kind: "before", trigger: { capability, bind: { code: { kind: "arg", name: "code" } } }, requires: [{ capability: "user.confirm", args: {} }] }]
          : [],
        run: {
          requires: [{ capability }],
          execution: { kind: "tool", capability, args },
        },
      });
      const messages = issuesFor(ir);
      expect(messages.some((m) => /only valid as the 'input' argument of a browser.js.run stage/.test(m)), `${capability}: ${messages.join("\n")}`).toBe(true);
    }
  });

  it("rejects containers in transition guards", () => {
    const ir = jsRunIr(inputRef("essay"), { prep: PREP });
    (ir.nodes as Record<string, unknown>[])[0].transitions = [
      { to: "Run", priority: 0, reason: "guard", guard: { kind: "eq", left: inputRef("essay"), right: obj({ e: inputRef("essay") }) } },
      { to: "Run", priority: 1, reason: "guard", guard: { kind: "if", cond: { kind: "not", expr: arr(inputRef("flag")) } } },
    ];
    const messages = issuesFor(ir).filter((m) => /transition guard of stage "Prep"/.test(m));
    expect(messages).toHaveLength(2);
  });

  it("rejects containers in policy conditions", () => {
    const ir = jsRunIr(inputRef("essay"), {
      capabilities: ["browser.js.run", "browser.storage.write"],
      policies: [
        {
          id: "no-writes",
          kind: "deny",
          trigger: { capability: "browser.storage.write", bind: { v: { kind: "arg", name: "value" } } },
          condition: { kind: "method_call", receiver: obj({ e: inputRef("essay") }), method: "eq", args: [{ kind: "ref", ref: { kind: "bound", name: "v" } }] },
        },
      ],
    });
    expect(issuesFor(ir)).toContain(
      `condition of policy "no-writes" uses a 'json_object' expression, which is only valid as the 'input' argument of a browser.js.run stage`,
    );
  });

  it("keeps the browser.js.run policy ban", () => {
    const ir = jsRunIr(inputRef("essay"), {
      policies: [{ id: "p", kind: "before", trigger: { capability: "browser.js.run", bind: { input: { kind: "arg", name: "input" } } }, requires: [] }],
    });
    expect(issuesFor(ir).some((m) => /deterministic-stage-only and cannot be used in policies/.test(m))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Existing contracts elsewhere
// ---------------------------------------------------------------------------

describe("JSON containers outside browser.js.run input", () => {
  it("fail closed if a hand-built manifest puts one in a guard", () => {
    const container: ExprSpec = { kind: "json_array", items: [{ kind: "literal", type: "json", value: 1 }] };
    expect(() => evaluateGuard({ kind: "if", cond: container }, {}, {})).toThrow(DataUnavailableError);
  });

  it("keep rejecting string values for other json parameters", async () => {
    for (const [capability, argName, extra] of [
      ["browser.js.sandbox", "input", { code: "return {}" }],
      ["browser.storage.write", "value", { key: "k" }],
      ["http.fetch", "body", { url: "https://example.test", method: "POST" }],
    ] as const) {
      const args = new Map<string, ExprSpec>(
        Object.entries(extra).map(([k, v]) => [k, { kind: "literal", type: "string", value: v }] as const),
      );
      args.set(argName, { kind: "literal", type: "string", value: '{"a":1}' });
      const stage = makeStage("S", { requires: new Set([capability]), execution: { kind: "tool", capability, args } });
      const calls: unknown[] = [];
      const executor = new DeterministicStageExecutor({ tools: new ToolRegistry([]), toolForStage: new Map([["S", "t"]]) });
      const ctx = {
        workflowId: "w",
        stage,
        inputs: {},
        readableContext: {},
        allowedCapabilities: stage.requires,
        options: {} as StageContext["options"],
        callTool: async (...a: unknown[]) => { calls.push(a); return {}; },
        eventEmitter: null,
      } as unknown as StageContext;
      await expect(executor.execute(ctx)).rejects.toThrow(
        new RegExp(`exec arg '${argName}' for capability '${capability.replace(/\./g, "\\.")}' has type 'json' but value is a string`),
      );
      expect(calls).toEqual([]);
    }
  });

  it("converts dynamic containers into manifest maps that keep every key", () => {
    const ir = JSON.parse(
      JSON.stringify(jsRunIr(obj({ PLACEHOLDER: inputRef("essay"), b: arr(inputRef("n")) }))).replace('"PLACEHOLDER"', '"__proto__"'),
    );
    const manifest = buildWorkflowManifest(decodeWorkflowIr(ir));
    const input = manifest.stages[0].execution.args!.get("input")!;
    expect(input.kind).toBe("json_object");
    const fields = (input as Extract<ExprSpec, { kind: "json_object" }>).fields;
    expect([...fields.keys()]).toEqual(["__proto__", "b"]);
    expect(fields.get("b")!.kind).toBe("json_array");
  });
});
