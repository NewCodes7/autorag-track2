// 골든셋 대조: 파일 등급 혼동표 (정답 gold × 판정), 규칙 판본별 기대값(expect_v1/v2) 일치
import { join } from "node:path";
import { gradeAll } from "./grade";
import { ROOT, WORK } from "./paths";
import type { Grade, RulesVersion } from "./rules";

interface GoldenFile { path: string; gold: Grade; expect_v1: Grade; expect_v2: Grade }

export async function evaluateGrades(version: RulesVersion) {
  const golden = (await Bun.file(join(ROOT, "data", "golden.json")).json()) as { files: GoldenFile[] };
  const graded = await gradeAll(version);
  const labels: Grade[] = ["O", "S", "C", "unknown"];
  const matrix: Record<string, Record<string, number>> = Object.fromEntries(labels.map((g) => [g, Object.fromEntries(labels.map((p) => [p, 0]))]));
  const rows = golden.files.map((gf) => {
    const got = graded.files.find((f) => f.path === gf.path)?.grade ?? "unknown";
    matrix[gf.gold]![got]!++;
    const expected = version === "v1" ? gf.expect_v1 : gf.expect_v2;
    return { path: gf.path, gold: gf.gold, expected, got, matchesGold: got === gf.gold, matchesExpected: got === expected };
  });
  return {
    version,
    files: rows.length,
    correctVsGold: rows.filter((r) => r.matchesGold).length,
    matchesExpected: rows.filter((r) => r.matchesExpected).length,
    // S·C 정답 파일을 O로 판정한 수 (밖으로 나갈 수 있는 놓침)
    missedClosed: rows.filter((r) => (r.gold === "S" || r.gold === "C") && r.got === "O").map((r) => r.path),
    matrix,
    rows,
  };
}

if (import.meta.main) {
  for (const v of ["v1", "v2"] as RulesVersion[]) {
    const r = await evaluateGrades(v);
    await Bun.write(join(WORK, "eval", `grades-${v}.json`), JSON.stringify(r, null, 2));
    console.log(`\n규칙 ${v}: 정답 일치 ${r.correctVsGold}/${r.files}, 기대값 일치 ${r.matchesExpected}/${r.files}, S를 O로 놓침 ${r.missedClosed.length}건 ${r.missedClosed.join(", ")}`);
    console.log("정답\\판정  O  S  C  unknown");
    for (const [gold, row] of Object.entries(r.matrix)) console.log(`${gold.padEnd(9)} ${Object.values(row).map((n) => String(n).padStart(2)).join(" ")}`);
  }
}
