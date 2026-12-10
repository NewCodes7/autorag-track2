// 중계서버 쪽 AutoRAG Agent 사서 루프. 공개(O) 사본만 든 작업공간에서만 돈다
// (사서 루프는 검색 중 발췌를 모델·Jev로 보내므로). 모델·Jev = 제공 Qwen, 호출은 중계서버 통과 경로를 거쳐 반출 기록에 남는다.
import { AutoRAGAgent } from "@autorag/librarian";
import { buildAgentOptions, resolveConfig, resolveModel } from "@autorag/librarian/core";
import { join } from "node:path";
import { RELAY_CONFIG, RELAY_URL, WORK } from "./paths";

const LIBRARIAN_CONFIG = join(WORK, "relay", "librarian.json");
let agent: AutoRAGAgent | null = null;

async function writeLibrarianConfig() {
  const cfg = (await Bun.file(RELAY_CONFIG).json()) as Record<string, any>;
  const via = `${RELAY_URL}/qwen/compatible-mode/v1`;
  cfg.model = { ...cfg.model, baseUrl: via };
  cfg.jev = { backend: "sllm", sllm: { model: { ...cfg.jev.sllm.model, baseUrl: via } } };
  cfg.queryDecomposition = false;
  cfg.webSearch = { enabled: false };
  cfg.rerank = false;
  await Bun.write(LIBRARIAN_CONFIG, JSON.stringify(cfg, null, 2));
}

async function getAgent(): Promise<AutoRAGAgent> {
  if (agent) return agent;
  await writeLibrarianConfig();
  const cfg = resolveConfig({ flags: { config: LIBRARIAN_CONFIG }, env: process.env });
  const model = await resolveModel(cfg);
  const apiKey = process.env.DASHSCOPE_API_KEY;
  const opts = buildAgentOptions(cfg);
  // 판단 모델(sLLM)은 CLI가 따로 풀어서 넘긴다 (resolveSllmDecisionModel은 SDK에 없음). 같은 방식으로 직접 넘긴다
  const sllmModel = await resolveModel({ ...cfg, model: cfg.jev!.sllm!.model! });
  agent = new AutoRAGAgent({
    ...opts,
    jev: { ...opts.jev, sllm: { model: sllmModel, apiKey } },
    model,
    apiKey,
    thinking: { fast: "off", final: "off" },
  });
  return agent;
}

export async function librarianSearch(question: string) {
  const t0 = performance.now();
  const a = await getAgent();
  const res = await a.searchDocuments(question, { routeOverride: "local", topK: 3 });
  return {
    ms: Math.round(performance.now() - t0),
    answer: res.answer,
    results: res.results.map((r) => ({
      title: r.title,
      evidence: r.evidence.map((e) => ({ excerpt: e.excerpt, lineNumber: e.lineNumber, lineEnd: e.lineEnd, section: e.section })),
    })),
  };
}
