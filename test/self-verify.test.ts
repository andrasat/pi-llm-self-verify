import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import selfVerify from "../extensions/self-verify.ts";
import {
  findProjectRoot,
  latestUserPrompt,
  normalizeCriteria,
  pivotPairs,
  positiveInt,
  rankFromPairs,
  ringPairs,
  runSelfVerify,
  scoreResponse,
} from "../src/self-verify.ts";

test("registers self_verify without proactive prompt guidelines", () => {
  const tools: Record<string, unknown>[] = [];
  const pi = {
    registerTool: (tool: Record<string, unknown>) => { tools.push(tool); },
    registerCommand: () => {},
  };
  selfVerify(pi as unknown as Parameters<typeof selfVerify>[0]);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, "self_verify");
  assert.equal(tools[0].promptGuidelines, undefined);
});

test("normalizes criteria and validates positive integers", () => {
  assert.deepEqual(normalizeCriteria(["correctness"]), [
    { name: "correctness", description: "correctness" },
  ]);
  assert.equal(positiveInt(undefined, "count", 3), 3);
  assert.throws(() => positiveInt(0, "count", 3), /positive integer/);
  assert.throws(() => normalizeCriteria({}), /1-4/);
});

test("rejects more than the maximum repeated evaluations", async () => {
  await assert.rejects(runSelfVerify({
    cwd: process.cwd(),
    task: "test",
    candidateCount: 2,
    evals: 11,
    runCommand: async () => { throw new Error("must not generate"); },
  }), /evals must be between 1 and 10/);
});

function openAIResponse(a: string, b: string): Response {
  const tokens = ["<score_A>", ` ${a}`, "</score_A>", "<score_B>", ` ${b}`, "</score_B>"];
  return new Response(JSON.stringify({ choices: [{
    message: { content: `<score_A> ${a} </score_A> <score_B> ${b} </score_B>` },
    logprobs: { content: tokens.map((token) => ({
      token,
      top_logprobs: /^[A-T]$/.test(token.trim()) ? [{ token: token.trim(), logprob: 0 }] : [],
    })) },
  }] }), { status: 200, headers: { "content-type": "application/json" } });
}

test("requires usable top-logprob scores on the A-T scale", () => {
  const valid = {
    text: "",
    positions: [
      { token: "<score_A>" }, { token: " A", top_logprobs: [{ token: "A", logprob: 0 }] }, { token: "</score_A>" },
      { token: "<score_B>" }, { token: " T", top_logprobs: [{ token: "T", logprob: 0 }] }, { token: "</score_B>" },
    ],
  };
  assert.deepEqual(scoreResponse(valid), [1, 0]);
  assert.throws(() => scoreResponse({ text: "<score_A> A </score_A> <score_B> T </score_B>", positions: [] }), /top_logprobs.*score_A/);
  assert.throws(() => scoreResponse({ ...valid, positions: [...valid.positions.slice(0, 4), { token: " T" }, valid.positions[5]] }), /top_logprobs.*score_B/);
  for (const alternatives of [[], [{ token: "Z", logprob: 0 }], [{ token: "A", logprob: Infinity }], [{ token: "A", logprob: 1_000 }]]) {
    assert.throws(() => scoreResponse({ ...valid, positions: [valid.positions[0], { token: " A", top_logprobs: alternatives }, ...valid.positions.slice(2)] }), /top_logprobs.*score_A/);
  }
});

test("skips whitespace tokens between a score tag and its letter", () => {
  const response = {
    text: "",
    positions: [
      { token: "<score_A>" },
      { token: "\n", top_logprobs: [{ token: "\n", logprob: 0 }] },
      { token: " ", top_logprobs: [] },
      { token: " A", top_logprobs: [{ token: "A", logprob: 0 }] },
      { token: "</score_A>" },
      { token: "<score_B>" },
      { token: "\n" },
      { token: " T", top_logprobs: [{ token: "T", logprob: 0 }] },
      { token: "</score_B>" },
    ],
  };
  assert.deepEqual(scoreResponse(response), [1, 0]);
});

test("builds ring and pivot tournament pairs", () => {
  const ring = ringPairs(4, () => 0.5);
  assert.equal(ring.length, 4);
  assert.equal(new Set(ring.flat()).size, 4);
  assert.deepEqual(pivotPairs(4, [1, 3]), [[0, 1], [0, 3], [2, 1], [2, 3], [1, 3]]);

  const ranked = rankFromPairs(3, [[0, 1], [1, 2], [2, 0]], 1, (a, b) => [a, b]);
  assert.equal(ranked.winnerIndex, 2);
  assert.deepEqual(ranked.ranking, [2, 1, 0]);
});

test("does not reweight ring pairs during the pivot pass", () => {
  const ring: [number, number][] = [[0, 1], [1, 2], [2, 0]];
  // 0 beats 1, 1 beats 2, 2 beats 0: a cycle where every ring score is 0.5.
  const cycle = (a: number, b: number): [number, number] => {
    const aWins = (a === 0 && b === 1) || (a === 1 && b === 2) || (a === 2 && b === 0);
    return aWins ? [1, 0] : [0, 1];
  };
  const ringOnly = rankFromPairs(3, ring, 0, cycle);
  const withPivot = rankFromPairs(3, ring, 1, cycle);
  assert.deepEqual(withPivot, ringOnly);
});

test("finds the latest real user prompt", () => {
  assert.equal(latestUserPrompt([
    { type: "message", message: { role: "user", content: [{ type: "text", text: "first" }] } },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "/self-verify" }] } },
    { type: "message", message: { role: "user", content: "second" } },
  ]), "second");
});

test("rejects remote HTTP verifier endpoints before sending credentials", async () => {
  const original = {
    base: process.env.VERIFIER_BASE_URL,
    key: process.env.VERIFIER_API_KEY,
    model: process.env.VERIFIER_MODEL,
  };
  process.env.VERIFIER_BASE_URL = "http://example.test/v1";
  process.env.VERIFIER_API_KEY = "test";
  process.env.VERIFIER_MODEL = "test-model";
  try {
    await assert.rejects(runSelfVerify({
      cwd: process.cwd(),
      task: "test",
      candidateCount: 2,
      pivots: 1,
      runCommand: async () => { throw new Error("must not generate"); },
    }), /HTTPS/);
  } finally {
    for (const [name, value] of Object.entries({
      VERIFIER_BASE_URL: original.base,
      VERIFIER_API_KEY: original.key,
      VERIFIER_MODEL: original.model,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("does not let a provider setting authorize a custom endpoint", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-self-verify-auth-"));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, ".pi"));
  await writeFile(join(root, ".pi", "settings.json"), JSON.stringify({ verify: {
    model: "test-model",
    provider: "deepseek",
  } }));
  const originalFetch = globalThis.fetch;
  const names = [
    "VERIFIER_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "VERIFIER_AUTH_PROVIDER",
    "VERIFIER_MODEL", "VERIFIER_PROVIDER", "VERIFIER_BASE_URL", "OPENAI_BASE_URL",
    "VERIFIER_EVALS", "VERIFIER_PIVOTS",
  ];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  process.env.VERIFIER_BASE_URL = "https://example.test/v1";
  process.env.VERIFIER_EVALS = "1";
  process.env.VERIFIER_PIVOTS = "1";
  // Provider-specific environment keys must not reach a different host.
  process.env.DEEPSEEK_API_KEY = "deepseek-secret";
  process.env.OPENAI_API_KEY = "openai-secret";
  globalThis.fetch = async (_input, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), null);
    return openAIResponse("A", "T");
  };
  try {
    await runSelfVerify({
      cwd: root,
      task: "choose a candidate",
      candidateCount: 2,
      runCommand: async () => ({
        stdout: JSON.stringify({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "candidate" }] },
        }),
        stderr: "",
        code: 0,
      }),
    });
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("only reuses a stored provider key for its own host", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-self-verify-stored-key-"));
  await mkdir(join(root, ".git"));
  await writeFile(join(root, "auth.json"), JSON.stringify({ deepseek: { type: "api_key", key: "stored-secret" } }));
  const originalFetch = globalThis.fetch;
  const names = [
    "PI_CODING_AGENT_DIR", "VERIFIER_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "VERIFIER_AUTH_PROVIDER",
    "VERIFIER_MODEL", "VERIFIER_PROVIDER", "VERIFIER_BASE_URL", "OPENAI_BASE_URL", "VERIFIER_EVALS", "VERIFIER_PIVOTS",
    "DEEPSEEK_EFFORT", "VERIFIER_TOP_LOGPROBS", "VERIFIER_MAX_TOKENS", "OPENCODE_API_KEY", "TYPESAFE_API_KEY",
  ];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  process.env.PI_CODING_AGENT_DIR = root;
  process.env.VERIFIER_MODEL = "deepseek-v4-flash";
  process.env.VERIFIER_EVALS = "1";
  process.env.VERIFIER_PIVOTS = "1";
  const runCommand = async () => ({
    stdout: JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "candidate" }] },
    }),
    stderr: "",
    code: 0,
  });
  try {
    process.env.VERIFIER_BASE_URL = "https://example.test/v1";
    globalThis.fetch = async () => assert.fail("stored key must not be sent to a custom endpoint");
    await assert.rejects(runSelfVerify({ cwd: root, task: "choose", candidateCount: 2, runCommand }), /no verifier API key/);

    delete process.env.VERIFIER_BASE_URL;
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), "https://api.deepseek.com/chat/completions");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer stored-secret");
      return openAIResponse("A", "T");
    };
    const result = await runSelfVerify({ cwd: root, task: "choose", candidateCount: 2, runCommand });
    assert.equal(result.winnerIndex, 0);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("scores each candidate on correctness with the TypeSafe verifier", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-self-verify-typesafe-"));
  await mkdir(join(root, ".git"));
  const originalFetch = globalThis.fetch;
  const names = [
    "VERIFIER_API_KEY", "TYPESAFE_API_KEY", "VERIFIER_MODEL", "VERIFIER_PROVIDER",
    "VERIFIER_BASE_URL", "OPENAI_BASE_URL", "VERIFIER_EVALS", "VERIFIER_PIVOTS", "PI_CODING_AGENT_DIR",
  ];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  process.env.VERIFIER_PROVIDER = "typesafe";
  // The key comes from Pi's /login store, not the environment.
  process.env.PI_CODING_AGENT_DIR = root;
  await writeFile(join(root, "auth.json"), JSON.stringify({ typesafe: { type: "api_key", key: "test" } }));
  const levels = new Map([["candidate 1", 1], ["candidate 2", 3], ["candidate 3", 2]]);
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), "https://api.typesafe.ai/v1/systemone");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test");
    const body = JSON.parse(String(init?.body)) as {
      model: string; state: { task: string; candidate_solution: string };
      questions: Record<string, { type: string; instructions: { criterion: string } }>;
    };
    assert.equal(body.model, "jev-1.13.0");
    assert.equal(body.state.task, "choose a candidate");
    // Only Correctness: on the benchmark, adding Verification made TypeSafe select worse.
    assert.deepEqual(Object.values(body.questions).map((question) => question.instructions.criterion),
      ["Correctness: Does the candidate correctly and completely solve the task?"]);
    const score = levels.get(body.state.candidate_solution)!;
    return new Response(JSON.stringify({ answers: { c0: { type: "score", score } } }), { status: 200 });
  };
  let generated = 0;
  try {
    const result = await runSelfVerify({
      cwd: root,
      task: "choose a candidate",
      candidateCount: 3,
      runCommand: async () => ({
        stdout: JSON.stringify({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: `candidate ${++generated}` }] },
        }),
        stderr: "",
        code: 0,
      }),
    });
    assert.equal(result.winner, "candidate 2");
    assert.deepEqual(result.ranking.map((index) => result.candidates[index]), ["candidate 2", "candidate 3", "candidate 1"]);
    assert.equal(result.model, "jev-1.13.0");
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("scores candidates with the OpenCode Go System One verifier", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-self-verify-opencode-go-"));
  await mkdir(join(root, ".git"));
  const originalFetch = globalThis.fetch;
  const names = [
    "OPENCODE_API_KEY", "VERIFIER_API_KEY", "TYPESAFE_API_KEY", "VERIFIER_MODEL", "VERIFIER_PROVIDER",
    "VERIFIER_BASE_URL", "OPENAI_BASE_URL", "VERIFIER_EVALS", "VERIFIER_PIVOTS", "PI_CODING_AGENT_DIR",
    "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_EFFORT", "VERIFIER_TOP_LOGPROBS", "VERIFIER_MAX_TOKENS",
  ];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  process.env.VERIFIER_PROVIDER = "opencode-go";
  process.env.OPENCODE_API_KEY = "go-test-key";
  const levels = new Map([["candidate 1", 1], ["candidate 2", 3]]);
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), "https://opencode.ai/inference/go/systemone/v1/systemone");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer go-test-key");
    assert.match(headers.get("user-agent") ?? "", /^pi-self-verify/);
    const body = JSON.parse(String(init?.body)) as {
      model: string; state: { task: string; candidate_solution: string };
      questions: Record<string, { instructions: { criterion: string } }>;
    };
    assert.equal(body.model, "jev-1.14");
    assert.equal(body.state.task, "choose a candidate");
    assert.deepEqual(Object.values(body.questions).map((question) => question.instructions.criterion),
      ["Correctness: Does the candidate correctly and completely solve the task?"]);
    return new Response(JSON.stringify({ answers: { c0: { type: "score", score: levels.get(body.state.candidate_solution)! } } }), { status: 200 });
  };
  let generated = 0;
  try {
    const result = await runSelfVerify({
      cwd: root,
      task: "choose a candidate",
      candidateCount: 2,
      runCommand: async () => ({
        stdout: JSON.stringify({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: `candidate ${++generated}` }] },
        }),
        stderr: "",
        code: 0,
      }),
    });
    assert.equal(result.winner, "candidate 2");
    assert.equal(result.model, "jev-1.14");
    assert.equal(result.provider, "opencode-go");
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("retries transient verifier failures before scoring", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-self-verify-retry-"));
  await mkdir(join(root, ".git"));
  const originalFetch = globalThis.fetch;
  const names = [
    "OPENCODE_API_KEY", "VERIFIER_API_KEY", "TYPESAFE_API_KEY", "VERIFIER_MODEL", "VERIFIER_PROVIDER",
    "VERIFIER_BASE_URL", "OPENAI_BASE_URL", "VERIFIER_EVALS", "VERIFIER_PIVOTS", "PI_CODING_AGENT_DIR",
    "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_EFFORT", "VERIFIER_TOP_LOGPROBS", "VERIFIER_MAX_TOKENS",
  ];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  process.env.VERIFIER_PROVIDER = "opencode-go";
  process.env.OPENCODE_API_KEY = "go-test-key";
  let calls = 0;
  const attempts = new Map<string, number>();
  globalThis.fetch = async (_input, init) => {
    calls += 1;
    const body = JSON.parse(String(init?.body)) as { state: { candidate_solution: string } };
    const candidate = body.state.candidate_solution;
    const attempt = (attempts.get(candidate) ?? 0) + 1;
    attempts.set(candidate, attempt);
    if (candidate.includes("1") && attempt === 1) {
      return new Response('{"error":{"message":"rate limited"}}', { status: 429 });
    }
    if (candidate.includes("1") && attempt === 2) {
      return new Response('{"error":{"message":"server error"}}', { status: 503 });
    }
    const score = candidate.includes("2") ? 3 : 2;
    return new Response(JSON.stringify({ answers: { c0: { type: "score", score } } }), { status: 200 });
  };
  let generated = 0;
  try {
    const result = await runSelfVerify({
      cwd: root,
      task: "choose a candidate",
      candidateCount: 2,
      runCommand: async () => ({
        stdout: JSON.stringify({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: `candidate ${++generated}` }] },
        }),
        stderr: "",
        code: 0,
      }),
    });
    assert.equal(result.winner, "candidate 2");
    assert.equal(calls, 4);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("does not retry non-transient verifier errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-self-verify-no-retry-"));
  await mkdir(join(root, ".git"));
  const originalFetch = globalThis.fetch;
  const names = [
    "OPENCODE_API_KEY", "VERIFIER_API_KEY", "TYPESAFE_API_KEY", "VERIFIER_MODEL", "VERIFIER_PROVIDER",
    "VERIFIER_BASE_URL", "OPENAI_BASE_URL", "VERIFIER_EVALS", "VERIFIER_PIVOTS", "PI_CODING_AGENT_DIR",
    "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_EFFORT", "VERIFIER_TOP_LOGPROBS", "VERIFIER_MAX_TOKENS",
  ];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  process.env.VERIFIER_PROVIDER = "opencode-go";
  process.env.OPENCODE_API_KEY = "go-test-key";
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('{"error":{"type":"invalid_request_error","message":"bad request"}}', { status: 400 });
  };
  let generated = 0;
  try {
    await assert.rejects(runSelfVerify({
      cwd: root,
      task: "choose a candidate",
      candidateCount: 2,
      runCommand: async () => ({
        stdout: JSON.stringify({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: `candidate ${++generated}` }] },
        }),
        stderr: "",
        code: 0,
      }),
    }), /failed \(400\)/);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("records effective criteria and provider in the trail for one-shot verifiers", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-self-verify-trail-"));
  await mkdir(join(root, ".git"));
  const originalFetch = globalThis.fetch;
  const names = [
    "OPENCODE_API_KEY", "VERIFIER_API_KEY", "TYPESAFE_API_KEY", "VERIFIER_MODEL", "VERIFIER_PROVIDER",
    "VERIFIER_BASE_URL", "OPENAI_BASE_URL", "VERIFIER_EVALS", "VERIFIER_PIVOTS", "PI_CODING_AGENT_DIR",
    "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_EFFORT", "VERIFIER_TOP_LOGPROBS", "VERIFIER_MAX_TOKENS",
  ];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  process.env.VERIFIER_PROVIDER = "opencode-go";
  process.env.OPENCODE_API_KEY = "go-test-key";
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { state: { candidate_solution: string } };
    const score = body.state.candidate_solution === "candidate 2" ? 3 : 1;
    return new Response(JSON.stringify({ answers: { c0: { type: "score", score } } }), { status: 200 });
  };
  let generated = 0;
  try {
    const result = await runSelfVerify({
      cwd: root,
      task: "choose a candidate",
      candidateCount: 2,
      runCommand: async () => ({
        stdout: JSON.stringify({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: `candidate ${++generated}` }] },
        }),
        stderr: "",
        code: 0,
      }),
    });
    const trail = JSON.parse((await readFile(result.trailPath, "utf8")).trim().split("\n").at(-1)!) as Record<string, unknown>;
    assert.equal(trail.provider, "opencode-go");
    assert.equal(trail.backend, "typesafe");
    assert.deepEqual(Object.keys(trail.criteria as Record<string, string>), ["Correctness"]);
    assert.equal(trail.evals, null);
    assert.equal(trail.pivots, null);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("uses safe verify settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-self-verify-settings-"));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, ".pi"));
  await writeFile(join(root, ".pi", "settings.json"), JSON.stringify({ verify: {
    candidates: 2,
    evals: 1,
    pivots: 1,
    model: "deepseek-v4-flash",
    provider: "deepseek",
    topLogprobs: 5,
    maxTokens: 123,
    effort: "off",
  } }));
  const originalFetch = globalThis.fetch;
  const names = [
    "VERIFIER_API_KEY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "VERIFIER_BASE_URL", "OPENAI_BASE_URL", "VERIFIER_MODEL",
    "VERIFIER_PROVIDER", "VERIFIER_TOP_LOGPROBS", "VERIFIER_MAX_TOKENS",
    "DEEPSEEK_MAX_TOKENS", "DEEPSEEK_EFFORT", "VERIFIER_EVALS", "VERIFIER_PIVOTS",
  ];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  process.env.DEEPSEEK_API_KEY = "test";
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), "https://api.deepseek.com/chat/completions");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test");
    const body = JSON.parse(String(init?.body)) as {
      model: string; max_tokens: number; top_logprobs: number; thinking?: unknown; reasoning_effort?: unknown;
    };
    assert.equal(body.model, "deepseek-v4-flash");
    assert.equal(body.max_tokens, 123);
    assert.equal(body.top_logprobs, 5);
    assert.deepEqual(body.thinking, { type: "disabled" });
    assert.equal(body.reasoning_effort, undefined);
    return openAIResponse("A", "T");
  };
  let generated = 0;
  try {
    const result = await runSelfVerify({
      cwd: root,
      task: "choose a candidate",
      runCommand: async () => ({
        stdout: JSON.stringify({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: `candidate ${++generated}` }] },
        }),
        stderr: "",
        code: 0,
      }),
    });
    assert.equal(result.candidates.length, 2);
    assert.equal(result.evals, 1);
    assert.equal(result.pivots, 1);
    assert.equal(result.model, "deepseek-v4-flash");
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("uses Vertex response logprobs when configured", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-self-verify-vertex-"));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, ".pi"));
  await writeFile(join(root, ".pi", "settings.json"), JSON.stringify({ verify: {
    project: "test-project",
    location: "global",
    thinkingBudget: 0,
  } }));
  const originalFetch = globalThis.fetch;
  const names = [
    "VERIFIER_PROVIDER", "VERIFIER_MODEL", "VERIFIER_BASE_URL", "OPENAI_BASE_URL",
    "VERIFIER_API_KEY", "VERTEX_API_KEY", "GOOGLE_API_KEY", "VERTEX_ACCESS_TOKEN",
    "GOOGLE_OAUTH_ACCESS_TOKEN", "GOOGLE_CLOUD_PROJECT", "VERTEX_PROJECT",
    "GOOGLE_CLOUD_LOCATION", "VERTEX_LOCATION", "VERTEX_THINKING_BUDGET",
  ];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.VERIFIER_PROVIDER = "vertex";
  process.env.VERIFIER_MODEL = "gemini-2.5-flash";
  process.env.VERTEX_ACCESS_TOKEN = "test-token";
  for (const name of [
    "VERIFIER_BASE_URL", "OPENAI_BASE_URL", "VERIFIER_API_KEY", "VERTEX_API_KEY",
    "GOOGLE_API_KEY", "GOOGLE_OAUTH_ACCESS_TOKEN", "GOOGLE_CLOUD_PROJECT", "VERTEX_PROJECT",
    "GOOGLE_CLOUD_LOCATION", "VERTEX_LOCATION", "VERTEX_THINKING_BUDGET",
  ]) delete process.env[name];
  globalThis.fetch = async (input, init) => {
    assert.match(String(input), /projects\/test-project\/locations\/global\//);
    const body = JSON.parse(String(init?.body)) as {
      generationConfig: { logprobs: number; thinkingConfig: { thinkingBudget: number } };
    };
    assert.equal(body.generationConfig.logprobs, 5);
    assert.equal(body.generationConfig.thinkingConfig.thinkingBudget, 0);
    const tokens = ["<score_A>", " A", "</score_A>", "<score_B>", " T", "</score_B>"];
    return new Response(JSON.stringify({
      candidates: [{
        content: { parts: [{ text: "<score_A> A </score_A> <score_B> T </score_B>" }] },
        logprobsResult: {
          topCandidates: tokens.map((token) => ({ candidates: [{ token, logProbability: 0 }] })),
          chosenCandidates: tokens.map((token) => ({ token, logProbability: 0 })),
        },
      }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  let generated = 0;
  try {
    const result = await runSelfVerify({
      cwd: root,
      task: "choose a candidate",
      candidateCount: 2,
      evals: 1,
      pivots: 1,
      topLogprobs: 5,
      runCommand: async () => ({
        stdout: JSON.stringify({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: `candidate ${++generated}` }] },
        }),
        stderr: "",
        code: 0,
      }),
    });
    assert.equal(result.model, "gemini-2.5-flash");
    assert.equal(result.candidates.length, 2);

    globalThis.fetch = async () => new Response(JSON.stringify({
      candidates: [{
        content: { parts: [{ text: "<score_A> A </score_A> <score_B> T </score_B>" }] },
        logprobsResult: { topCandidates: [], chosenCandidates: [] },
      }],
    }), { status: 200, headers: { "content-type": "application/json" } });
    await assert.rejects(runSelfVerify({
      cwd: root,
      task: "reject missing Vertex logprobs",
      candidateCount: 2,
      evals: 1,
      pivots: 1,
      topLogprobs: 5,
      runCommand: async () => ({
        stdout: JSON.stringify({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: `candidate ${++generated}` }] },
        }),
        stderr: "",
        code: 0,
      }),
    }), /top_logprobs.*score_A/);

    // A location such as "evil.example#" would otherwise move the request, and the token, to another host.
    await writeFile(join(root, ".pi", "settings.json"), JSON.stringify({ verify: { project: "test-project", location: "evil.example#" } }));
    globalThis.fetch = async () => assert.fail("no request may be sent for an invalid location");
    await assert.rejects(runSelfVerify({
      cwd: root,
      task: "reject a host-changing location",
      candidateCount: 2,
      runCommand: async () => assert.fail("no candidates before the verifier is configured"),
    }), /Vertex location/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("runs a read-only candidate selection and records artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-self-verify-"));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, ".pi", "verify", "candidates"), { recursive: true, mode: 0o777 });
  await writeFile(join(root, ".pi", "verify", "trail.jsonl"), "old\n", { mode: 0o666 });
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    base: process.env.VERIFIER_BASE_URL,
    key: process.env.VERIFIER_API_KEY,
    model: process.env.VERIFIER_MODEL,
    evals: process.env.VERIFIER_EVALS,
    pivots: process.env.VERIFIER_PIVOTS,
  };
  process.env.VERIFIER_BASE_URL = "http://localhost/v1";
  process.env.VERIFIER_API_KEY = "test";
  process.env.VERIFIER_MODEL = "test-model";
  process.env.VERIFIER_EVALS = "1";
  process.env.VERIFIER_PIVOTS = "1";
  let generated = 0;

  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: [{ content: string }]; top_logprobs: number };
    assert.equal(body.top_logprobs, 5);
    const prompt = body.messages[0].content;
    const trajectoryA = prompt.match(/Trajectory A:\n([\s\S]*?)\n\nTrajectory B:/)?.[1] || "";
    const trajectoryB = prompt.match(/Trajectory B:\n([\s\S]*?)\n\nRating scale:/)?.[1] || "";
    const score = (trajectory: string) => trajectory.includes("candidate 2") ? "A" : "T";
    return openAIResponse(score(trajectoryA), score(trajectoryB));
  };

  try {
    const result = await runSelfVerify({
      cwd: root,
      task: "choose a candidate",
      candidateCount: 3,
      topLogprobs: 5,
      runCommand: async (_command, args) => {
        // Candidates must not load project resources or extensions, even in a trusted project.
        for (const flag of ["--no-approve", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates"]) {
          assert.ok(args.includes(flag), `missing ${flag}`);
        }
        assert.ok(!args.includes("--approve"));
        assert.deepEqual(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2), ["--tools", "read,grep,find,ls"]);
        generated += 1;
        return {
          stdout: JSON.stringify({
            type: "message_end",
            message: { role: "assistant", content: [{ type: "text", text: `candidate ${generated}` }] },
          }),
          stderr: "",
          code: 0,
        };
      },
    });
    assert.equal(result.winner, "candidate 2");
    assert.equal(result.winnerIndex, 1);
    assert.equal(result.ranking[0], 1);
    assert.equal(result.evals, 1);
    assert.equal(result.pivots, 1);
    assert.match(result.runDir, /\.pi[\\/]verify[\\/]candidates[\\/]/);
    assert.match(result.trailPath, /\.pi[\\/]verify[\\/]trail\.jsonl$/);
    if (process.platform !== "win32") {
      for (const path of [join(root, ".pi", "verify"), join(root, ".pi", "verify", "candidates"), result.runDir]) {
        assert.equal((await stat(path)).mode & 0o777, 0o700);
      }
      for (const path of [join(result.runDir, "problem.md"), join(result.runDir, "criteria.json"), join(result.runDir, "cand_1.md"), join(result.runDir, "winner.md"), result.trailPath]) {
        assert.equal((await stat(path)).mode & 0o777, 0o600);
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries({
      VERIFIER_BASE_URL: originalEnv.base,
      VERIFIER_API_KEY: originalEnv.key,
      VERIFIER_MODEL: originalEnv.model,
      VERIFIER_EVALS: originalEnv.evals,
      VERIFIER_PIVOTS: originalEnv.pivots,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("applies the verifier request deadline", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-self-verify-timeout-"));
  await mkdir(join(root, ".git"));
  const originalFetch = globalThis.fetch;
  const originalTimeout = AbortSignal.timeout;
  const original = Object.fromEntries(["VERIFIER_BASE_URL", "VERIFIER_API_KEY", "VERIFIER_MODEL"].map((name) => [name, process.env[name]]));
  process.env.VERIFIER_BASE_URL = "http://localhost/v1";
  process.env.VERIFIER_API_KEY = "test";
  process.env.VERIFIER_MODEL = "test-model";
  const timeout = new AbortController();
  timeout.abort(new Error("deadline"));
  (AbortSignal as unknown as { timeout: typeof AbortSignal.timeout }).timeout = (milliseconds) => {
    assert.equal(milliseconds, 5 * 60_000);
    return timeout.signal;
  };
  globalThis.fetch = async (_input, init) => {
    assert.equal((init?.signal as AbortSignal).aborted, true);
    throw (init?.signal as AbortSignal).reason;
  };
  try {
    await assert.rejects(runSelfVerify({
      cwd: root, task: "choose", candidateCount: 2, evals: 1, pivots: 1,
      runCommand: async () => ({ stdout: JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "candidate" }] } }), stderr: "", code: 0 }),
    }), /deadline/);
  } finally {
    globalThis.fetch = originalFetch;
    (AbortSignal as unknown as { timeout: typeof AbortSignal.timeout }).timeout = originalTimeout;
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("reuses reversed tournament comparisons without changing the winner", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-self-verify-cache-"));
  await mkdir(join(root, ".git"));
  const originalFetch = globalThis.fetch;
  const original = Object.fromEntries(["VERIFIER_BASE_URL", "VERIFIER_API_KEY", "VERIFIER_MODEL"].map((name) => [name, process.env[name]]));
  process.env.VERIFIER_BASE_URL = "http://localhost/v1";
  process.env.VERIFIER_API_KEY = "test";
  process.env.VERIFIER_MODEL = "test-model";
  let calls = 0;
  let generated = 0;
  globalThis.fetch = async (_input, init) => {
    calls += 1;
    const prompt = JSON.parse(String(init?.body)).messages[0].content as string;
    const a = prompt.match(/Trajectory A:\n([\s\S]*?)\n\nTrajectory B:/)?.[1] || "";
    const b = prompt.match(/Trajectory B:\n([\s\S]*?)\n\nRating scale:/)?.[1] || "";
    return openAIResponse(a.includes("candidate 2") ? "A" : "T", b.includes("candidate 2") ? "A" : "T");
  };
  try {
    const result = await runSelfVerify({
      cwd: root, task: "choose", candidateCount: 2, evals: 1, pivots: 1,
      runCommand: async () => ({ stdout: JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `candidate ${++generated}` }] } }), stderr: "", code: 0 }),
    });
    assert.equal(result.winnerIndex, 1);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});
