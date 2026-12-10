// PC 안 검색: AutoRAG Lite (모델 없음, 이 노트북은 하드웨어 자동 등급 bm25-only).
// 원 질문과 바꾼 검색어로 각각 찾아 합친다. 결과는 원본 경로·사본 줄·절이 붙어 온다.
import { createAutoRAGLite } from "@autorag/librarian";
import { basename } from "node:path";
import { PC_LITE_CONFIG, relPath } from "./paths";

const lite = createAutoRAGLite({ flags: { config: PC_LITE_CONFIG } });

// Lite 인스턴스 하나를 같이 쓰므로 검색은 한 번에 하나씩 (게이트 끔 미리보기 검색이 검색어 바꾸기와 겹쳐 돌 때)
let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

export interface SearchHit {
  id: string;
  source: string; // 원본 절대 경로
  file: string; // 파일 이름
  path: string; // "지침/x.hwpx"
  text: string; // 사본 줄 범위 본문 (머리글 줄 뗌)
  lines?: [number, number];
  section?: string;
  score: number;
  via: number[]; // 어느 검색어로 찾았나 (0 = 원 질문)
}

function stripHeader(content: string): string {
  const [first, ...rest] = content.split("\n");
  return first?.startsWith("files/") ? rest.join("\n") : content;
}

export async function searchAll(queries: string[], topK = 10): Promise<{ hits: SearchHit[]; ms: number }> {
  let ms = 0;
  const merged = new Map<string, SearchHit>();
  for (const [qi, q] of queries.entries()) {
    const r = await serial(async () => {
      const t0 = performance.now();
      const out = await lite.retrieve(q, { topK });
      ms += performance.now() - t0;
      return out;
    });
    for (const x of r.results) {
      const m = x.metadata as Record<string, any>;
      const key = `${x.source}:${m.lineNumber}`;
      const prev = merged.get(key);
      if (prev) {
        prev.score = Math.max(prev.score, x.score);
        if (!prev.via.includes(qi)) prev.via.push(qi);
        continue;
      }
      merged.set(key, {
        id: `H${merged.size + 1}`,
        source: x.source,
        file: basename(x.source),
        path: relPath(x.source),
        text: stripHeader(x.content),
        lines: m.lineNumber ? [m.lineNumber, m.lineEnd ?? m.lineNumber] : undefined,
        section: m.section,
        score: x.score,
        via: [qi],
      });
    }
  }
  const hits = [...merged.values()].sort((a, b) => b.score - a.score);
  return { hits, ms: Math.round(ms) };
}
