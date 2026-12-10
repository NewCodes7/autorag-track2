// M1 파일 등급 판정: 색인 때 한 번, 파일 단위. 키는 원본 경로 + sha256.
// AutoRAG Lite가 만든 파싱 사본(Markdown) 위에서 규칙을 돌리고, 공개(O) 파일만 중계서버 사본으로 내보낸다.
import { createAutoRAGLite } from "@autorag/librarian";
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { DATA_ROOT, GRADES, PC_LITE_CONFIG, RELAY_O_COPY, gradesArchive, pcMirrorPath, relPath } from "./paths";
import { FOLDER_DEFAULTS, type Grade, type Hit, type RulesVersion, decide, scanText } from "./rules";

export interface Reason {
  ruleId: string;
  grade: Grade;
  basis: string;
  count: number;
  lines: number[];
  sample?: string;
}

export interface FileGrade {
  path: string; // "지침/x.hwpx"
  source: string; // 원본 절대 경로 (Lite 결과의 source와 같다)
  sha256: string;
  grade: Grade;
  reasons: Reason[];
}

export interface GradesFile {
  rulesVersion: RulesVersion;
  generatedAt: string;
  files: FileGrade[];
}

export async function sha256(path: string): Promise<string> {
  const h = new Bun.CryptoHasher("sha256");
  h.update(await Bun.file(path).arrayBuffer());
  return h.digest("hex");
}

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listFiles(p)));
    else out.push(p);
  }
  return out.sort();
}

function summarize(hits: Hit[]): Reason[] {
  const by = new Map<string, Reason>();
  for (const h of hits) {
    const r = by.get(h.ruleId) ?? { ruleId: h.ruleId, grade: h.grade, basis: h.basis, count: 0, lines: [], sample: h.sample };
    r.count++;
    if (h.line && r.lines.length < 5 && !r.lines.includes(h.line)) r.lines.push(h.line);
    by.set(h.ruleId, r);
  }
  return [...by.values()];
}

/** PC 쪽 AutoRAG Lite 색인 갱신 (kordoc 파싱 → Markdown 사본 → BM25). LLM 없음 */
export async function refreshPcIndex() {
  const lite = createAutoRAGLite({ flags: { config: PC_LITE_CONFIG } });
  return lite.refresh();
}

export async function gradeAll(version: RulesVersion): Promise<GradesFile> {
  const files: FileGrade[] = [];
  for (const source of await listFiles(DATA_ROOT)) {
    const path = relPath(source);
    const folder = path.split("/")[0]!;
    const mirror = Bun.file(pcMirrorPath(source));
    const text = (await mirror.exists()) ? await mirror.text() : null;
    const { grade, reasons } = text === null
      ? { grade: "unknown" as Grade, reasons: [{ ruleId: "사본없음", grade: "unknown" as Grade, basis: "파싱 사본이 없어 판정 못 함" }] }
      : decide(scanText(text, version), FOLDER_DEFAULTS[folder]);
    files.push({ path, source, sha256: await sha256(source), grade, reasons: summarize(reasons) });
  }
  return { rulesVersion: version, generatedAt: new Date().toISOString(), files };
}

/** 공개(O) 파일만 중계서버 쪽 사본 폴더로. 등급이 바뀐 파일은 사라진다 */
export async function syncOCopy(g: GradesFile): Promise<string[]> {
  await rm(RELAY_O_COPY, { recursive: true, force: true });
  await mkdir(RELAY_O_COPY, { recursive: true });
  const copied: string[] = [];
  for (const f of g.files.filter((f) => f.grade === "O")) {
    await copyFile(f.source, join(RELAY_O_COPY, basename(f.source)));
    copied.push(f.path);
  }
  return copied;
}

export async function loadGrades(path = GRADES): Promise<GradesFile | null> {
  const f = Bun.file(path);
  return (await f.exists()) ? ((await f.json()) as GradesFile) : null;
}

/** 검색 결과의 원본 경로로 등급 조회. 파일이 판정 뒤 바뀌었으면(sha 불일치) unknown */
export async function lookupGrade(g: GradesFile, source: string): Promise<{ grade: Grade; entry?: FileGrade; stale?: boolean }> {
  const entry = g.files.find((f) => f.source === source);
  if (!entry) return { grade: "unknown" };
  if ((await sha256(source)) !== entry.sha256) return { grade: "unknown", entry, stale: true };
  return { grade: entry.grade, entry };
}

export async function runGrading(version: RulesVersion) {
  const refresh = await refreshPcIndex();
  const g = await gradeAll(version);
  await Bun.write(GRADES, JSON.stringify(g, null, 2));
  await Bun.write(gradesArchive(version), JSON.stringify(g, null, 2));
  const oCopy = await syncOCopy(g);
  return { grades: g, oCopy, indexed: refresh.scanned };
}

if (import.meta.main) {
  const version = (Bun.argv.includes("--rules") ? Bun.argv[Bun.argv.indexOf("--rules") + 1] : "v1") as RulesVersion;
  const t0 = performance.now();
  const { grades, oCopy, indexed } = await runGrading(version);
  console.log(`규칙 ${version} · 색인 ${indexed}건 · ${Math.round(performance.now() - t0)}ms`);
  for (const f of grades.files) {
    const why = f.reasons.map((r) => `${r.ruleId}${r.count > 1 ? `×${r.count}` : ""}`).join(", ");
    console.log(`${f.grade.padEnd(7)} ${f.path}  ← ${why}`);
  }
  console.log(`중계서버 공개 사본: ${oCopy.length}건`);
}
