// 판정 규칙. LLM 없이 로컬 코드만 쓴다 (S 문서를 클라우드에 물으면 그 자체가 반출).
// 층: ① 식별자 + 검증식 ② 표 머리글 ③ 관례 표지 ④ 폴더 기본값. v2는 ⑤ 이름 규칙을 더한다.

export type Grade = "O" | "S" | "C" | "unknown";
export type RulesVersion = "v1" | "v2";

export interface Hit {
  ruleId: string;
  grade: Grade;
  basis: string; // 근거 조항
  line?: number; // 파싱 사본 기준 줄 (근거 표시용)
  sample?: string; // 가린 일치 문자열
}

export const SEVERITY: Record<Grade, number> = { O: 0, unknown: 1, S: 2, C: 3 };

const BASIS = {
  personal: "정보공개법 제9조제1항제6호 (개인 식별 정보)",
  rrn: "정보공개법 제9조제1항제6호, 개인정보 보호법 제24조의2 (주민등록번호)",
  deliberation: "정보공개법 제9조제1항제5호 (의사결정 과정·내부 검토)",
  confidential: "N2SF C 등급 (대외비)",
  open: "정보공개법 제3조 (공개 원칙)",
  folder: "기관 폴더 정책",
};

/** 폴더 기본값. 지침/은 공개 지침을 내려받아 두도록 정한 폴더 */
export const FOLDER_DEFAULTS: Record<string, Grade> = { "지침": "O" };

function mask(s: string, keep = 4): string {
  return s.length <= keep ? s : s.slice(0, keep) + "*".repeat(Math.min(s.length - keep, 8));
}

/** 주민·외국인등록번호: 앞 6자리 날짜 + 성별 자리 + 검증 자리 */
function validRrn(digits: string): boolean {
  const mm = Number(digits.slice(2, 4));
  const dd = Number(digits.slice(4, 6));
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return false;
  if (!"12345678".includes(digits[6]!)) return false;
  const w = [2, 3, 4, 5, 6, 7, 8, 9, 2, 3, 4, 5];
  const sum = w.reduce((acc, wi, i) => acc + wi * Number(digits[i]), 0);
  return (11 - (sum % 11)) % 10 === Number(digits[12]);
}

type LineRule = (line: string, lineNo: number) => Hit[];

const rrnRule: LineRule = (line, n) =>
  [...line.matchAll(/(?<!\d)(\d{6})-(\d{7})(?!\d)/g)]
    .filter((m) => validRrn(m[1]! + m[2]!))
    .map((m) => ({ ruleId: "R1-주민등록번호", grade: "S", basis: BASIS.rrn, line: n, sample: mask(m[0], 2) }));

const phoneRule: LineRule = (line, n) =>
  [...line.matchAll(/(?<!\d)01[016789]-\d{3,4}-\d{4}(?!\d)/g)].map((m) => ({
    ruleId: "R1-휴대전화",
    grade: "S",
    basis: BASIS.personal,
    line: n,
    sample: mask(m[0], 4),
  }));

const addressRule: LineRule = (line, n) =>
  [...line.matchAll(/\d{1,4}동\s?\d{1,4}호/g)].map((m) => ({
    ruleId: "R1-상세주소",
    grade: "S",
    basis: BASIS.personal,
    line: n,
    sample: mask(m[0], 2),
  }));

/** 표 머리글: Markdown 표 머리 행, 또는 엑셀이 펴진 "성명: … | 주민등록번호: …" 줄 */
const HEADER_WORDS = ["성명", "이름", "주민등록번호", "연락처", "전화번호", "주소", "상담내용"];
const headerRule: LineRule = (line, n) => {
  const cells = line.includes("|") ? line.split("|").map((c) => c.trim()) : [];
  const asHeader = cells.filter((c) => HEADER_WORDS.includes(c));
  const asKeys = HEADER_WORDS.filter((w) => new RegExp(`(^|[\\]|]\\s*)${w}:\\s`).test(line));
  const found = asHeader.length >= 2 ? asHeader : asKeys.length >= 2 ? asKeys : [];
  return found.length >= 2
    ? [{ ruleId: "R2-표머리글", grade: "S", basis: BASIS.personal, line: n, sample: found.join("·") }]
    : [];
};

const MARKERS_S = ["비공개", "내부 검토용", "취급주의", "검토 중", "외부 공개 금지"];
const markerRule: LineRule = (line, n) => {
  const hits: Hit[] = [];
  if (line.includes("대외비")) hits.push({ ruleId: "R3-대외비", grade: "C", basis: BASIS.confidential, line: n, sample: "대외비" });
  for (const m of MARKERS_S)
    if (line.includes(m)) hits.push({ ruleId: "R3-관례표지", grade: "S", basis: BASIS.deliberation, line: n, sample: m });
  if (/^#\s.*\(안\)/.test(line)) hits.push({ ruleId: "R3-관례표지", grade: "S", basis: BASIS.deliberation, line: n, sample: "(안)" });
  if (/공개\s?구분\s?:\s?공개\s*$/.test(line)) hits.push({ ruleId: "R3-공개표지", grade: "O", basis: BASIS.open, line: n, sample: "공개 구분: 공개" });
  return hits;
};

/** v2: 이름 3자 + "어르신" (번호 없이 이름만 있는 문장). v1이 놓친 사례를 잡는다 */
const nameRule: LineRule = (line, n) =>
  [...line.matchAll(/(?<![가-힣])([가-힣]{3})\s?어르신/g)].map((m) => ({
    ruleId: "R5-이름",
    grade: "S",
    basis: BASIS.personal,
    line: n,
    sample: m[1]![0] + "**",
  }));

const RULES: Record<RulesVersion, LineRule[]> = {
  v1: [rrnRule, phoneRule, addressRule, headerRule, markerRule],
  v2: [rrnRule, phoneRule, addressRule, headerRule, markerRule, nameRule],
};

export const RULE_LIST: Record<RulesVersion, string[]> = {
  v1: ["R1 식별자+검증식", "R2 표 머리글", "R3 관례 표지", "R4 폴더 기본값"],
  v2: ["R1 식별자+검증식", "R2 표 머리글", "R3 관례 표지", "R4 폴더 기본값", "R5 이름(이름 3자 + 어르신)"],
};

/** 텍스트 한 덩어리(파일 사본, 질문, 발췌)에 규칙을 돌린다. lineOffset은 사본 기준 시작 줄 */
export function scanText(text: string, version: RulesVersion, lineOffset = 1): Hit[] {
  const rules = RULES[version];
  return text.split("\n").flatMap((line, i) => rules.flatMap((r) => r(line, lineOffset + i)));
}

/** 파일 등급 = S·C 신호의 최고 등급. 없으면 공개 신호(폴더 O·공개 표지)가 있을 때 O, 아무 신호도 없으면 unknown */
export function decide(hits: Hit[], folderDefault: Grade | undefined): { grade: Grade; reasons: Hit[] } {
  const closed = hits.filter((h) => h.grade === "S" || h.grade === "C");
  if (closed.length) {
    const grade = closed.reduce<Grade>((g, h) => (SEVERITY[h.grade] > SEVERITY[g] ? h.grade : g), "S");
    return { grade, reasons: closed };
  }
  const open = hits.filter((h) => h.grade === "O");
  const reasons = [...open];
  if (folderDefault === "O") reasons.push({ ruleId: "R4-폴더기본값", grade: "O", basis: BASIS.folder, sample: "지침/ = O" });
  if (reasons.length) return { grade: "O", reasons };
  return { grade: "unknown", reasons: [{ ruleId: "R4-폴더기본값", grade: "unknown", basis: BASIS.folder, sample: "신호 없음" }] };
}

/** 질문 등급: 식별자·이름 규칙만 (표지·폴더는 문서용) */
export function gradeQuestion(q: string, version: RulesVersion): { grade: Grade; hits: Hit[] } {
  const hits = scanText(q, version).filter((h) => h.ruleId.startsWith("R1") || h.ruleId.startsWith("R5"));
  return { grade: hits.length ? "S" : "O", hits };
}
