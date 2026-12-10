// 기관 중계서버 (DMZ 대역). 당일은 같은 노트북에서 127.0.0.1:18787.
// Qwen 키를 가진 유일한 프로세스. PC가 붙인 등급을 믿지 않고, 발췌가 공개 사본에 실제로 있는 문자열인지 다시 본다.
import { createAutoRAGLite } from "@autorag/librarian";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { type ClauseIndex, clauseRefs, diffClause, indexClauses, type ClauseDiff } from "./clauses";
import { readEgress } from "./egress";
import { type Reclassified, justify } from "./justify";
import { librarianSearch, librarianStream } from "./librarian";
import { RELAY_CONFIG, RELAY_MIRROR, RELAY_O_COPY, RELAY_PORT } from "./paths";
import { MODELS, assertKey, chatJson, passthrough, rerank } from "./qwen";
import { type RulesVersion, gradeQuestion, scanText } from "./rules";
import { type Emit, partialAnswer, sseResponse, stepper } from "./sse";

assertKey();

export interface Candidate {
  id: string;
  source: string;
  file: string;
  text: string;
  lines?: [number, number];
  section?: string;
  score: number;
}

interface Evidence {
  eid: string;
  kind: "발췌" | "조항" | "작년 판";
  file: string;
  lines?: [number, number];
  clause?: string;
  text: string;
}

const RERANK_MIN = 0.6;
const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const mirrorOf = (file: string) => join(RELAY_MIRROR, "o-copy", `${file}.md`);
const json = (data: unknown, status = 200) => Response.json(data, { status });

async function refreshOCopy() {
  const lite = createAutoRAGLite({ flags: { config: RELAY_CONFIG } });
  const r = await lite.refresh();
  return { scanned: r.scanned, written: r.written, deleted: r.deleted, files: await readdir(RELAY_O_COPY).catch(() => []) };
}

/** 공개 사본 중 "YYYY ... 업무 안내" 최신판과 그 전 판 */
async function guideEditions(): Promise<{ newFile: string; oldFile?: string; newIdx: ClauseIndex; oldIdx: ClauseIndex } | null> {
  const files = (await readdir(RELAY_O_COPY).catch(() => [] as string[])).filter((f) => /^\d{4}.*업무 안내/.test(f)).sort();
  const newFile = files.at(-1);
  if (!newFile) return null;
  const oldFile = files.at(-2);
  const newIdx = indexClauses(await Bun.file(mirrorOf(newFile)).text());
  const oldIdx = oldFile ? indexClauses(await Bun.file(mirrorOf(oldFile)).text()) : new Map();
  return { newFile, oldFile, newIdx, oldIdx };
}

async function checkSource(c: Candidate, rv: RulesVersion): Promise<string | null> {
  const ids = scanText(c.text, rv).filter((h) => h.ruleId.startsWith("R1") || h.ruleId.startsWith("R5"));
  if (ids.length) return `식별자 보조 검사: ${ids[0]!.ruleId}`;
  const f = Bun.file(mirrorOf(c.file));
  if (!(await f.exists())) return "공개 사본에 없는 파일";
  if (!norm(await f.text()).includes(norm(c.text))) return "공개 사본에 없는 문자열";
  return null;
}

const REWRITE_SCHEMA = {
  type: "object",
  properties: { queries: { type: "array", items: { type: "string" } } },
  required: ["queries"],
  additionalProperties: false,
};

const ANSWER_SCHEMA = {
  type: "object",
  properties: {
    conclusion: { type: "string" },
    points: {
      type: "array",
      items: {
        type: "object",
        properties: { text: { type: "string" }, cites: { type: "array", items: { type: "string" } } },
        required: ["text", "cites"],
        additionalProperties: false,
      },
    },
    changed_from_last_year: { type: "string" },
    needs_human_check: { type: "boolean" },
  },
  required: ["conclusion", "points", "changed_from_last_year", "needs_human_check"],
  additionalProperties: false,
};

interface AnswerJson {
  conclusion: string;
  points: { text: string; cites: string[] }[];
  changed_from_last_year: string;
  needs_human_check: boolean;
}

async function handleRewrite(body: { question: string; rulesVersion: RulesVersion }) {
  if (gradeQuestion(body.question, body.rulesVersion).grade !== "O") return json({ error: "식별자가 있는 질문은 받지 않습니다" }, 422);
  const r = await chatJson<{ queries: string[] }>({
    kind: "rewrite",
    model: MODELS.rewrite,
    rulesVersion: body.rulesVersion,
    schemaName: "rewrite",
    schema: REWRITE_SCHEMA,
    system:
      "너는 공무원 업무 지침 검색을 돕는다. 주무관이 입말로 쓴 질문을 기초연금 업무 안내·질의응답집에 실제로 쓰일 법한 행정 용어로 바꾼 검색어를 2~3개 만든다. " +
      "예: 신규 수급자→신규 신청자, 작년→전년도, 올해→신청일이 속한 해. 질문에 없는 사실이나 숫자를 더하지 않는다. JSON으로만 답한다.",
    user: `질문: ${body.question}`,
  });
  return json({ queries: r.data.queries.slice(0, 3), ms: r.ms, model: r.model, egressId: r.egressId });
}

type AnswerBody = { question: string; rulesVersion: RulesVersion; candidates: Candidate[] };

// emit을 주면 단계·근거·답 글자를 흘려보내고(스트리밍), 안 주면 한 번에 답한다. 돌려주는 객체는 같다
async function runAnswer(body: AnswerBody, emit?: Emit, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const rv = body.rulesVersion;
  const t: Record<string, number> = {};
  const { step, skip } = stepper(emit ?? (() => {}));

  // 1) 출처 대조
  step("source", "run", `공개 사본과 문자열 대조 · 후보 ${body.candidates.length}건`);
  let t0 = performance.now();
  const passed: Candidate[] = [];
  const rejected: { id: string; file: string; reason: string }[] = [];
  for (const c of body.candidates) {
    const reason = await checkSource(c, rv);
    if (reason) rejected.push({ id: c.id, file: c.file, reason });
    else passed.push(c);
  }
  t.sourceCheck = Math.round(performance.now() - t0);
  step("source", passed.length ? "done" : "stop", `통과 ${passed.length} · 탈락 ${rejected.length}`, t.sourceCheck);
  if (!passed.length) {
    skip(["rerank", "clause", "answer", "cite"], "안 함 · 외부 호출 없음");
    return { route: "internal", reason: "출처 대조를 통과한 공개 발췌가 없습니다", rejected, timings: t };
  }

  // 2) O 후보 재정렬 (qwen3-rerank). 실패하면 PC 검색 점수 순서
  t0 = performance.now();
  let top = passed.slice(0, 5);
  let rerankInfo: { ok: boolean; egressId?: string; scores?: number[]; error?: string } = { ok: false };
  if (passed.length > 1) {
    step("rerank", "run", `qwen3-rerank · 후보 ${passed.length}건`);
    try {
      const r = await rerank(body.question, passed.map((c) => ({ eid: c.id, text: c.text, file: c.file, lines: c.lines })), Math.min(5, passed.length), rv);
      top = r.order.map((o) => passed[o.index]!);
      rerankInfo = { ok: true, egressId: r.egressId, scores: r.order.map((o) => Number(o.score.toFixed(3))) };
    } catch (e) {
      rerankInfo = { ok: false, error: String(e) };
    }
  }
  t.rerank = Math.round(performance.now() - t0);
  // 공개 근거가 질문과 맞지 않으면 답 모델을 부르지 않는다 (답이 S 파일에만 있는 질문).
  // 기준값 0.6은 합성 질문 5개 점수를 보고 정했다 (답할 수 있는 질문 1위 0.857 이상, S에만 답이 있는 질문 0.475 이하)
  const top1 = rerankInfo.scores?.[0];
  const low = rerankInfo.ok && top1 !== undefined && top1 < RERANK_MIN;
  if (passed.length <= 1) step("rerank", "skip", "후보 1건 · 안 함");
  else if (rerankInfo.ok) step("rerank", low ? "stop" : "done", `qwen3-rerank · 1위 ${top1}${low ? ` < ${RERANK_MIN}` : ""}`, t.rerank);
  else step("rerank", "done", "실패 → BM25 순서", t.rerank);
  if (low) {
    skip(["clause", "answer", "cite"], "안 함 · 공개 근거가 질문과 맞지 않음");
    return { route: "internal", reason: `공개 근거가 질문과 맞지 않습니다 (리랭크 1위 ${top1} < ${RERANK_MIN}). 답이 있다면 PC 패널의 원문에 있습니다`, rejected, rerank: rerankInfo, timings: t };
  }

  // 3) 조항 번호 따라가기 + 작년 판 같은 조항 (공개 사본에서 코드로)
  step("clause", "run", "조항 번호 따라가기 · 작년 판 같은 조항");
  t0 = performance.now();
  const evidence: Evidence[] = top.map((c, i) => ({ eid: `E${i + 1}`, kind: "발췌", file: c.file, lines: c.lines, text: c.text }));
  const diffs: ClauseDiff[] = [];
  const ed = await guideEditions();
  if (ed) {
    const refs = [...new Set(top.flatMap((c) => clauseRefs(c.text)))].slice(0, 4);
    for (const key of refs) {
      const d = diffClause(key, ed.oldIdx, ed.newIdx);
      if (!d) continue;
      if (!evidence.some((e) => norm(e.text).includes(norm(d.newText))))
        evidence.push({ eid: `E${evidence.length + 1}`, kind: "조항", file: ed.newFile, lines: d.newLines, clause: d.label, text: d.newText });
      if (d.changed) {
        diffs.push(d);
        if (d.oldText && ed.oldFile)
          evidence.push({ eid: `E${evidence.length + 1}`, kind: "작년 판", file: ed.oldFile, lines: d.oldLines, clause: d.label, text: d.oldText });
      }
    }
  }

  t.clause = Math.round(performance.now() - t0);
  step("clause", "done", `코드 · 조항 ${evidence.filter((e) => e.kind === "조항").length} · 작년 판 ${evidence.filter((e) => e.kind === "작년 판").length} · 바뀐 조항 ${diffs.length}`, t.clause);
  emit?.("evidence", { evidence, diffs, rerank: rerankInfo });

  // 4) 답 생성 (qwen4-max, thinking 끔, JSON 스키마). Qwen은 발췌 ID로만 인용한다
  const tag = (e: Evidence) => (e.kind === "작년 판" ? "작년 업무 안내, 같은 조항" : e.file.replace(/\.(hwpx?|xlsx|pdf)$/, ""));
  const user =
    `질문: ${body.question}\n\n근거 발췌 (모두 공개 문서):\n` +
    evidence.map((e) => `[${e.eid}] (${tag(e)})\n${e.text}`).join("\n\n");
  const system =
    "너는 기초연금 담당 주무관이 지침을 해석하도록 돕는다. 아래 근거 발췌만 쓴다. 근거에 없는 내용은 쓰지 않는다. " +
    "points의 각 문장마다 근거 발췌 ID(E1 같은 형식)를 cites에 넣는다. 파일 이름·쪽수는 쓰지 않는다. " +
    "올해와 작년 판이 다르면 changed_from_last_year에 무엇이 어떻게 바뀌었는지 쓰고, 같거나 근거가 없으면 빈 문자열. " +
    "수급 자격 결정은 하지 않고 근거 조항까지 설명한다. 근거가 모자라면 needs_human_check를 true로. " +
    // 훑어 읽기용 강조: 화면이 **…**를 굵게 그린다 (복사할 때는 뺀다)
    "conclusion·points.text·changed_from_last_year에서 질문의 답과 직접 이어지는 핵심 어구를 **로 감싼다: 결론(반영한다·반영하지 않는다 같은 판단), 기준 기간·연도, 금액·비율 기준, 예외·단서 조건, 작년과 달라진 내용. " +
    "문장마다 1~3개, 한 덩어리는 짧은 어구로(문장 전체를 감싸지 않는다). 발췌 ID와 조항 번호는 감싸지 않는다. JSON으로만 답한다.";
  step("answer", "run", `${MODELS.answer} · 발췌 ${evidence.length}건만 보냄`);
  t0 = performance.now();
  let lastKey = "";
  const onDelta = emit
    ? (content: string) => {
        const p = partialAnswer(content);
        const key = `${p.conclusion.length}|${p.points.map((x) => x.length).join(",")}`;
        if (key !== lastKey) { lastKey = key; emit("delta", p); }
      }
    : undefined;
  const sent = evidence.map((e) => ({ eid: e.eid, file: e.file, lines: e.lines, clause: e.clause }));
  let ans: Awaited<ReturnType<typeof chatJson<AnswerJson>>>;
  try {
    ans = await chatJson<AnswerJson>({ kind: "answer", model: MODELS.answer, rulesVersion: rv, schemaName: "answer", schema: ANSWER_SCHEMA, system, user, excerpts: sent, onDelta, signal });
  } catch (e) {
    if (signal?.aborted) throw e;
    step("answer", "run", `${MODELS.answer} 실패 → ${MODELS.answerFallback}`);
    ans = await chatJson<AnswerJson>({ kind: "answer", model: MODELS.answerFallback, rulesVersion: rv, schemaName: "answer", schema: ANSWER_SCHEMA, system, user, excerpts: sent, onDelta, signal });
  }
  t.answer = Math.round(performance.now() - t0);
  if (ans.ttftMs != null) t.firstToken = ans.ttftMs;
  step("answer", "done", `${ans.model} · ${ans.chars.toLocaleString("ko-KR")}자 보냄${ans.ttftMs != null ? ` · 첫 글자 ${(ans.ttftMs / 1000).toFixed(1)}초` : ""}`, t.answer);

  // 5) 인용 검사: 모든 인용이 실제로 보낸 발췌 ID인가, 문장마다 인용이 있는가
  const ids = new Set(evidence.map((e) => e.eid));
  const points = ans.data.points.map((p) => {
    const inline = [...p.text.matchAll(/\bE\d+\b/g)].map((m) => m[0]);
    const cites = [...new Set([...p.cites, ...inline])];
    const ok = cites.length > 0 && cites.every((c) => ids.has(c));
    return { ...p, cites, citationOk: ok };
  });
  const citePassed = points.filter((p) => p.citationOk).length;
  step("cite", citePassed === points.length ? "done" : "stop", `코드 · 발췌 ID 대조 ${citePassed}/${points.length} 통과`);

  return {
    route: "external",
    question: body.question,
    model: ans.model,
    conclusion: ans.data.conclusion,
    points,
    changedFromLastYear: ans.data.changed_from_last_year,
    needsHumanCheck: ans.data.needs_human_check,
    citation: { passed: citePassed, total: points.length },
    evidence,
    diffs,
    rejected,
    rerank: rerankInfo,
    sentChars: ans.chars, // 반출 기록 egress.jsonl의 글자 수와 같은 값 (지시문 포함)
    egressId: ans.egressId,
    timings: t,
  };
}

const ID_REFUSED = "식별자가 있는 질문은 외부로 보내지 않습니다";

let librarianRv: string = "v1";
const startup = await refreshOCopy();
console.log(`중계서버 relay: http://127.0.0.1:${RELAY_PORT} · 공개 사본 ${startup.files.length}건`);

Bun.serve({
  hostname: "127.0.0.1",
  port: RELAY_PORT,
  idleTimeout: 120,
  routes: {
    "/health": () => json({ ok: true }),
    "/refresh": { POST: async () => json(await refreshOCopy()) },
    "/rewrite": { POST: async (req) => handleRewrite(await req.json()) },
    "/answer": {
      POST: async (req) => {
        const body = (await req.json()) as AnswerBody;
        if (gradeQuestion(body.question, body.rulesVersion).grade !== "O") return json({ error: ID_REFUSED }, 422);
        return json(await runAnswer(body));
      },
    },
    "/answer/stream": {
      POST: async (req) => {
        const body = (await req.json()) as AnswerBody;
        if (gradeQuestion(body.question, body.rulesVersion).grade !== "O") return json({ error: ID_REFUSED }, 422);
        return sseResponse(async (emit, signal) => emit("result", await runAnswer(body, emit, signal)), req.signal);
      },
    },
    "/librarian/stream": {
      POST: async (req) => {
        const { question, rulesVersion } = (await req.json()) as { question: string; rulesVersion: RulesVersion };
        if (gradeQuestion(question, rulesVersion).grade !== "O") return json({ error: "식별자가 있는 질문은 받지 않습니다" }, 422);
        librarianRv = rulesVersion;
        return sseResponse((emit, signal) => librarianStream(question, emit, signal), req.signal);
      },
    },
    "/librarian": {
      POST: async (req) => {
        const { question, rulesVersion } = (await req.json()) as { question: string; rulesVersion: RulesVersion };
        if (gradeQuestion(question, rulesVersion).grade !== "O") return json({ error: "식별자가 있는 질문은 받지 않습니다" }, 422);
        librarianRv = rulesVersion; // 통과 경로 반출 기록에 이 판본을 붙인다
        try {
          return json(await librarianSearch(question));
        } catch (e) {
          return json({ error: String(e) }, 500);
        }
      },
    },
    "/justify": {
      POST: async (req) => {
        const { toVersion, reclassified } = (await req.json()) as { toVersion: RulesVersion; reclassified: Reclassified[] };
        return json(await justify(toVersion, reclassified ?? []));
      },
    },
    "/egress": async () => json((await readEgress()).map(({ payload, ...r }) => ({ ...r, preview: payload.slice(0, 160) }))),
  },
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/qwen/")) return passthrough(req, url.pathname.slice("/qwen".length) + url.search, librarianRv);
    return new Response("not found", { status: 404 });
  },
});

