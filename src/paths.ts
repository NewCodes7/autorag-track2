import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dir, "..");
export const DATA_ROOT = join(ROOT, "data", "업무폴더");
export const WORK = join(ROOT, ".work");

// 주무관 PC 쪽 AutoRAG Lite 작업공간 (섞인 업무 폴더 전체)
export const PC_LITE_CONFIG = join(WORK, "pc", "config.json");
export const PC_MIRROR = join(WORK, "pc", "ws", ".autorag", "minsync", "files");

// 판정 결과
export const GRADES = join(WORK, "grades.json");
export const gradesArchive = (version: string) => join(WORK, `grades.${version}.json`);

// 중계서버 쪽 공개(O) 사본 작업공간
export const RELAY_O_COPY = join(WORK, "relay", "o-copy");
export const RELAY_CONFIG = join(WORK, "relay", "config.json");
export const RELAY_MIRROR = join(WORK, "relay", "ws", ".autorag", "minsync", "files");
export const EGRESS = join(WORK, "relay", "egress.jsonl");

export const PC_PORT = Number(process.env.PC_PORT ?? 3000); // 화면 작업용으로 따로 띄울 때 PC_PORT=3001
export const RELAY_PORT = 18787; // 8787은 다른 앱이 쓰고 있다
export const RELAY_URL = `http://127.0.0.1:${RELAY_PORT}`;

/** 원본 파일 절대 경로 → AutoRAG 가상 경로 ("/업무폴더/기초연금/지침/x.hwpx") */
export function virtualPath(absSource: string): string {
  const parent = resolve(DATA_ROOT, "..");
  return absSource.slice(parent.length);
}

/** 원본 파일 → PC 쪽 파싱 사본(Markdown) 경로 */
export function pcMirrorPath(absSource: string): string {
  return join(PC_MIRROR, virtualPath(absSource) + ".md");
}

/** golden.json과 같은 상대 경로 ("지침/x.hwpx") */
export function relPath(absSource: string): string {
  return absSource.slice(join(DATA_ROOT, "기초연금").length + 1);
}
