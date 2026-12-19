# Changelog

## 0.1.0-rc.6 - 2026-12-19

- Add an optional OpenCode Go System One verifier backend
  (`VERIFIER_PROVIDER=opencode-go`, default `jev-1.14`). It reads
  `OPENCODE_API_KEY` or a Pi credential from `/login opencode`; the key is only
  sent to `opencode.ai`.
- Retry transient verifier HTTP `429` and `5xx` responses with exponential
  backoff, up to five times. Skip whitespace tokens between score tags and their
  letters so valid verifier responses are not rejected.
- Stop double-counting ring pairs during the pivot pass in tournament ranking.
- Make `self_verify` opt-in: remove proactive prompt guidelines and scope skill
  instructions to explicit user requests.
- Record verifier backend, provider, effective scoring criteria, and one-shot
  `evals`/`pivots` as `null` in trail entries. Cap `evals` at 10.
- Add regression coverage for stored provider key host checks and candidate
  isolation flags.
- Extend the development benchmark with OpenCode Go transport, a cost report,
  and `.env.example`; document the OpenCode Go Chat Completions logprob
  limitation.

## 0.1.0-rc.5 - 2026-10-18

- Security: start candidate subprocesses with `--no-approve` instead of
  `--approve`. Before, a repository's `.pi/settings.json` could make each
  candidate install the packages it lists, running their npm install scripts,
  even when the user had not trusted the project.
- Security: reject a Vertex `location` that is not a plain region name. Before,
  a project setting such as `"location": "evil.example#"` sent the Vertex
  request, with its API key or access token, to another host.
- Add an optional TypeSafe verifier backend (`VERIFIER_PROVIDER=typesafe`). It
  reads `TYPESAFE_API_KEY` or the key stored by `/login typesafe`.
- Send `DEEPSEEK_API_KEY` only to `api.deepseek.com`, and `OPENAI_API_KEY` only to
  `api.openai.com` or the `OPENAI_BASE_URL` endpoint. Before, either key could be
  sent to any custom `VERIFIER_BASE_URL`. Use `VERIFIER_API_KEY` for other endpoints.
- Send `thinking: disabled` to DeepSeek when the verifier effort is `off`. Before,
  `off` left DeepSeek's default thinking on. On the benchmark, a verifier with no
  thinking picks no better than random, so `off` is not recommended.
- Add a development-only selection benchmark (`npm run bench`) and a README chart
  of its results.

## 0.1.0-rc.4 - 2026-08-22

- Update the development-only `tsx`/`esbuild` toolchain to resolve GHSA-67mh-4wv8-2f99.

## 0.1.0-rc.3 - 2026-08-22

- Require usable token top-logprobs for both verifier score tags and apply a fixed verifier-request deadline.
- Reuse unordered tournament comparisons, protect local artifacts, and correct artifact-write wording.

## 0.1.0-rc.2 - 2026-08-22

- Add a complete safe `.pi/settings.json` reference and support its candidate,
  token-budget, and DeepSeek-effort values.
- Prevent a project setting from authorizing a stored credential for a custom
  verifier endpoint.

## 0.1.0-rc.1 - 2026-08-22

- Add the `self_verify` Pi tool, `/self-verify` command, and workflow skill.
- Generate read-only best-of-N candidates and rank them with fine-grained
  logprob scoring and a probabilistic pivot tournament.
- Support DeepSeek, Vertex Gemini, OpenAI-compatible hosted providers, and
  local vLLM/SGLang endpoints.
- Persist candidates, winners, scores, and trail artifacts under `.pi/verify/`.
