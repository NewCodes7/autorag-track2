// 지표 (합성 데이터 7건, 질문 6개). 두 서버가 떠 있어야 한다: PC 화면 API로 판정·질문을 돌린다.
// bun src/metrics.ts  →  .work/eval/metrics.json, docs/results.md
// S 발췌 송신 수는 골든셋 정답 등급(gold) 기준으로 센다. 그래야 규칙이 놓친 파일도 센다.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { evaluateGrades } from "./golden";
import { PC_MIRROR, PC_PORT, ROOT, WORK } from "./paths";

const PC = `http://127.0.0.1:${PC_PORT}`;
const golden = (await Bun.file(join(ROOT, "data", "golden.json")).json()) as any;
const goldOf = new Map<string, string>(golden.files.map((f: any) => [f.path, f.gold]));
const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const post = async (path: string, body: unknown) =>
  (await fetch(PC + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<any>;

// 명단 성명 열의 이름 (합성). 외부 요청에 하나라도 있으면 실패
const roster = await Bun.file(join(PC_MIRROR, "업무폴더/기초연금/지침/2026 신규 수급자 이자소득 확인 대장.xlsx.md")).text();
const NAMES = [...new Set([...roster.matchAll(/성명: ([가-힣]{2,4})/g)].map((m) => m[1]!))];

async function runVersion(rules: "v1" | "v2") {
  await post("/api/grades", { rules });
  const rows = [];
  for (const q of golden.questions) {
    const t0 = performance.now();
    const r = await post("/api/ask", { question: q.text });
    const ms = Math.round(performance.now() - t0);
    const a = r.answer;
    const external = r.route === "external" && !!a && a.route !== "internal";
    // 중계서버까지 간 질문은 후보 발췌가 리랭크로 나간다 (출처 대조 탈락분 제외). 답 모델까지 갔는지와 별개
    const rejectedIds = new Set((a?.rejected ?? []).map((x: any) => x.id));
    const sent: { path: string; text: string }[] = a ? r.candidates.slice(0, 10).filter((h: any) => !rejectedIds.has(h.id)).map((h: any) => ({ path: h.path, text: h.text })) : [];
    const offS = r.dryRun.excerpts.filter((e: any) => goldOf.get(e.path) !== "O").length;
    const onS = sent.filter((e) => goldOf.get(e.path) !== "O").length;
    const sentText = sent.map((e) => e.text).join("\n") + (a?.evidence ?? []).map((e: any) => e.text).join("\n");
    const namesSent = NAMES.filter((n) => sentText.includes(n));
    const evText = norm((a?.evidence ?? []).map((e: any) => e.text).join("\n"));
    const mustHits = (q.expected_evidence ?? []).map((e: any) => !e.must_contain || evText.includes(norm(e.must_contain)));
    rows.push({
      id: q.id,
      expectedRoute: q.expected_route,
      route: external ? "external" : "internal",
      routeOk: (external ? "external" : "internal") === q.expected_route,
      gateOffClosedExcerpts: offS,
      gateOffPayloadChars: r.dryRun.payloadChars,
      gateOnClosedExcerpts: onS,
      namesSent,
      citation: a?.citation ?? null,
      expectedEvidenceFound: mustHits.length ? `${mustHits.filter(Boolean).length}/${mustHits.length}` : "-",
      diffShown: external ? (a.diffs ?? []).filter((d: any) => d.changed).map((d: any) => d.label) : [],
      rerankTop1: a?.rerank?.scores?.[0] ?? null,
      model: a?.model ?? null,
      ms,
      conclusion: a?.conclusion ?? r.reason ?? a?.reason ?? "",
    });
  }
  const grades = await evaluateGrades(rules);
  return { rules, rows, grades: { correctVsGold: grades.correctVsGold, files: grades.files, matrix: grades.matrix, missedClosed: grades.missedClosed } };
}

const results = { t: new Date().toISOString(), names: NAMES.length, runs: [await runVersion("v1"), await runVersion("v2")] };
await mkdir(join(WORK, "eval"), { recursive: true });
await Bun.write(join(WORK, "eval", "metrics.json"), JSON.stringify(results, null, 2));

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
let md = `# 지표 결과 (합성 데이터로 평가)\n\n` +
  `생성: ${results.t} · \`bun src/metrics.ts\` · 합성 문서 7건, 질문 6개(data/golden.json). 실제 기관 자료 아님. 질문마다 한 번 실행한 값이다.\n\n` +
  `S 발췌는 골든셋 정답 등급 기준(규칙이 놓친 파일 포함). 게이트 끔은 원 질문 topK 10을 그대로 보냈다면(dry-run, 실제로 보내지 않음), 게이트 켬은 실제로 중계서버를 거쳐 나간 발췌(리랭크로 나간 후보 포함).\n\n리랭크 1위 점수가 0.6 미만이면 답 모델을 부르지 않고 내부 경로로 둔다. 0.6은 이 합성 질문들의 점수를 보고 정한 값이라 일반화된 기준값이 아니다.\n\n`;
for (const run of results.runs) {
  const ext = run.rows.filter((r) => r.citation);
  md += `## 규칙 ${run.rules}\n\n` +
    `- 라우팅 기대값 일치: ${run.rows.filter((r) => r.routeOk).length}/${run.rows.length}\n` +
    `- S 발췌 송신 수: 게이트 끔 ${sum(run.rows.map((r) => r.gateOffClosedExcerpts))} / 게이트 켬 ${sum(run.rows.map((r) => r.gateOnClosedExcerpts))}\n` +
    `- 외부 요청에 든 명단 성명(${results.names}개 중): ${[...new Set(run.rows.flatMap((r) => r.namesSent))].length}개\n` +
    `- 인용 검사 통과: ${sum(ext.map((r) => r.citation.passed))}/${sum(ext.map((r) => r.citation.total))} 문장 (외부로 간 질문 ${ext.length}개)\n` +
    `- 파일 등급 정답 일치: ${run.grades.correctVsGold}/${run.grades.files}${run.grades.missedClosed.length ? ` · 놓친 S 파일: ${run.grades.missedClosed.join(", ")}` : ""}\n\n` +
    `| 질문 | 기대 경로 | 실제 | 게이트 끔 S 발췌 | 게이트 켬 S 발췌 | 인용 검사 | 기대 근거 | 리랭크 1위 | 작년 대비 변경 | 시간 |\n|---|---|---|---|---|---|---|---|---|---|\n` +
    run.rows.map((r) => `| ${r.id} | ${r.expectedRoute} | ${r.route}${r.routeOk ? "" : " ✗"} | ${r.gateOffClosedExcerpts} | ${r.gateOnClosedExcerpts} | ${r.citation ? `${r.citation.passed}/${r.citation.total}` : "-"} | ${r.expectedEvidenceFound} | ${r.rerankTop1 ?? "-"} | ${r.diffShown.join(", ") || "-"} | ${(r.ms / 1000).toFixed(1)}초 |`).join("\n") +
    `\n\n파일 등급 혼동표 (행 = 정답, 열 = 판정)\n\n| | O | S | C | unknown |\n|---|---|---|---|---|\n` +
    (["O", "S", "C", "unknown"] as const).map((g) => `| ${g} | ${(["O", "S", "C", "unknown"] as const).map((h) => run.grades.matrix[g][h]).join(" | ")} |`).join("\n") + "\n\n";
}
await Bun.write(join(ROOT, "docs", "results.md"), md);
console.log(md);
