// 반출 기록: 중계서버를 지나 Qwen으로 나간 것 전부. 본문·sha·규칙 판본을 남겨 규칙이 바뀌면 소급 소명한다(M3).
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { EGRESS } from "./paths";

export interface EgressExcerpt {
  eid: string;
  file: string; // 공개 사본 파일 이름
  lines?: [number, number];
  clause?: string;
}

export interface EgressRecord {
  id: string;
  t: string;
  kind: "rewrite" | "rerank" | "answer" | "librarian";
  model: string;
  endpoint: string;
  rulesVersion: string;
  chars: number;
  sha256: string;
  payload: string; // 실제로 나간 본문 (질문·발췌·지시문)
  excerpts: EgressExcerpt[];
  status?: number;
}

let seq = 0;

export async function logEgress(r: Omit<EgressRecord, "id" | "t" | "chars" | "sha256">): Promise<EgressRecord> {
  const h = new Bun.CryptoHasher("sha256");
  h.update(r.payload);
  const rec: EgressRecord = {
    id: `eg-${Date.now().toString(36)}-${(seq++).toString(36)}`,
    t: new Date().toISOString(),
    chars: r.payload.length,
    sha256: h.digest("hex"),
    ...r,
  };
  await mkdir(dirname(EGRESS), { recursive: true });
  await appendFile(EGRESS, JSON.stringify(rec) + "\n");
  return rec;
}

export async function readEgress(): Promise<EgressRecord[]> {
  const f = Bun.file(EGRESS);
  if (!(await f.exists())) return [];
  return (await f.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l) as EgressRecord);
}
