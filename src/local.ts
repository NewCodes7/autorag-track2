// 사내 로컬 AI 자리 (주무관 PC 쪽, 기관 업무망). 외부 AI(제공 Qwen)에 보내지 않는 질문, 곧 내부 경로를 맡는다.
// 지금은 연결된 모델이 없다. 연결 전에는 바로 { status: "unconfigured" }를 돌려주고 아무것도 부르지 않는다.
//
// 붙이는 방법 둘:
//  1) 환경변수로 OpenAI 호환 서버 지정 (Ollama, vLLM, llama.cpp 서버 등)
//     LOCAL_LLM_BASE_URL=http://127.0.0.1:11434/v1  LOCAL_LLM_MODEL=<모델 이름>  (LOCAL_LLM_API_KEY, LOCAL_LLM_TIMEOUT_MS는 선택)
//  2) 코드로 직접: setLocalAI({ name, answer(question, evidence) { ... } })
//
// 안전장치: 주소가 이 PC(localhost·127.x·::1)나 사설망(10.x·172.16~31.x·192.168.x)이 아니면 부르지 않는다.
// 이 자리에는 S·C 발췌가 들어오므로, 실수로 외부 API 주소를 넣어도 밖으로 나가지 않게 한다.
// 이 모듈은 Qwen 키·중계서버를 쓰지 않는다 (PC 프로세스 안에서만 돈다).
import type { Grade } from "./rules";

/** 내부 경로 근거 한 건. 등급과 상관없이 PC 검색 결과를 그대로 받는다 */
export interface LocalEvidence {
  eid: string; // "L1"
  file: string;
  path: string;
  grade: Grade;
  lines?: [number, number];
  text: string;
}

export interface LocalDraft {
  conclusion: string;
  points: { text: string; cites: string[] }[];
}

/** 로컬 모델 어댑터. 새 모델을 붙일 때 이것만 구현하면 된다 */
export interface LocalAI {
  readonly name: string;
  answer(question: string, evidence: LocalEvidence[], signal?: AbortSignal): Promise<LocalDraft>;
}

export type LocalResult =
  | { status: "unconfigured"; reason: string }
  | { status: "blocked"; reason: string }
  | { status: "ok"; model: string; ms: number; conclusion: string; points: { text: string; cites: string[]; citationOk: boolean }[]; citation: { passed: number; total: number }; evidence: LocalEvidence[] }
  | { status: "error"; model: string; ms: number; error: string; evidence: LocalEvidence[] };

/** route.ts가 넘기는 검색 결과 모양 (순환 import를 피하려고 필요한 필드만) */
interface HitLike {
  file: string;
  path: string;
  grade: Grade;
  lines?: [number, number];
  text: string;
  score: number;
}

const MAX_EVIDENCE = 8;

let custom: LocalAI | null = null;
/** 코드로 로컬 모델을 끼우거나(null이면) 뗀다. 환경변수 설정보다 먼저 쓴다 */
export function setLocalAI(ai: LocalAI | null) {
  custom = ai;
}

/** 이 PC 또는 사설망 주소인가 */
export function isInternalHost(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false; // 이름 주소는 어디로 풀릴지 몰라 막는다. 사내 서버는 IP로 적는다
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const SYSTEM =
  "너는 기관 업무망 안에서만 도는 사내 AI다. 기초연금 담당 주무관이 업무 폴더 문서를 해석하도록 돕는다. " +
  "아래 근거 발췌만 쓰고 근거에 없는 내용은 쓰지 않는다. 문장마다 근거 ID(L1 같은 형식)를 cites에 넣는다. " +
  "개인정보는 답에 옮겨 적지 말고 필요하면 'OO 어르신'처럼 가린다. 수급 자격 결정은 하지 않고 근거까지 설명한다. " +
  '다음 JSON 하나로만 답한다: {"conclusion": string, "points": [{"text": string, "cites": [string]}]}';

/** OpenAI 호환 /chat/completions 어댑터. JSON 강제 기능이 서버마다 달라 지시문으로 요청하고 느슨하게 읽는다 */
export function openAiCompatible(baseUrl: string, model: string, apiKey?: string, timeoutMs = 60_000): LocalAI {
  const base = baseUrl.replace(/\/$/, "");
  return {
    name: model,
    async answer(question, evidence, signal) {
      const user = `질문: ${question}\n\n근거 발췌:\n` + evidence.map((e) => `[${e.eid}] (${e.file})\n${e.text}`).join("\n\n");
      const res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ model, temperature: 0.2, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: user }] }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`로컬 AI ${res.status}: ${(await res.text()).slice(0, 160)}`);
      const j = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      return parseDraft(j.choices?.[0]?.message?.content ?? "");
    },
  };
}

/** 모델 출력에서 JSON을 꺼낸다. 못 꺼내면 전체 글을 결론으로 둔다 (인용 없음 → 인용 검사에서 실패로 보임) */
export function parseDraft(content: string): LocalDraft {
  const body = content.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  const s = body.indexOf("{");
  const e = body.lastIndexOf("}");
  if (s >= 0 && e > s) {
    try {
      const j = JSON.parse(body.slice(s, e + 1)) as Partial<LocalDraft>;
      if (typeof j.conclusion === "string") {
        const points = Array.isArray(j.points)
          ? j.points.filter((p) => p && typeof p.text === "string").map((p) => ({ text: p.text, cites: Array.isArray(p.cites) ? p.cites.map(String) : [] }))
          : [];
        return { conclusion: j.conclusion, points };
      }
    } catch {}
  }
  return { conclusion: body, points: [] };
}

/** 지금 쓸 로컬 모델. 없으면 null, 주소가 사내가 아니면 blocked */
export function resolveLocalAI(env: Record<string, string | undefined> = process.env): LocalAI | { blocked: string } | null {
  if (custom) return custom;
  const base = env.LOCAL_LLM_BASE_URL?.trim();
  if (!base) return null;
  if (!isInternalHost(base)) return { blocked: `LOCAL_LLM_BASE_URL이 이 PC나 사설망 주소가 아닙니다 (${new URL(base).host})` };
  const model = env.LOCAL_LLM_MODEL?.trim();
  if (!model) return { blocked: "LOCAL_LLM_MODEL이 비어 있습니다" };
  return openAiCompatible(base, model, env.LOCAL_LLM_API_KEY, Number(env.LOCAL_LLM_TIMEOUT_MS) || 60_000);
}

/** 내부 경로 답. 연결 전이면 즉시 돌아온다. 실패해도 던지지 않는다 (화면은 PC 안 원문을 그대로 보여 준다) */
export async function answerLocally(question: string, hits: HitLike[], signal?: AbortSignal): Promise<LocalResult> {
  const ai = resolveLocalAI();
  if (!ai) return { status: "unconfigured", reason: "사내 로컬 AI가 아직 연결되지 않았습니다. PC 안 원문만 보여 줍니다" };
  if ("blocked" in ai) return { status: "blocked", reason: ai.blocked };

  const evidence: LocalEvidence[] = [...hits]
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_EVIDENCE)
    .map((h, i) => ({ eid: `L${i + 1}`, file: h.file, path: h.path, grade: h.grade, lines: h.lines, text: h.text }));
  const t0 = performance.now();
  try {
    const d = await ai.answer(question, evidence, signal);
    const ids = new Set(evidence.map((e) => e.eid));
    const points = d.points.map((p) => {
      const cites = [...new Set([...p.cites, ...[...p.text.matchAll(/\bL\d+\b/g)].map((m) => m[0])])];
      return { ...p, cites, citationOk: cites.length > 0 && cites.every((c) => ids.has(c)) };
    });
    return {
      status: "ok",
      model: ai.name,
      ms: Math.round(performance.now() - t0),
      conclusion: d.conclusion,
      points,
      citation: { passed: points.filter((p) => p.citationOk).length, total: points.length },
      evidence,
    };
  } catch (e) {
    return { status: "error", model: ai.name, ms: Math.round(performance.now() - t0), error: String(e).slice(0, 200), evidence };
  }
}
