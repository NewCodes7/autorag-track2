// M3 소급 소명 (중계서버, 사는 사람 = 정보화·보안 담당관용).
// 규칙이 바뀌면 지난 반출 기록의 본문을 새 규칙으로 다시 훑어, 새로 민감으로 보게 된 문자열을 실제로 담고 나간 건만 고른다.
// 소명 문장은 코드가 만든다 (Qwen 금지).
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { type EgressRecord, readEgress } from "./egress";
import { WORK } from "./paths";
import { type Grade, type Hit, type RulesVersion, scanText } from "./rules";

export interface Reclassified {
  path: string;
  file: string;
  from: Grade;
  to: Grade;
}

const STRING_RULES = /^R1|^R5/; // 문자열 단위로 "담고 나갔다"를 말할 수 있는 규칙 (식별자·이름)
const OLDER: Record<RulesVersion, RulesVersion[]> = { v1: [], v2: ["v1"] };

function newlyFlagged(payload: string, from: RulesVersion, to: RulesVersion): Hit[] {
  const key = (h: Hit) => `${h.ruleId}|${h.sample}`;
  const before = new Set(scanText(payload, from).filter((h) => STRING_RULES.test(h.ruleId)).map(key));
  const seen = new Set<string>();
  return scanText(payload, to)
    .filter((h) => STRING_RULES.test(h.ruleId) && !before.has(key(h)))
    .filter((h) => (seen.has(key(h)) ? false : (seen.add(key(h)), true)));
}

export async function justify(toVersion: RulesVersion, reclassified: Reclassified[]) {
  const records = (await readEgress()).filter((r) => r.rulesVersion !== toVersion);
  const tightened = reclassified.filter((c) => c.to !== "O" && c.from === "O");
  const carriedFile = (r: EgressRecord) =>
    tightened.filter((c) => r.excerpts.some((e) => e.file === c.file) || r.payload.includes(c.file.replace(/\.[a-z]+$/, "")));

  const affected = [];
  let fileOnly = 0;
  for (const r of records) {
    const from: RulesVersion = OLDER[toVersion].includes(r.rulesVersion as RulesVersion) ? (r.rulesVersion as RulesVersion) : OLDER[toVersion][0] ?? toVersion;
    const hits = newlyFlagged(r.payload, from, toVersion);
    const files = carriedFile(r).map((c) => c.path);
    if (hits.length) affected.push({ egressId: r.id, t: r.t, kind: r.kind, model: r.model, rulesVersion: r.rulesVersion, chars: r.chars, hits: hits.map((h) => ({ ruleId: h.ruleId, sample: h.sample, basis: h.basis })), files });
    else if (files.length) fileOnly++;
  }

  const samples = [...new Set(affected.flatMap((a) => a.hits.map((h) => `${h.sample} (${h.ruleId})`)))];
  const kinds = Object.entries(affected.reduce<Record<string, number>>((m, a) => ((m[a.kind] = (m[a.kind] ?? 0) + 1), m), {}))
    .map(([k, n]) => `${k} ${n}`).join(", ");
  const fileNames = tightened.map((c) => `「${c.file.replace(/\.[a-z]+$/, "")}」 ${c.from}→${c.to}`).join(", ");
  const line = affected.length
    ? `규칙 ${toVersion} 적용: 이전 규칙으로 나간 기록 ${records.length}건 중 새로 민감으로 본 문자열 ${samples.join(", ")}을 실제로 담고 나간 건 ${affected.length}건(${kinds}). ` +
      (tightened.length && fileOnly ? `재지정 파일 ${fileNames}의 발췌가 나갔지만 해당 문자열이 없던 ${fileOnly}건은 소명 대상에서 뺌.` : "")
    : `규칙 ${toVersion} 적용: 이전 규칙으로 나간 기록 ${records.length}건에서 새로 민감으로 본 문자열을 담고 나간 건 0건.`;

  const report = { t: new Date().toISOString(), toVersion, scanned: records.length, reclassified, affected, fileOnly, line };
  await appendFile(join(WORK, "relay", "justify.jsonl"), JSON.stringify(report) + "\n");
  return report;
}
