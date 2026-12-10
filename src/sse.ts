// Server-Sent Events 도우미. 화면은 POST 응답을 fetch 스트림으로 읽는다 (event: 이름 / data: JSON 한 줄).
export type Emit = (event: string, data: unknown) => void;
export const noop: Emit = () => {};

// 처리 단계 이름과 구역. 화면의 작업 표시와 처리 흐름이 같은 id를 쓴다
export const STEP = {
  id: { label: "질문 식별자 검사", lane: "pc" },
  rewrite: { label: "검색어 바꾸기", lane: "relay" },
  lite: { label: "AutoRAG Lite 검색", lane: "pc" },
  grade: { label: "등급 조회", lane: "pc" },
  source: { label: "출처 대조", lane: "relay" },
  rerank: { label: "리랭크", lane: "relay" },
  clause: { label: "조항 따라가기 · 작년 판", lane: "relay" },
  answer: { label: "답 생성", lane: "relay" },
  cite: { label: "인용 검사", lane: "relay" },
} as const;
export type StepId = keyof typeof STEP;
export type StepStatus = "run" | "done" | "skip" | "stop";

export function stepper(emit: Emit) {
  const step = (id: StepId, status: StepStatus, detail?: string, ms?: number) =>
    emit("step", { id, label: STEP[id].label, lane: STEP[id].lane, status, detail, ms });
  const skip = (ids: StepId[], detail: string) => ids.forEach((id) => step(id, "skip", detail));
  return { step, skip };
}

export function sseResponse(run: (emit: Emit, signal: AbortSignal) => Promise<void>, reqSignal?: AbortSignal): Response {
  const ac = new AbortController();
  reqSignal?.addEventListener("abort", () => ac.abort());
  const enc = new TextEncoder();
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (s: string) => {
        if (closed) return;
        try { controller.enqueue(enc.encode(s)); } catch { closed = true; }
      };
      const emit: Emit = (event, data) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const ping = setInterval(() => write(": ping\n\n"), 10_000); // 사서 루프처럼 조용한 구간에도 연결 유지
      try {
        await run(emit, ac.signal);
      } catch (e) {
        if (!ac.signal.aborted) emit("error", { message: e instanceof Error ? e.message : String(e) });
      } finally {
        clearInterval(ping);
        closed = true;
        try { controller.close(); } catch {}
      }
    },
    cancel() {
      closed = true;
      ac.abort();
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", "x-accel-buffering": "no" },
  });
}

export async function readSse(res: Response, on: (event: string, data: any) => void): Promise<void> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = "message", data = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (data) on(event, JSON.parse(data));
    }
  }
}

// 스트리밍 중인 답 JSON(아직 닫히지 않음)에서 conclusion과 points[].text를 읽는다
function readStr(s: string, from: number): string {
  let out = "";
  let i = from;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch === '"') return out;
    if (ch === "\\") {
      if (i + 1 >= s.length) break;
      const n = s[i + 1]!;
      if (n === "u") {
        if (i + 6 > s.length) break;
        out += String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16));
        i += 6;
        continue;
      }
      out += ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" } as Record<string, string>)[n] ?? n;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function partialAnswer(content: string): { conclusion: string; points: string[] } {
  const m = /"conclusion"\s*:\s*"/.exec(content);
  const conclusion = m ? readStr(content, m.index + m[0].length) : "";
  const points: string[] = [];
  const p = content.indexOf('"points"');
  if (p >= 0) {
    const re = /"text"\s*:\s*"/g;
    re.lastIndex = p;
    let mm: RegExpExecArray | null;
    while ((mm = re.exec(content))) points.push(readStr(content, mm.index + mm[0].length));
  }
  return { conclusion, points };
}
