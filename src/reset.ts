// 녹화 전 초기화: 반출 기록·소명 기록을 옆으로 옮기고 규칙 v1로 다시 판정한다 (지우지 않는다).
// bun src/reset.ts  →  그다음 중계서버 /refresh는 PC 화면의 판정 버튼이나 서버 재시작으로
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { runGrading } from "./grade";
import { EGRESS, WORK } from "./paths";

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
for (const f of [EGRESS, join(WORK, "relay", "justify.jsonl")]) {
  if (await Bun.file(f).exists()) {
    const to = f.replace(/\.jsonl$/, `.${stamp}.jsonl`);
    await rename(f, to);
    console.log(`보관: ${to}`);
  }
}
const r = await runGrading("v1");
console.log(`규칙 v1 판정 완료, 공개 사본 ${r.oCopy.length}건`);
