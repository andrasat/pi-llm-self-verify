// Selection benchmark: does a verifier pick candidates that pass hidden tests?
//
//   npm run bench -- setup               # uv venv with numpy for MBPP+ tests
//   npm run bench -- fetch               # download MBPP+ (378 tasks); BENCH_DATASET=humanevalplus for HumanEval+ (164),
//                                        # BENCH_DATASET=livecodebench for hard LiveCodeBench v6 problems (no selfcheck)
//   npm run bench -- selfcheck           # canonical solutions must pass, a stub must fail
//   npm run bench -- generate [--limit N] # N tasks x BENCH_CANDIDATES candidates (resumable)
//   npm run bench -- label               # run hidden tests on every candidate
//   npm run bench -- select deepseek|deepseek-off|deepseek-low|deepseek-evals1|glm|prefilter|typesafe|typesafe-correctness|typesafe-preview
//   npm run bench -- select deepseek --all  # also run the verifier where the pick cannot matter (for `compare` costs)
//   npm run bench -- report
//   npm run bench -- compare             # BENCH_RUN (best of N) vs BENCH_BASELINE_RUN (one stronger answer), every task
//   npm run bench -- cost [--limit N]    # latency and token cost of self-verify vs one plain candidate (resumable)
//   npm run bench -- cost --report       # reprint the cost table with other prices
//
// Env: DEEPSEEK_API_KEY or OPENCODE_API_KEY (OpenCode Go transport, used when
// DEEPSEEK_API_KEY is unset), TYPESAFE_API_KEY, BENCH_RUN (default "default"),
// BENCH_CANDIDATE_MODEL / VERIFIER_MODEL (default deepseek-flash),
// BENCH_CANDIDATES (default 4), BENCH_CANDIDATE_EFFORT (low|high|max|off, default low),
// TYPESAFE_MODEL (default jev-latest, or jev-1.14 with OPENCODE_API_KEY),
// BENCH_PRICE_IN / BENCH_PRICE_OUT (USD per million tokens, default 0.15 / 0.60;
// check current provider prices before quoting results).
//
// Warning: `label` executes model-written Python locally (temp dir, 20s timeout, no sandbox).
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";
import {
  candidatePrompt,
  DEFAULT_CRITERIA,
  normalizeCriteria,
  runSelfVerify,
  type Criterion,
} from "../src/self-verify.ts";

const run = promisify(execFile);
const BENCH = dirname(fileURLToPath(import.meta.url));
// BENCH_DATASET=humanevalplus gives a fresh task set for confirming results tuned on MBPP+.
const DATASET = process.env.BENCH_DATASET || "mbppplus";
const DATA = join(BENCH, "data", `${DATASET}.jsonl`);
const EXCLUDED = join(BENCH, "data", DATASET === "mbppplus" ? "excluded.json" : `excluded-${DATASET}.json`);
const RUN_DIR = join(BENCH, "runs", process.env.BENCH_RUN || "default");
const VENV = join(BENCH, ".venv");
const PYTHON = process.platform === "win32" ? join(VENV, "Scripts", "python.exe") : join(VENV, "bin", "python");
const OPENCODE_KEY = process.env.DEEPSEEK_API_KEY ? undefined : process.env.OPENCODE_API_KEY;
const OPENCODE_GO_CHAT = "https://opencode.ai/inference/go/openai/v1/chat/completions";
const OPENCODE_GO_SYSTEMONE = "https://opencode.ai/inference/go/systemone/v1/systemone";
if (OPENCODE_KEY) process.env.DEEPSEEK_API_KEY = OPENCODE_KEY;
const CANDIDATE_MODEL = process.env.BENCH_CANDIDATE_MODEL || "deepseek-flash";
const VERIFIER_MODEL = process.env.VERIFIER_MODEL || "deepseek-flash";
const TYPESAFE_MODEL = process.env.TYPESAFE_MODEL || (OPENCODE_KEY ? "jev-1.14" : "jev-latest");
const CANDIDATES = Number(process.env.BENCH_CANDIDATES || 4);
const CANDIDATE_EFFORT = process.env.BENCH_CANDIDATE_EFFORT || "low";
const CRITERIA = normalizeCriteria(DEFAULT_CRITERIA);

interface Task {
  task_id: number; prompt: string; code: string; test_list: string[]; test: string; entry_point?: string;
  // LiveCodeBench: stdin programs or LeetCode-style `Solution` methods, with no canonical solution.
  tests?: { input: string; output: string; testtype: "stdin" | "functional" }[]; starter_code?: string; func_name?: string; source_id?: string;
}
interface Usage { input: number; output: number }
interface Selection { task_id: number; winner: number; scores: number[]; ms: number; usage: Usage; error?: string }

// Count tokens for every API call: a phase total, plus an exact per-task total for concurrent tasks.
const usage: Usage = { input: 0, output: 0 };
const taskUsage = new AsyncLocalStorage<Usage>();
const realFetch = globalThis.fetch;
const OPENROUTER = "https://openrouter.ai/api/v1";
globalThis.fetch = async (input, init) => {
  // Route DeepSeek-shaped calls through OpenCode Go when the subscription key is present.
  if (OPENCODE_KEY && typeof input === "string" && input.startsWith("https://api.deepseek.com")) {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${OPENCODE_KEY}`);
    headers.set("user-agent", "pi-self-verify/0.1");
    if (!headers.has("x-opencode-session")) headers.set("x-opencode-session", `ses_bench_${randomUUID().replaceAll("-", "")}`);
    input = OPENCODE_GO_CHAT;
    init = { ...init, headers };
  }
  // Pin one OpenRouter host: many GLM hosts drop logprobs, and mixing quantizations adds noise.
  if (String(input).startsWith(OPENROUTER) && typeof init?.body === "string") {
    init = { ...init, body: JSON.stringify({ ...JSON.parse(init.body), provider: { order: ["Together"], allow_fallbacks: false } }) };
  }
  const response = await realFetch(input, init);
  try {
    const data = await response.clone().json() as { usage?: Record<string, number> };
    const input = data.usage?.prompt_tokens ?? data.usage?.input_tokens ?? 0;
    const output = data.usage?.completion_tokens ?? data.usage?.output_tokens ?? 0;
    for (const counter of [usage, taskUsage.getStore()]) {
      if (!counter) continue;
      counter.input += input;
      counter.output += output;
    }
  } catch {
    // Non-JSON bodies carry no usage.
  }
  return response;
};

async function readJsonl<T>(path: string): Promise<T[]> {
  if (!existsSync(path)) return [];
  return (await readFile(path, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as T);
}

async function append(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(value)}\n`);
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

// MBPP convention: the first assert fixes the function name and signature.
function taskText(task: Task): string {
  if (task.tests) {
    const io = task.starter_code
      ? `Complete this starter code; keep the class and method signature:\n\`\`\`python\n${task.starter_code}\n\`\`\`\n`
      : "Read the input from standard input and write the answer to standard output.\n";
    return `${task.prompt}\n\n${io}Return the complete Python solution in one \`\`\`python code block.`;
  }
  const example = task.test_list[0] ? `Your code should pass this test:\n${task.test_list[0]}\n` : "";
  return `${task.entry_point ? "Complete this Python function:\n" : ""}${task.prompt}\n${example}`
    + "Return the complete Python solution in one ```python code block.";
}

function extractCode(text: string): string {
  const blocks = [...text.matchAll(/```(?:python|py)?\s*\n([\s\S]*?)```/g)].map((match) => match[1]);
  return blocks.at(-1) ?? text;
}

function isDev(taskId: number): boolean {
  return createHash("sha256").update(String(taskId)).digest()[0] < 77; // ~30% dev split
}

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return state / 2 ** 31;
  };
}

async function setup(): Promise<void> {
  await run("uv", ["venv", VENV, "--python", "3.12"]);
  await run("uv", ["pip", "install", "--python", PYTHON, "numpy"]);
  console.log(`python ready: ${PYTHON}`);
}

// LiveCodeBench stores private tests as base64(zlib(pickle(json str))). Decode only the
// opcodes a pickled str uses and refuse the rest, so no pickle code ever runs.
function unpickleString(data: Buffer): string {
  let at = 0;
  let value: string | undefined;
  while (at < data.length) {
    const op = data[at++];
    if (op === 0x80) at += 1; // PROTO
    else if (op === 0x95) at += 8; // FRAME
    else if (op === 0x94) continue; // MEMOIZE
    else if (op === 0x2e) break; // STOP
    else if (op === 0x8c || op === 0x58 || op === 0x8d) { // SHORT_BINUNICODE, BINUNICODE, BINUNICODE8
      const length = op === 0x8c ? data[at] : op === 0x58 ? data.readUInt32LE(at) : Number(data.readBigUInt64LE(at));
      at += op === 0x8c ? 1 : op === 0x58 ? 4 : 8;
      value = data.toString("utf8", at, at + length);
      at += length;
    } else throw new Error(`unexpected pickle opcode 0x${op.toString(16)}`);
  }
  if (value === undefined) throw new Error("pickle held no string");
  return value;
}

// Newest LiveCodeBench release (contests from 2025), hard problems only.
async function fetchLiveCodeBench(): Promise<void> {
  const response = await fetch("https://huggingface.co/datasets/livecodebench/code_generation_lite/resolve/main/test6.jsonl");
  if (!response.ok) throw new Error(`dataset fetch failed (${response.status})`);
  const rows = (await response.text()).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, string>)
    .filter((row) => row.difficulty === "hard")
    .map((row, index): Task => {
      const encoded = row.private_test_cases;
      const privateTests = encoded.startsWith("[") ? encoded : unpickleString(inflateSync(Buffer.from(encoded, "base64")));
      return {
        task_id: index, source_id: `${row.platform}/${row.question_id}`, prompt: row.question_content, code: "", test_list: [], test: "",
        tests: [...JSON.parse(row.public_test_cases), ...JSON.parse(privateTests)],
        starter_code: row.starter_code || undefined, func_name: (JSON.parse(row.metadata || "{}") as { func_name?: string }).func_name,
      };
    });
  await mkdir(dirname(DATA), { recursive: true });
  await writeFile(DATA, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  await writeFile(EXCLUDED, "[]"); // No canonical solutions to self-check.
  console.log(`saved ${rows.length} hard tasks to ${DATA}`);
}

async function fetchDataset(): Promise<void> {
  if (DATASET === "livecodebench") return fetchLiveCodeBench();
  const rows: Task[] = [];
  for (let offset = 0; ; offset += 100) {
    const response = await fetch(`https://datasets-server.huggingface.co/rows?dataset=evalplus/${DATASET}&config=default&split=test&offset=${offset}&length=100`);
    if (!response.ok) throw new Error(`dataset fetch failed (${response.status})`);
    const page = await response.json() as { rows: { row: Record<string, string> & Task }[] };
    rows.push(...page.rows.map(({ row }) => row.entry_point
      // HumanEval+: the prompt is a signature plus docstring; `check` runs the plus inputs.
      ? { task_id: Number(String(row.task_id).split("/")[1]), prompt: row.prompt, code: row.prompt + row.canonical_solution, test_list: [],
        test: `${row.test}\ncheck(${row.entry_point})`, entry_point: row.entry_point }
      : { task_id: row.task_id, prompt: row.prompt, code: row.code, test_list: row.test_list, test: row.test }));
    if (page.rows.length < 100) break;
  }
  await mkdir(dirname(DATA), { recursive: true });
  await writeFile(DATA, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  console.log(`saved ${rows.length} tasks to ${DATA}`);
}

async function deepseekCandidate(prompt: string): Promise<string> {
  const key = process.env.DEEPSEEK_API_KEY || process.env.OPENCODE_API_KEY;
  if (!key) throw new Error("set DEEPSEEK_API_KEY or OPENCODE_API_KEY");
  // Default mirrors `pi --thinking low`; "off" makes weaker candidates so more tasks are mixed.
  const thinking = CANDIDATE_EFFORT === "off"
    ? { thinking: { type: "disabled" } }
    : { thinking: { type: "enabled" }, reasoning_effort: CANDIDATE_EFFORT };
  const response = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: CANDIDATE_MODEL,
      messages: [{ role: "user", content: prompt }],
      temperature: 1,
      // Thinking tokens count against this; hard tasks need BENCH_MAX_TOKENS well above the default.
      max_tokens: Number(process.env.BENCH_MAX_TOKENS || 8_192),
      ...thinking,
    }),
    signal: AbortSignal.timeout(30 * 60_000),
  });
  const data = await response.json() as { choices?: { message?: { content?: string } }[]; error?: unknown };
  if (!response.ok || !data.choices?.length) throw new Error(`candidate request failed (${response.status}): ${JSON.stringify(data.error ?? data).slice(0, 300)}`);
  // A truncated or empty answer is a failing candidate, not a dropped task: dropping would favour arms that truncate.
  return data.choices[0].message?.content ?? "";
}

async function generate(limit: number): Promise<void> {
  if (!existsSync(EXCLUDED)) throw new Error("run `npm run bench -- selfcheck` first");
  const excluded = new Set(JSON.parse(await readFile(EXCLUDED, "utf8")) as number[]);
  const tasks = (await readJsonl<Task>(DATA)).filter((task) => !excluded.has(task.task_id)).slice(0, limit);
  const path = join(RUN_DIR, "candidates.jsonl");
  const done = new Set((await readJsonl<{ task_id: number }>(path)).map((row) => row.task_id));
  const todo = tasks.filter((task) => !done.has(task.task_id));
  let finished = 0;
  await mapLimit(todo, 8, async (task) => {
    try {
      const prompt = candidatePrompt(taskText(task), CRITERIA);
      const runs = await Promise.all(Array.from({ length: CANDIDATES }, () => timed(() => deepseekCandidate(prompt))));
      await append(path, { task_id: task.task_id, candidates: runs.map(({ value }) => value), timing: runs.map(({ ms, usage }) => ({ ms, usage })) });
    } catch (error) {
      console.error(`task ${task.task_id}: ${(error as Error).message}`);
    }
    finished += 1;
    if (finished % 10 === 0) console.log(`generated ${finished}/${todo.length}`);
  });
  console.log(`candidates: ${path}; tokens in=${usage.input} out=${usage.output}`);
}

// Runs each LiveCodeBench test in a fresh process; exit 0 only if all pass. Floats compare to 1e-6.
const LCB_HARNESS = String.raw`
import json, math, subprocess, sys
CALL = """
from typing import *
import collections, heapq, math, bisect, itertools, functools, string, re
from collections import *
from functools import *
from itertools import *
from heapq import *
from bisect import *
import json, sys
exec(compile(open(sys.argv[1], encoding="utf8").read(), "solution.py", "exec"))
args = [json.loads(line) for line in sys.stdin.read().strip().splitlines()]
print(json.dumps(getattr(Solution(), sys.argv[2])(*args)))
"""
def same_token(a, b):
    if a == b:
        return True
    try:
        return math.isclose(float(a), float(b), rel_tol=1e-6, abs_tol=1e-6)
    except ValueError:
        return False
def same(got, want):
    got, want = got.split(), want.split()
    return len(got) == len(want) and all(same_token(a, b) for a, b in zip(got, want))
for test in json.load(open("tests.json", encoding="utf8")):
    functional = test["testtype"] == "functional"
    command = [sys.executable, "-I", "-c", CALL, "solution.py", sys.argv[1]] if functional else [sys.executable, "-I", "solution.py"]
    try:
        result = subprocess.run(command, input=test["input"], capture_output=True, text=True, timeout=10, encoding="utf8")
    except subprocess.TimeoutExpired:
        sys.exit(1)
    if result.returncode != 0:
        sys.exit(1)
    if functional:
        lines = result.stdout.strip().split("\n")
        try:
            ok = json.loads(lines[-1]) == json.loads(test["output"])
        except ValueError:
            ok = False
    else:
        ok = same(result.stdout, test["output"])
    if not ok:
        sys.exit(1)
`;

async function passes(task: Task, code: string): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), "mbpp-"));
  try {
    if (task.tests) {
      await writeFile(join(dir, "solution.py"), code);
      await writeFile(join(dir, "tests.json"), JSON.stringify(task.tests));
      await writeFile(join(dir, "harness.py"), LCB_HARNESS);
      await run(PYTHON, ["-I", "harness.py", task.func_name ?? ""], { cwd: dir, timeout: 20 * 60_000, maxBuffer: 1 << 20 });
      return true;
    }
    await writeFile(join(dir, "run.py"), `${code}\n\n${task.test}\n`);
    await run(PYTHON, ["-I", "run.py"], { cwd: dir, timeout: 20_000, maxBuffer: 1 << 20 });
    return true;
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}

// Harness check: every canonical solution passes its hidden tests and a stub fails them.
async function selfcheck(): Promise<void> {
  if (!existsSync(PYTHON)) throw new Error("run `npm run bench -- setup` first");
  const tasks = await readJsonl<Task>(DATA);
  const failed: number[] = [];
  await mapLimit(tasks, 8, async (task) => {
    const name = task.entry_point ?? /def\s+(\w+)/.exec(task.code)?.[1] ?? "missing";
    const canonical = await passes(task, extractCode("Solution:\n```python\n" + task.code + "\n```"));
    const stub = await passes(task, `def ${name}(*args, **kwargs):\n    return None\n`);
    if (!canonical || stub) failed.push(task.task_id);
  });
  // Tasks whose canonical fails or whose stub passes cannot label candidates; generate skips them.
  await writeFile(EXCLUDED, JSON.stringify(failed.sort((a, b) => a - b)));
  console.log(`selfcheck: ${tasks.length - failed.length}/${tasks.length} ok${failed.length ? `; excluded: ${failed.join(", ")}` : ""}`);
}

async function label(): Promise<void> {
  if (!existsSync(PYTHON)) throw new Error("run `npm run bench -- setup` first");
  const tasks = new Map((await readJsonl<Task>(DATA)).map((task) => [task.task_id, task]));
  const path = join(RUN_DIR, "labels.jsonl");
  const done = new Set((await readJsonl<{ task_id: number }>(path)).map((row) => row.task_id));
  const rows = (await readJsonl<{ task_id: number; candidates: string[] }>(join(RUN_DIR, "candidates.jsonl")))
    .filter((row) => !done.has(row.task_id));
  // Time limits make labels sensitive to CPU load: one candidate per core, candidates of a task in sequence.
  await mapLimit(rows, Math.max(1, availableParallelism() - 2), async (row) => {
    const task = tasks.get(row.task_id)!;
    const pass: boolean[] = [];
    for (const text of row.candidates) pass.push(await passes(task, extractCode(text)));
    await append(path, { task_id: row.task_id, pass });
  });
  const labels = await readJsonl<{ pass: boolean[] }>(path);
  const mixed = labels.filter(({ pass }) => pass.some(Boolean) && !pass.every(Boolean)).length;
  console.log(`labeled ${labels.length} tasks; mixed (selectable) ${mixed}`);
}

const LEVELS = [
  "Fails the criterion",
  "Partly meets the criterion, with significant gaps or bugs",
  "Mostly meets the criterion, with minor gaps",
  "Fully meets the criterion",
];

// Prototype of the proposed backend: one request per candidate, one Score per criterion.
async function typesafeScore(task: string, candidate: string, criteria: Criterion[], model = TYPESAFE_MODEL): Promise<number> {
  const useOpencodeGo = !process.env.TYPESAFE_API_KEY && Boolean(process.env.OPENCODE_API_KEY);
  const key = process.env.TYPESAFE_API_KEY || process.env.OPENCODE_API_KEY;
  if (!key) throw new Error("set TYPESAFE_API_KEY or OPENCODE_API_KEY");
  const questions = Object.fromEntries(criteria.map(({ name, description }, index) => [`c${index}`, {
    type: "score",
    instructions: {
      criterion: `${name}: ${description}`,
      question: "How well does `candidate_solution` meet `criterion` for `task`? Check the code against what `task` asks.",
    },
    criteria: LEVELS,
  }]));
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(useOpencodeGo ? OPENCODE_GO_SYSTEMONE : "https://api.typesafe.ai/v1/systemone", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
        ...(useOpencodeGo ? { "user-agent": "pi-self-verify/0.1" } : {}),
      },
      body: JSON.stringify({ model, state: { task, candidate_solution: candidate }, questions }),
      redirect: "error",
      signal: AbortSignal.timeout(5 * 60_000),
    });
    if ((response.status === 429 || response.status === 529) && attempt < 5) {
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
      continue;
    }
    const data = await response.json() as { answers?: Record<string, { score: number }> };
    if (!response.ok || !data.answers) throw new Error(`TypeSafe request failed (${response.status}): ${JSON.stringify(data).slice(0, 300)}`);
    const scores = criteria.map((_, index) => data.answers![`c${index}`].score / (LEVELS.length - 1));
    return scores.reduce((sum, score) => sum + score, 0) / scores.length;
  }
}

async function selectTypesafe(task: string, candidates: string[], criteria: Criterion[], model?: string): Promise<{ winner: number; scores: number[] }> {
  const scores = await Promise.all(candidates.map((candidate) => typesafeScore(task, candidate, criteria, model)));
  return { winner: scores.indexOf(Math.max(...scores)), scores };
}

// Production verifier path: real runSelfVerify, with `pi` replaced by the stored candidates.
async function selectDeepseek(task: string, candidates: string[], workspace: string, evals = 2, model = VERIFIER_MODEL): Promise<{ winner: number; scores: number[] }> {
  let call = 0;
  const result = await runSelfVerify({
    cwd: workspace,
    task,
    candidateCount: candidates.length,
    verifierModel: model,
    // Production defaults, pinned so local Pi settings cannot change the baseline.
    evals,
    pivots: 1,
    topLogprobs: 20,
    runCommand: async () => {
      const text = candidates[call++];
      const event = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } };
      return { stdout: `${JSON.stringify(event)}\n`, stderr: "", code: 0 };
    },
  });
  return { winner: result.winnerIndex, scores: result.scores };
}

// Cascade: TypeSafe drops the lowest-scored candidate, DeepSeek picks among the rest.
async function selectPrefilter(task: string, candidates: string[], workspace: string): Promise<{ winner: number; scores: number[] }> {
  const { scores } = await selectTypesafe(task, candidates, CRITERIA.slice(0, 1));
  const dropped = scores.indexOf(Math.min(...scores));
  const kept = candidates.map((_, index) => index).filter((index) => index !== dropped);
  const picked = await selectDeepseek(task, kept.map((index) => candidates[index]), workspace);
  return { winner: kept[picked.winner], scores };
}

// Isolate the baseline from local Pi settings and shell overrides.
function isolateVerifierEnv(): void {
  process.env.DEEPSEEK_EFFORT ??= "high";
  delete process.env.VERIFIER_EVALS;
  delete process.env.VERIFIER_PIVOTS;
  delete process.env.VERIFIER_BASE_URL;
  delete process.env.OPENAI_BASE_URL;
  delete process.env.VERIFIER_PROVIDER;
}

async function select(method: string): Promise<void> {
  // typesafe-correctness drops the Verification criterion: the best dev-split design.
  const typesafeCriteria: Record<string, Criterion[]> = { typesafe: CRITERIA, "typesafe-correctness": CRITERIA.slice(0, 1), "typesafe-preview": CRITERIA.slice(0, 1) };
  // Cheaper DeepSeek settings, each against the production default.
  const deepseekVariants: Record<string, { effort?: string; evals?: number; model?: string }> = {
    deepseek: {}, "deepseek-off": { effort: "off" }, "deepseek-low": { effort: "low" }, "deepseek-evals1": { evals: 1 },
    // Same runSelfVerify path through OpenRouter's OpenAI-compatible API.
    glm: { model: "z-ai/glm-5.3-flash" },
  };
  const variant = deepseekVariants[method];
  const deepseek = Boolean(variant) || method === "prefilter";
  if (!deepseek && !typesafeCriteria[method]) throw new Error(`select ${[...Object.keys(deepseekVariants), "prefilter", ...Object.keys(typesafeCriteria)].join("|")}`);
  const tasks = new Map((await readJsonl<Task>(DATA)).map((task) => [task.task_id, task]));
  const labels = new Map((await readJsonl<{ task_id: number; pass: boolean[] }>(join(RUN_DIR, "labels.jsonl")))
    .map((row) => [row.task_id, row.pass]));
  const path = join(RUN_DIR, `select-${method}.jsonl`);
  const done = new Set((await readJsonl<Selection>(path)).filter((row) => !row.error).map((row) => row.task_id));
  const rows = (await readJsonl<{ task_id: number; candidates: string[] }>(join(RUN_DIR, "candidates.jsonl")))
    .filter((row) => {
      const pass = labels.get(row.task_id);
      // --all also runs the verifier where the pick cannot matter, to measure its cost on every task.
      return pass && (rest.includes("--all") || (pass.some(Boolean) && !pass.every(Boolean))) && !done.has(row.task_id);
    });
  const workspace = await mkdtemp(join(tmpdir(), "self-verify-bench-"));
  if (variant?.effort) process.env.DEEPSEEK_EFFORT = variant.effort;
  isolateVerifierEnv();
  if (variant?.model) {
    if (!process.env.OPENROUTER_API_KEY) throw new Error("set OPENROUTER_API_KEY");
    process.env.VERIFIER_BASE_URL = OPENROUTER;
    process.env.VERIFIER_API_KEY = process.env.OPENROUTER_API_KEY;
    process.env.VERIFIER_MAX_TOKENS ??= "32768";
  }
  let finished = 0;
  await mapLimit(rows, deepseek ? 4 : 8, async (row) => {
    const task = taskText(tasks.get(row.task_id)!);
    const counted: Usage = { input: 0, output: 0 };
    const started = Date.now();
    let entry: Selection;
    try {
      const picked = await taskUsage.run(counted, () => variant
        ? selectDeepseek(task, row.candidates, workspace, variant.evals, variant.model)
        : method === "prefilter" ? selectPrefilter(task, row.candidates, workspace)
        : selectTypesafe(task, row.candidates, typesafeCriteria[method], method === "typesafe-preview" ? "jev-preview" : undefined));
      entry = { task_id: row.task_id, ...picked, ms: Date.now() - started, usage: { input: 0, output: 0 } };
    } catch (error) {
      entry = { task_id: row.task_id, winner: -1, scores: [], ms: Date.now() - started, usage: { input: 0, output: 0 }, error: (error as Error).message };
      console.error(`task ${row.task_id}: ${entry.error}`);
    }
    entry.usage = counted;
    await append(path, entry);
    finished += 1;
    if (finished % 10 === 0) console.log(`${method}: ${finished}/${rows.length}`);
  });
  await rm(workspace, { recursive: true, force: true });
  console.log(`${method}: ${rows.length} tasks; tokens in=${usage.input} out=${usage.output}`);
}

interface Timed { ms: number; usage: Usage }
interface CostRow { task_id: number; candidates: Timed[]; verifier: Timed; error?: string }

async function timed<T>(fn: () => Promise<T>): Promise<Timed & { value: T }> {
  const counted: Usage = { input: 0, output: 0 };
  const started = Date.now();
  const value = await taskUsage.run(counted, fn);
  return { value, ms: Date.now() - started, usage: counted };
}

// Latency and cost on every task (not only mixed ones): N parallel candidates, then the
// production verifier. One plain candidate is the no-self-verify baseline.
async function cost(limit: number): Promise<void> {
  const tasks = (await readJsonl<Task>(DATA)).slice(0, limit);
  if (!tasks.length) throw new Error("run `npm run bench -- fetch` first");
  const path = join(RUN_DIR, "cost.jsonl");
  const done = new Set((await readJsonl<CostRow>(path)).filter((row) => !row.error).map((row) => row.task_id));
  const todo = tasks.filter((task) => !done.has(task.task_id));
  const workspace = await mkdtemp(join(tmpdir(), "self-verify-bench-"));
  isolateVerifierEnv();
  let finished = 0;
  // ponytail: 4 tasks x N candidates in flight, so latency includes provider load at that concurrency; use --limit with BENCH_COST_CONCURRENCY=1 if that matters.
  await mapLimit(todo, Number(process.env.BENCH_COST_CONCURRENCY || 4), async (task) => {
    const text = taskText(task);
    try {
      const prompt = candidatePrompt(text, CRITERIA);
      const candidates = await Promise.all(Array.from({ length: CANDIDATES }, () => timed(() => deepseekCandidate(prompt))));
      const verifier = await timed(() => selectDeepseek(text, candidates.map(({ value }) => value), workspace));
      await append(path, {
        task_id: task.task_id,
        candidates: candidates.map(({ ms, usage }) => ({ ms, usage })),
        verifier: { ms: verifier.ms, usage: verifier.usage },
      });
    } catch (error) {
      console.error(`task ${task.task_id}: ${(error as Error).message}`);
      await append(path, { task_id: task.task_id, candidates: [], verifier: { ms: 0, usage: { input: 0, output: 0 } }, error: (error as Error).message });
    }
    finished += 1;
    if (finished % 5 === 0) console.log(`cost: ${finished}/${todo.length}`);
  });
  await rm(workspace, { recursive: true, force: true });
  await costReport();
}

const PRICE_IN = Number(process.env.BENCH_PRICE_IN || 0.15);
const PRICE_OUT = Number(process.env.BENCH_PRICE_OUT || 0.6);
const dollars = (usage: Usage) => (usage.input * PRICE_IN + usage.output * PRICE_OUT) / 1e6;
const add = (a: Usage, b: Usage): Usage => ({ input: a.input + b.input, output: a.output + b.output });
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const quantile = (values: number[], q: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))];

// The decisive comparison on every task: Pi's default single answer, self-verify (BENCH_RUN, `select deepseek --all`),
// and one answer that spends more on thinking instead (BENCH_BASELINE_RUN, BENCH_CANDIDATES=1).
async function compare(): Promise<void> {
  const baselineDir = join(BENCH, "runs", process.env.BENCH_BASELINE_RUN || "");
  if (!process.env.BENCH_BASELINE_RUN || !existsSync(baselineDir)) throw new Error("set BENCH_BASELINE_RUN to the single-candidate run");
  type Row = { task_id: number; timing: Timed[] };
  const byId = async <T extends { task_id: number }>(path: string) => new Map((await readJsonl<T>(path)).map((row) => [row.task_id, row]));
  const labels = await byId<{ task_id: number; pass: boolean[] }>(join(RUN_DIR, "labels.jsonl"));
  const runs = await byId<Row>(join(RUN_DIR, "candidates.jsonl"));
  const verifier = await byId<Selection>(join(RUN_DIR, "select-deepseek.jsonl"));
  const baseLabels = await byId<{ task_id: number; pass: boolean[] }>(join(baselineDir, "labels.jsonl"));
  const baseRuns = await byId<Row>(join(baselineDir, "candidates.jsonl"));
  const ids = [...labels.keys()].filter((id) => runs.get(id)?.timing && !verifier.get(id)?.error && verifier.has(id) && baseLabels.has(id) && baseRuns.get(id)?.timing);
  if (!ids.length) throw new Error("no task has every arm; run generate, label and `select deepseek --all`");
  const arms = {
    "one candidate (Pi default effort)": ids.map((id) => {
      const pass = labels.get(id)!.pass, timing = runs.get(id)!.timing;
      return { pass: mean(pass.map(Number)), ms: mean(timing.map(({ ms }) => ms)), cost: mean(timing.map(({ usage }) => dollars(usage))) };
    }),
    [`self-verify (best of ${CANDIDATES} + verifier)`]: ids.map((id) => {
      const pass = labels.get(id)!.pass, timing = runs.get(id)!.timing, picked = verifier.get(id)!;
      return {
        pass: Number(pass[picked.winner]),
        ms: Math.max(...timing.map(({ ms }) => ms)) + picked.ms,
        cost: timing.reduce((sum, { usage }) => sum + dollars(usage), 0) + dollars(picked.usage),
      };
    }),
    [`one candidate (${process.env.BENCH_BASELINE_RUN})`]: ids.map((id) => {
      const timing = baseRuns.get(id)!.timing[0];
      return { pass: Number(baseLabels.get(id)!.pass[0]), ms: timing.ms, cost: dollars(timing.usage) };
    }),
  };
  const selfVerify = Object.values(arms)[1].map(({ pass }) => pass);
  const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
  const lines = [
    `# Is self-verify worth it? (${process.env.BENCH_RUN || "default"} vs ${process.env.BENCH_BASELINE_RUN}, ${DATASET})`,
    "",
    `Tasks: ${ids.length}, scored on every task (not only mixed ones). Prices: $${PRICE_IN} in / $${PRICE_OUT} out per million tokens.`,
    "",
    "| Arm | Pass rate | Self-verify minus arm (95% CI) | Median latency s | p90 latency s | Cost/task |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const [index, [name, rows]] of Object.entries(arms).entries()) {
    const pass = rows.map((row) => row.pass);
    const diffs = selfVerify.map((value, index) => value - pass[index]);
    const [low, high] = bootstrap(diffs);
    const ms = rows.map((row) => row.ms);
    lines.push(`| ${name} | ${pct(mean(pass))} | ${index === 1 ? "" :`${pct(mean(diffs))} (${pct(low)} to ${pct(high)})`} `
      + `| ${(quantile(ms, 0.5) / 1000).toFixed(1)} | ${(quantile(ms, 0.9) / 1000).toFixed(1)} | $${mean(rows.map((row) => row.cost)).toFixed(4)} |`);
  }
  const text = `${lines.join("\n")}\n`;
  await writeFile(join(RUN_DIR, "compare.md"), text);
  console.log(text);
}

async function costReport(): Promise<void> {
  const rows = (await readJsonl<CostRow>(join(RUN_DIR, "cost.jsonl"))).filter((row) => !row.error);
  if (!rows.length) throw new Error("no cost rows; run `npm run bench -- cost` first");
  // The expected plain run is the mean candidate; candidates run in parallel, so the slowest one gates the verifier.
  const phases = rows.map((row) => {
    const candidateUsage = row.candidates.map(({ usage }) => usage).reduce(add, { input: 0, output: 0 });
    const n = row.candidates.length;
    const single: Timed = { ms: mean(row.candidates.map(({ ms }) => ms)), usage: { input: candidateUsage.input / n, output: candidateUsage.output / n } };
    const candidates: Timed = { ms: Math.max(...row.candidates.map(({ ms }) => ms)), usage: candidateUsage };
    const total: Timed = { ms: candidates.ms + row.verifier.ms, usage: add(candidateUsage, row.verifier.usage) };
    return { single, candidates, verifier: row.verifier, total };
  });
  type Phase = typeof phases[number];
  const line = (name: string, pick: (phase: Phase) => Timed) => {
    const values = phases.map(pick);
    const ms = values.map(({ ms }) => ms);
    const seconds = (q: number) => (quantile(ms, q) / 1000).toFixed(1);
    return `| ${name} | ${seconds(0.5)} | ${seconds(0.9)} | ${Math.round(mean(values.map(({ usage }) => usage.input)))} `
      + `| ${Math.round(mean(values.map(({ usage }) => usage.output)))} | $${mean(values.map(({ usage }) => dollars(usage))).toFixed(4)} |`;
  };
  const median = (pick: (phase: Phase) => number) => quantile(phases.map(pick), 0.5).toFixed(1);
  const text = [
    `# Self-verify latency and cost (${process.env.BENCH_RUN || "default"})`,
    "",
    `Tasks: ${rows.length} from ${DATASET}. Candidates: ${CANDIDATES} x ${CANDIDATE_MODEL} (effort ${CANDIDATE_EFFORT}), in parallel. `
      + `Verifier: ${VERIFIER_MODEL} (effort ${process.env.DEEPSEEK_EFFORT || "high"}, evals 2). `
      + `Prices: $${PRICE_IN} in / $${PRICE_OUT} out per million tokens, no cache discount.`,
    "",
    "| Phase | Median latency s | p90 latency s | Input tokens/task | Output tokens/task | Cost/task |",
    "| --- | --- | --- | --- | --- | --- |",
    line("one plain candidate (baseline)", (phase) => phase.single),
    line(`${CANDIDATES} candidates in parallel`, (phase) => phase.candidates),
    line("verifier", (phase) => phase.verifier),
    line("self-verify total", (phase) => phase.total),
    "",
    `Median per-task change against the baseline: latency x${median((phase) => phase.total.ms / phase.single.ms)}, `
      + `cost x${median((phase) => dollars(phase.total.usage) / dollars(phase.single.usage))}.`,
    "",
  ].join("\n");
  await writeFile(join(RUN_DIR, "cost.md"), text);
  console.log(text);
}

function bootstrap(diffs: number[], iterations = 10_000): [number, number] {
  const random = seeded(42);
  const means = Array.from({ length: iterations }, () => {
    let sum = 0;
    for (let index = 0; index < diffs.length; index += 1) sum += diffs[Math.floor(random() * diffs.length)];
    return sum / diffs.length;
  }).sort((a, b) => a - b);
  return [means[Math.floor(iterations * 0.025)], means[Math.floor(iterations * 0.975)]];
}

async function report(): Promise<void> {
  const labels = new Map((await readJsonl<{ task_id: number; pass: boolean[] }>(join(RUN_DIR, "labels.jsonl")))
    .map((row) => [row.task_id, row.pass]));
  const methods = ["deepseek", "deepseek-off", "deepseek-low", "deepseek-evals1", "glm", "prefilter", "typesafe", "typesafe-correctness", "typesafe-preview"]
    .filter((method) => existsSync(join(RUN_DIR, `select-${method}.jsonl`)));
  const selections = new Map<string, Map<number, Selection>>();
  const failures: string[] = [];
  for (const method of methods) {
    const all = await readJsonl<Selection>(join(RUN_DIR, `select-${method}.jsonl`));
    const rows = all.filter((row) => !row.error);
    selections.set(method, new Map(rows.map((row) => [row.task_id, row])));
    // A task that never succeeded is a verifier failure; it is reported, not silently dropped.
    const ok = new Set(rows.map((row) => row.task_id));
    const failed = [...new Map(all.filter((row) => row.error && !ok.has(row.task_id)).map((row) => [row.task_id, row.error])).entries()];
    failures.push(`${method}: ${failed.length ? failed.map(([id, error]) => `task ${id} (${error})`).join("; ") : "none"}`);
  }
  // Compare only tasks every method answered, so the pairing is exact.
  const mixed = (id: number) => labels.get(id)!.some(Boolean) && !labels.get(id)!.every(Boolean);
  const ids = [...labels.keys()].filter((id) => mixed(id) && methods.every((method) => selections.get(method)!.has(id)));
  const allLabels = [...labels.values()];
  const lines = [
    `# Self-verify selection benchmark (${process.env.BENCH_RUN || "default"})`,
    "",
    `Candidates: ${CANDIDATE_MODEL} (effort ${CANDIDATE_EFFORT}), ${CANDIDATES} per task. Verifier: ${VERIFIER_MODEL}; TypeSafe: ${TYPESAFE_MODEL}. Labeled tasks: ${allLabels.length}; `
      + `all pass: ${allLabels.filter((pass) => pass.every(Boolean)).length}; `
      + `none pass: ${allLabels.filter((pass) => !pass.some(Boolean)).length}; mixed and scored by every method: ${ids.length}.`,
    "",
    `Verifier failures (excluded from the comparison): ${failures.join(" | ")}.`,
    "",
    "Selection pass rate on mixed tasks (random = expected value of a uniform pick, oracle = 1).",
    "",
    "| Split | n | Method | Pass rate | vs random (95% CI) | vs deepseek (95% CI) |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const [split, keep] of [["dev", isDev], ["test", (id: number) => !isDev(id)], ["all", () => true]] as const) {
    const subset = ids.filter(keep);
    if (!subset.length) continue;
    const pick = (method: string, id: number) => Number(labels.get(id)![selections.get(method)!.get(id)!.winner]);
    const random = subset.map((id) => labels.get(id)!.filter(Boolean).length / labels.get(id)!.length);
    const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
    const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
    const versus = (picked: number[], baseline: number[]) => {
      const diffs = picked.map((value, index) => value - baseline[index]);
      const [low, high] = bootstrap(diffs);
      return `${pct(mean(diffs))} (${pct(low)} to ${pct(high)})`;
    };
    const deepseek = selections.has("deepseek") ? subset.map((id) => pick("deepseek", id)) : undefined;
    lines.push(`| ${split} | ${subset.length} | random | ${pct(mean(random))} | | |`);
    for (const method of methods) {
      const picked = subset.map((id) => pick(method, id));
      lines.push(`| ${split} | ${subset.length} | ${method} | ${pct(mean(picked))} | ${versus(picked, random)} | ${method === "deepseek" || !deepseek ? "" : versus(picked, deepseek)} |`);
    }
  }
  lines.push("", "| Method | Input tokens | Output tokens | Median ms per task |", "| --- | --- | --- | --- |");
  for (const method of methods) {
    const rows = ids.map((id) => selections.get(method)!.get(id)!);
    const ms = rows.map((row) => row.ms).sort((a, b) => a - b);
    const sum = (key: keyof Usage) => rows.reduce((total, row) => total + row.usage[key], 0);
    lines.push(`| ${method} | ${sum("input")} | ${sum("output")} | ${ms[Math.floor(ms.length / 2)] ?? 0} |`);
  }
  const text = `${lines.join("\n")}\n`;
  await writeFile(join(RUN_DIR, "report.md"), text);
  console.log(text);
}

const [command, ...rest] = process.argv.slice(2);
const limitIndex = rest.indexOf("--limit");
const limit = limitIndex >= 0 ? Number(rest[limitIndex + 1]) : Infinity;
const commands: Record<string, () => Promise<void>> = {
  setup,
  fetch: fetchDataset,
  selfcheck,
  generate: () => generate(limit),
  label,
  select: () => select(rest[0]),
  report,
  compare,
  cost: () => rest.includes("--report") ? costReport() : cost(limit),
};
if (!commands[command]) {
  console.error(`usage: npm run bench -- ${Object.keys(commands).join("|")}`);
  process.exit(1);
}
await commands[command]();
