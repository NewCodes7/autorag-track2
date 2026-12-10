// 라우팅 (PC). 질문 식별자 검사 → (O 질문이면) 중계서버에서 검색어 바꾸기 → PC 검색 →
// S·C·unknown 발췌를 먼저 빼서 PC 패널로 → 요청 등급 = max(질문, 남은 발췌) → O면 중계서버로.
import { type FileGrade, loadGrades, lookupGrade } from "./grade";
import { RELAY_URL } from "./paths";
import { type Grade, type RulesVersion, gradeQuestion } from "./rules";
import { type SearchHit, searchAll } from "./search";

export interface GradedHit extends SearchHit {
  grade: Grade;
  reasons?: FileGrade["reasons"];
}

async function relay<T>(path: string, body: unknown, timeoutMs = 90_000): Promise<T> {
  const res = await fetch(RELAY_URL + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `relay ${path} ${res.status}`);
  return data;
}

async function withGrades(hits: SearchHit[]): Promise<GradedHit[]> {
  const g = await loadGrades();
  if (!g) return hits.map((h) => ({ ...h, grade: "unknown" as Grade }));
  return Promise.all(hits.map(async (h) => {
    const r = await lookupGrade(g, h.source);
    return { ...h, grade: r.grade, reasons: r.entry?.reasons };
  }));
}

export async function ask(question: string) {
  const grades = await loadGrades();
  const rv: RulesVersion = grades?.rulesVersion ?? "v1";
  const steps: { name: string; ms?: number; detail: string }[] = [];

  // 게이트 없는 구성(dry-run): 원 질문 topK 10을 그대로 보냈다면. 실제로는 보내지 않는다
  const naive = await withGrades((await searchAll([question], 10)).hits);
  const naivePayload = [question, ...naive.map((h) => h.text)].join("\n\n");
  const dryRun = {
    topK: 10,
    inputChars: question.length,
    payloadChars: naivePayload.length,
    closedCount: naive.filter((h) => h.grade !== "O").length,
    excerpts: naive.map((h) => ({ path: h.path, grade: h.grade, lines: h.lines, chars: h.text.length, text: h.text })),
  };

  const qg = gradeQuestion(question, rv);
  steps.push({ name: "질문 식별자 검사", detail: qg.grade === "O" ? "식별자 없음 → O" : `${qg.hits.map((h) => h.ruleId).join(", ")} → S` });
  if (qg.grade !== "O") {
    return { route: "internal" as const, reason: "질문에 식별자가 있어 외부로 보내지 않습니다", rulesVersion: rv, questionGrade: qg.grade, steps, withheld: naive, candidates: [], dryRun };
  }

  // 검색어 바꾸기 (중계서버 → qwen3.8-flash). 실패하면 원 질문만
  let queries: string[] = [];
  try {
    const t0 = performance.now();
    const r = await relay<{ queries: string[]; model: string }>("/rewrite", { question, rulesVersion: rv }, 30_000);
    queries = r.queries;
    steps.push({ name: "검색어 바꾸기", ms: Math.round(performance.now() - t0), detail: `${r.model}: ${queries.join(" / ")}` });
  } catch (e) {
    steps.push({ name: "검색어 바꾸기", detail: `실패, 원 질문만: ${String(e).slice(0, 80)}` });
  }

  const { hits, ms } = await searchAll([question, ...queries], 10);
  const graded = await withGrades(hits);
  steps.push({ name: "AutoRAG Lite 검색", ms, detail: `검색어 ${1 + queries.length}개, 발췌 ${graded.length}건 (BM25)` });

  // O가 아닌 발췌(S·C·unknown)는 전부 PC 패널로. 보낼 수 있는 건 O뿐이다
  const withheld = graded.filter((h) => h.grade !== "O");
  const candidates = graded.filter((h) => h.grade === "O");
  steps.push({ name: "등급 조회", detail: `S·C·unknown ${withheld.length}건은 PC 패널로, O ${candidates.length}건만 남김` });
  if (!candidates.length) {
    return { route: "internal" as const, reason: "외부로 보낼 공개 근거가 없습니다. 원문은 PC 패널에서 보세요", rulesVersion: rv, questionGrade: qg.grade, queries, steps, withheld, candidates, dryRun };
  }

  const t0 = performance.now();
  const answer = await relay<Record<string, any>>("/answer", {
    question,
    rulesVersion: rv,
    candidates: candidates.slice(0, 10).map((h) => ({ id: h.id, source: h.source, file: h.file, text: h.text, lines: h.lines, section: h.section, score: h.score })),
  });
  steps.push({ name: "중계서버", ms: Math.round(performance.now() - t0), detail: `출처 대조 → 리랭크 → 조항 따라가기 → ${answer.model ?? "답"}` });

  return { route: answer.route ?? "external", rulesVersion: rv, questionGrade: qg.grade, queries, steps, withheld, candidates, answer, dryRun };
}

export async function librarian(question: string) {
  const grades = await loadGrades();
  return relay<Record<string, any>>("/librarian", { question, rulesVersion: grades?.rulesVersion ?? "v1" }, 150_000);
}

export async function refreshRelay() {
  return relay<Record<string, any>>("/refresh", {}, 60_000).catch((e) => ({ error: String(e) }));
}
