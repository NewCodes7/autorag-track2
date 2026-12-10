// AutoRAG 설정 두 벌을 만든다. 키·주소는 넣지 않는다.
// - PC: 섞인 업무 폴더(data/업무폴더)를 Lite로 검색. 모델·Jev 없음 (주무관 PC에는 키가 없다)
// - 중계서버: 공개 사본(o-copy)만 든 작업공간. 사서 루프의 모델·Jev = 제공 Qwen, 주소는 실행 때 중계서버 통과 경로로 덮어쓴다
// bun src/setup.ts
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DATA_ROOT, PC_LITE_CONFIG, RELAY_CONFIG, RELAY_O_COPY, RELAY_URL, WORK } from "./paths";

const qwen = { provider: "qwen-token-plan", id: "qwen3.8-flash", baseUrl: `${RELAY_URL}/qwen/compatible-mode/v1`, apiKeyEnv: "DASHSCOPE_API_KEY" };
const common = { languages: ["ko", "en"], minSync: { enabled: true, autoInstall: true }, queryDecomposition: false, webSearch: { enabled: false } };

await mkdir(join(WORK, "pc"), { recursive: true });
await mkdir(RELAY_O_COPY, { recursive: true });

await Bun.write(PC_LITE_CONFIG, JSON.stringify({
  searchPaths: [DATA_ROOT],
  workspacePath: join(WORK, "pc", "ws"),
  memoryPath: join(WORK, "pc", "memory.json"),
  ...common,
  dupey: { enabled: true },
  excludeExactDuplicates: true,
}, null, 2));

await Bun.write(RELAY_CONFIG, JSON.stringify({
  searchPaths: [RELAY_O_COPY],
  workspacePath: join(WORK, "relay", "ws"),
  memoryPath: join(WORK, "relay", "memory.json"),
  ...common,
  model: qwen,
  jev: { backend: "sllm", sllm: { model: qwen } },
  rerank: false,
}, null, 2));

console.log(`설정 생성: ${PC_LITE_CONFIG}\n          ${RELAY_CONFIG}\n다음: bun run grade -- --rules v1`);
