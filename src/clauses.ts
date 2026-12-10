// 조항 따라가기와 두 판 비교. 공개 사본(Markdown)의 장·절·항 제목으로 블록을 만들고,
// 발췌에 적힌 조항 번호("제3장 2-다-2")로 올해 판과 작년 판의 같은 블록을 찾는다. LLM 없음.

export interface ClauseBlock {
  key: string; // "3-2-다-2"
  label: string; // "제3장 2-다-2)"
  text: string;
  lines: [number, number];
}

export type ClauseIndex = Map<string, ClauseBlock>;

function labelOf(key: string): string {
  const [ch, ...rest] = key.split("-");
  return rest.length ? `제${ch}장 ${rest.join("-")}${/^\d+$/.test(rest.at(-1)!) && rest.length > 1 ? ")" : ""}` : `제${ch}장`;
}

export function indexClauses(markdown: string): ClauseIndex {
  const idx: ClauseIndex = new Map();
  let ch: string | null = null, sec: string | null = null, sub: string | null = null, item: string | null = null;
  const add = (key: string, line: string, n: number) => {
    const b = idx.get(key);
    if (b) { b.text += "\n" + line; b.lines[1] = n; }
    else idx.set(key, { key, label: labelOf(key), text: line, lines: [n, n] });
  };
  markdown.split("\n").forEach((line, i) => {
    const n = i + 1;
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^##\s+제(\d+)장/))) { ch = m[1]!; sec = sub = item = null; return; }
    if ((m = line.match(/^###\s+(\d+)\./))) { sec = m[1]!; sub = item = null; return; }
    if ((m = line.match(/^####\s+([가-힣])\./))) { sub = m[1]!; item = null; return; }
    if (/^#/.test(line) || !line.trim() || !ch) return;
    if ((m = line.match(/^(\d+)\)\s/))) item = m[1]!;
    const levels = [ch, sec, sub, item].filter((x): x is string => x !== null);
    for (let k = 1; k <= levels.length; k++) add(levels.slice(0, k).join("-"), line, n);
  });
  return idx;
}

/** 본문 속 조항 번호 → 키. "제3장 2-다-2", "(제3장 3-나)", "제2장 1" */
export function clauseRefs(text: string): string[] {
  const keys = new Set<string>();
  for (const m of text.matchAll(/제(\d+)장\s*(\d+)(?:-([가-힣]))?(?:-(\d+))?/g)) {
    keys.add([m[1], m[2], m[3], m[4]].filter(Boolean).join("-"));
  }
  return [...keys];
}

export interface ClauseDiff {
  key: string;
  label: string;
  oldText: string | null; // 작년 판에 없으면 null
  newText: string;
  oldLines?: [number, number];
  newLines: [number, number];
  changed: boolean;
}

export function diffClause(key: string, oldIdx: ClauseIndex, newIdx: ClauseIndex): ClauseDiff | null {
  const nb = newIdx.get(key);
  if (!nb) return null;
  const ob = oldIdx.get(key);
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  return {
    key,
    label: nb.label,
    oldText: ob?.text ?? null,
    newText: nb.text,
    oldLines: ob?.lines,
    newLines: nb.lines,
    changed: !ob || norm(ob.text) !== norm(nb.text),
  };
}
