// 주무관 PC 쪽 서버. Qwen 키가 없다 (.env.relay는 중계서버만 읽는다).
import { basename } from "node:path";
import ui from "./ui.html";
import { loadGrades, runGrading } from "./grade";
import { PC_PORT, RELAY_URL, pcMirrorPath } from "./paths";
import { ask, librarian, refreshRelay } from "./route";
import { readSse, sseResponse } from "./sse";
import type { RulesVersion } from "./rules";

if (process.env.DASHSCOPE_API_KEY) {
  console.error("PC 프로세스에 Qwen 키가 보입니다. .env가 아니라 .env.relay에 두세요.");
  process.exit(1);
}

const json = (data: unknown, status = 200) => Response.json(data, { status });
const fail = (e: unknown) => json({ error: String(e) }, 500);

Bun.serve({
  hostname: "127.0.0.1",
  port: PC_PORT,
  development: false,
  idleTimeout: 180,
  routes: {
    "/": ui,
    // 작업 표시의 달리는 리트리버 (JS 문자열 안이라 HTML 번들러가 못 잡는다)
    "/brand/running.png": () => new Response(Bun.file(`${import.meta.dir}/assets/retriever-running.png`)),
    "/brand/qwen.svg": () => new Response(Bun.file(`${import.meta.dir}/assets/qwen.svg`), { headers: { "content-type": "image/svg+xml" } }),
    "/api/grades": {
      GET: async () => json(await loadGrades()),
      POST: async (req) => {
        const { rules } = (await req.json().catch(() => ({}))) as { rules?: RulesVersion };
        const t0 = performance.now();
        const before = await loadGrades();
        const r = await runGrading(rules === "v2" ? "v2" : "v1");
        const relay = await refreshRelay(); // 공개 사본이 바뀌었으니 중계서버 색인도 갱신
        const ms = Math.round(performance.now() - t0);
        // 등급이 바뀐 파일 (원본 경로 기준). 규칙 판본이 바뀌었으면 중계서버에 소급 소명을 맡긴다
        const reclassified = r.grades.files.flatMap((f) => {
          const prev = before?.files.find((p) => p.path === f.path);
          return prev && prev.grade !== f.grade ? [{ path: f.path, file: basename(f.path), from: prev.grade, to: f.grade }] : [];
        });
        let justification = null;
        if (before && before.rulesVersion !== r.grades.rulesVersion) {
          justification = await fetch(`${RELAY_URL}/justify`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ toVersion: r.grades.rulesVersion, reclassified }),
          }).then((x) => x.json()).catch((e) => ({ error: String(e) }));
        }
        return json({ ...r.grades, oCopy: r.oCopy, relay, ms, reclassified, justification });
      },
    },
    "/api/ask": {
      POST: async (req) => {
        const { question } = (await req.json()) as { question: string };
        try { return json(await ask(question)); } catch (e) { return fail(e); }
      },
    },
    // 스트리밍 판: 처리 단계·근거·답 글자를 SSE로 흘려보낸다 (화면의 작업 표시)
    "/api/ask/stream": {
      POST: async (req) => {
        const { question } = (await req.json()) as { question: string };
        return sseResponse(async (emit, signal) => emit("final", await ask(question, emit, signal)), req.signal);
      },
    },
    "/api/librarian/stream": {
      POST: async (req) => {
        const { question } = (await req.json()) as { question: string };
        return sseResponse(async (emit, signal) => {
          const rulesVersion = (await loadGrades())?.rulesVersion ?? "v1";
          const res = await fetch(`${RELAY_URL}/librarian/stream`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ question, rulesVersion }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
          });
          if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `relay ${res.status}`);
          await readSse(res, (event, data) => emit(event, data));
        }, req.signal);
      },
    },
    "/api/librarian": {
      POST: async (req) => {
        const { question } = (await req.json()) as { question: string };
        try { return json(await librarian(question)); } catch (e) { return fail(e); }
      },
    },
    // 반출 기록은 중계서버에 있다 (보안 담당관 화면 자리). 당일은 같은 화면 아래에 띄운다
    // 근거 확인: 업무 폴더 파일의 파싱 사본(Markdown)을 줄 단위로. 등급표에 있는 파일만 (그 밖의 경로는 거절).
    // PC 안에서만 읽는다 (중계서버를 거치지 않음). 줄 번호는 검색 결과·인용의 줄 번호와 같다
    "/api/source": async (req) => {
      const want = new URL(req.url).searchParams.get("file") ?? "";
      const g = await loadGrades();
      const f = g?.files.find((x) => x.path === want) ?? g?.files.find((x) => basename(x.path) === basename(want));
      if (!f) return json({ error: "업무 폴더 등급표에 없는 파일입니다" }, 404);
      const mirror = Bun.file(pcMirrorPath(f.source));
      if (!(await mirror.exists())) return json({ error: "파싱 사본이 아직 없습니다" }, 404);
      return json({ path: f.path, grade: f.grade, reasons: f.reasons, lines: (await mirror.text()).split("\n") });
    },
    "/api/egress": async () => {
      try { return json(await (await fetch(`${RELAY_URL}/egress`)).json()); } catch (e) { return fail(e); }
    },
  },
});

console.log(`주무관 PC 화면: http://127.0.0.1:${PC_PORT}`);
