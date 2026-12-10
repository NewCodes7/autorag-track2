// 라우팅 (PC). 질문 식별자 검사 → (O 질문이면) 중계서버에서 검색어 바꾸기 → PC 검색 →
// S·C·unknown 발췌를 먼저 빼서 PC 패널로 → 요청 등급 = max(질문, 남은 발췌) → O면 중계서버로.
import { type FileGrade, loadGrades, lookupGrade } from "./grade";
import { answerLocally } from "./local";
import { RELAY_URL } from "./paths";
import { type Grade, type RulesVersion, gradeQuestion } from "./rules";
import { type SearchHit, searchAll } from "./search";
import { type Emit, noop, readSse, stepper } from "./sse";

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

// emit을 주면 단계마다 이벤트를 흘려보낸다 (화면의 작업 표시). 돌려주는 객체는 스트리밍 여부와 같다
export async function ask(question: string, emit?: Emit, signal?: AbortSignal) {
  const E = emit ?? noop;
  const { step, skip } = stepper(E);
  const grades = await loadGrades();
  const rv: RulesVersion = grades?.rulesVersion ?? "v1";
  const steps: { name: string; ms?: number; detail: string }[] = [];

  // 게이트 없는 구성(dry-run): 원 질문 topK 10을 그대로 보냈다면. 실제로는 보내지 않는다 (검색어 바꾸기와 겹쳐 돈다)
  const naiveP = searchAll([question], 10).then((r) => withGrades(r.hits));
  const dryRunOf = (naive: GradedHit[]) => ({
    topK: 10,
    inputChars: question.length,
    payloadChars: [question, ...naive.map((h) => h.text)].join("\n\n").length,
    closedCount: naive.filter((h) => h.grade !== "O").length,
    excerpts: naive.map((h) => ({ path: h.path, grade: h.grade, lines: h.lines, chars: h.text.length, text: h.text })),
  });

  step("id", "run", "주민등록번호·전화번호·이름 규칙");
  const qg = gradeQuestion(question, rv);
  const idDetail = qg.grade === "O" ? "식별자 없음 → 공개 질문" : `${qg.hits.map((h) => h.ruleId).join(", ")} → 민감 질문`;
  steps.push({ name: "질문 식별자 검사", detail: idDetail });
  step("id", qg.grade === "O" ? "done" : "stop", qg.grade === "O" ? idDetail : `${idDetail} · 질문을 밖으로 보내지 않음`);
  if (qg.grade !== "O") {
    skip(["rewrite"], "안 함 · 질문을 보내지 않음");
    step("lite", "run", "원 질문만");
    const naive = await naiveP;
    step("lite", "done", `원 질문만 · 발췌 ${naive.length}건 (BM25)`);
    step("grade", "done", `발췌 ${naive.length}건 모두 PC 안에서만`);
    E("withheld", { items: naive, open: 0 });
    skip(["source", "rerank", "clause", "answer", "cite"], "안 함 · 외부 호출 없음");
    // 내부 경로는 사내 로컬 AI 자리로 (연결 전이면 즉시 unconfigured)
    const local = await answerLocally(question, naive, signal);
    return { route: "internal" as const, reason: "질문에 식별자가 있어 외부로 보내지 않습니다", rulesVersion: rv, questionGrade: qg.grade, steps, withheld: naive, candidates: [], dryRun: dryRunOf(naive), local };
  }

  // 검색어 바꾸기 (중계서버 → qwen3.8-flash). 실패하면 원 질문만
  let queries: string[] = [];
  step("rewrite", "run", "qwen3.8-flash · 질문을 지침 용어로");
  try {
    const t0 = performance.now();
    const r = await relay<{ queries: string[]; model: string }>("/rewrite", { question, rulesVersion: rv }, 30_000);
    queries = r.queries;
    const ms = Math.round(performance.now() - t0);
    steps.push({ name: "검색어 바꾸기", ms, detail: `${r.model}: ${queries.join(" / ")}` });
    step("rewrite", "done", `${r.model}: ${queries.join(" / ")}`, ms);
  } catch (e) {
    steps.push({ name: "검색어 바꾸기", detail: `실패, 원 질문만: ${String(e).slice(0, 80)}` });
    step("rewrite", "stop", "실패 → 원 질문만");
  }

  step("lite", "run", `검색어 ${1 + queries.length}개 · BM25`);
  const { hits, ms } = await searchAll([question, ...queries], 10);
  const graded = await withGrades(hits);
  steps.push({ name: "AutoRAG Lite 검색", ms, detail: `검색어 ${1 + queries.length}개, 발췌 ${graded.length}건 (BM25)` });
  step("lite", "done", `검색어 ${1 + queries.length}개 · 발췌 ${graded.length}건 (BM25)`, ms);

  // O가 아닌 발췌(S·C·unknown)는 전부 PC 패널로. 보낼 수 있는 건 O뿐이다
  step("grade", "run", "파일 등급표");
  const withheld = graded.filter((h) => h.grade !== "O");
  const candidates = graded.filter((h) => h.grade === "O");
  steps.push({ name: "등급 조회", detail: `공개 아닌 발췌(민감·기밀·확인 필요) ${withheld.length}건은 PC 패널로, 공개 ${candidates.length}건만 남김` });
  step("grade", "done", `공개 아닌 발췌 ${withheld.length}건 PC에 남김 · 공개 ${candidates.length}건만 넘김`);
  E("withheld", { items: withheld, open: candidates.length });
  const dryRun = dryRunOf(await naiveP);
  if (!candidates.length) {
    skip(["source", "rerank", "clause", "answer", "cite"], "안 함 · 보낼 공개 근거 없음");
    const local = await answerLocally(question, graded, signal);
    return { route: "internal" as const, reason: "외부로 보낼 공개 근거가 없습니다. 원문은 PC 패널에서 보세요", rulesVersion: rv, questionGrade: qg.grade, queries, steps, withheld, candidates, dryRun, local };
  }

  const t0 = performance.now();
  const payload = {
    question,
    rulesVersion: rv,
    candidates: candidates.slice(0, 10).map((h) => ({ id: h.id, source: h.source, file: h.file, text: h.text, lines: h.lines, section: h.section, score: h.score })),
  };
  let answer: Record<string, any>;
  if (emit) {
    // 중계서버 스트림을 받아 단계·근거·답 글자는 그대로 화면으로 넘기고, 마지막 result만 여기서 쓴다
    const res = await fetch(RELAY_URL + "/answer/stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000),
    });
    if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `relay /answer/stream ${res.status}`);
    let result: Record<string, any> | null = null;
    await readSse(res, (event, data) => {
      if (event === "result") result = data;
      else if (event === "error") throw new Error(data.message);
      else E(event, data);
    });
    if (!result) throw new Error("중계서버 답이 끊겼습니다");
    answer = result;
  } else {
    answer = await relay<Record<string, any>>("/answer", payload);
  }
  steps.push({ name: "중계서버", ms: Math.round(performance.now() - t0), detail: `출처 대조 → 리랭크 → 조항 따라가기 → ${answer.model ?? "답"}` });

  // 중계서버가 내부 경로로 돌려보냈으면 (출처 대조 0건, 리랭크 1위 < 0.6: 답이 S 파일에만) PC 검색 결과 전체로 로컬 AI에 묻는다
  const local = answer.route === "internal" ? await answerLocally(question, graded, signal) : undefined;
  return { route: answer.route ?? "external", rulesVersion: rv, questionGrade: qg.grade, queries, steps, withheld, candidates, answer, dryRun, local };
}

export async function librarian(question: string) {
  const grades = await loadGrades();
  return relay<Record<string, any>>("/librarian", { question, rulesVersion: grades?.rulesVersion ?? "v1" }, 150_000);
}

export async function refreshRelay() {
  return relay<Record<string, any>>("/refresh", {}, 60_000).catch((e) => ({ error: String(e) }));
}
