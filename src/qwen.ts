// 제공 Qwen API 호출. 중계서버 프로세스에서만 import한다 (키는 .env.relay).
// 모든 호출에 enable_thinking: false를 명시한다 (필드를 빼면 서버 기본값으로 thinking이 켜진다. 12-10 스모크 확인).
import { type EgressExcerpt, logEgress } from "./egress";

const KEY = process.env.DASHSCOPE_API_KEY ?? "";
const BASE = (process.env.DASHSCOPE_BASE_URL ?? "https://dashscope-intl.aliyuncs.com/compatible-mode/v1").replace(/\/$/, "");
export const UPSTREAM_ORIGIN = BASE.replace(/\/compatible-mode\/v1$/, "");

export const MODELS = {
  rewrite: "qwen3.8-flash",
  rerank: "qwen3-rerank",
  answer: "qwen4-max",
  answerFallback: "qwen3.7-plus",
} as const;

export function assertKey() {
  if (!KEY) throw new Error("DASHSCOPE_API_KEY가 없습니다. bun --env-file=.env.relay 로 띄우세요.");
}

interface ChatJsonArgs {
  kind: "rewrite" | "answer";
  model: string;
  system: string;
  user: string;
  schemaName: string;
  schema: Record<string, unknown>;
  rulesVersion: string;
  excerpts?: EgressExcerpt[];
  /** 주면 스트리밍으로 받고, 지금까지 받은 본문 전체를 넘긴다 */
  onDelta?: (contentSoFar: string) => void;
  signal?: AbortSignal;
}

export async function chatJson<T>(a: ChatJsonArgs): Promise<{ data: T; ms: number; egressId: string; chars: number; model: string; ttftMs?: number }> {
  const body = {
    model: a.model,
    enable_thinking: false,
    ...(a.onDelta ? { stream: true } : {}),
    temperature: 0.2,
    messages: [
      { role: "system", content: a.system },
      { role: "user", content: a.user },
    ],
    response_format: { type: "json_schema", json_schema: { name: a.schemaName, strict: true, schema: a.schema } },
  };
  // 보내기 전에 기록한다. 시간 초과·연결 끊김이면 본문은 이미 나갔는데 응답이 없다 (통과 경로와 같은 순서)
  const rec = await logEgress({
    kind: a.kind,
    model: a.model,
    endpoint: "/compatible-mode/v1/chat/completions",
    rulesVersion: a.rulesVersion,
    payload: `${a.system}\n\n${a.user}`,
    excerpts: a.excerpts ?? [],
  });
  const t0 = performance.now();
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: a.signal ? AbortSignal.any([a.signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Qwen ${a.model} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  if (a.onDelta) {
    // OpenAI 호환 스트림: data: {choices:[{delta:{content}}]} … data: [DONE]
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "", content = "", ttft: number | undefined;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith("data:")) continue;
        const d = line.slice(5).trim();
        if (d === "[DONE]") continue;
        const c = (JSON.parse(d) as { choices?: { delta?: { content?: string } }[] }).choices?.[0]?.delta?.content;
        if (!c) continue;
        ttft ??= Math.round(performance.now() - t0);
        content += c;
        a.onDelta(content);
      }
    }
    return { data: JSON.parse(content) as T, ms: Math.round(performance.now() - t0), egressId: rec.id, chars: rec.chars, model: a.model, ttftMs: ttft };
  }
  const j = (await res.json()) as { choices: { message: { content: string } }[] };
  return { data: JSON.parse(j.choices[0]!.message.content) as T, ms: Math.round(performance.now() - t0), egressId: rec.id, chars: rec.chars, model: a.model };
}

export async function rerank(query: string, docs: { eid: string; text: string; file: string; lines?: [number, number] }[], topN: number, rulesVersion: string) {
  const rec = await logEgress({
    kind: "rerank",
    model: MODELS.rerank,
    endpoint: "/compatible-api/v1/reranks",
    rulesVersion,
    payload: [query, ...docs.map((d) => `[${d.eid}] ${d.text}`)].join("\n\n"),
    excerpts: docs.map((d) => ({ eid: d.eid, file: d.file, lines: d.lines })),
  });
  const t0 = performance.now();
  const res = await fetch(`${UPSTREAM_ORIGIN}/compatible-api/v1/reranks`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODELS.rerank, query, documents: docs.map((d) => d.text), top_n: topN }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`rerank ${res.status}`);
  const j = (await res.json()) as { results: { index: number; relevance_score: number }[] };
  return { order: j.results.map((r) => ({ index: r.index, score: r.relevance_score })), ms: Math.round(performance.now() - t0), egressId: rec.id };
}

/** 사서 루프용 통과 경로: AutoRAG Agent의 Qwen 호출을 그대로 넘기고 반출 기록에 남긴다 */
export async function passthrough(req: Request, path: string, rulesVersion: string): Promise<Response> {
  let body = await req.text();
  let model = "?";
  try {
    const j = JSON.parse(body) as { model?: string; enable_thinking?: boolean; reasoning_effort?: string };
    model = j.model ?? "?";
    // 사서 루프 본 루프는 SDK thinking 옵션으로도 enable_thinking: true를 보낸다 (12-10 확인). 중계서버가 끄고 보낸다
    if (j.enable_thinking !== false) {
      j.enable_thinking = false;
      delete j.reasoning_effort;
      body = JSON.stringify(j);
    }
  } catch {}
  await logEgress({ kind: "librarian", model, endpoint: path, rulesVersion, payload: body, excerpts: [] });
  const headers = new Headers(req.headers);
  headers.delete("host");
  headers.set("Authorization", `Bearer ${KEY}`);
  const res = await fetch(UPSTREAM_ORIGIN + path, { method: req.method, headers, body: body || undefined });
  const out = new Headers(res.headers);
  out.delete("content-encoding");
  out.delete("content-length");
  return new Response(res.body, { status: res.status, headers: out });
}
