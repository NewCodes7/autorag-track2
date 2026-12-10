// 주무관 PC 쪽 서버. Qwen 키가 없다 (.env.relay는 중계서버만 읽는다).
import ui from "./ui.html";
import { loadGrades, runGrading } from "./grade";
import { PC_PORT } from "./paths";
import type { RulesVersion } from "./rules";

if (process.env.DASHSCOPE_API_KEY) {
  console.error("PC 프로세스에 Qwen 키가 보입니다. .env가 아니라 .env.relay에 두세요.");
  process.exit(1);
}

const json = (data: unknown, status = 200) => Response.json(data, { status });

Bun.serve({
  hostname: "127.0.0.1",
  port: PC_PORT,
  development: false,
  routes: {
    "/": ui,
    "/api/grades": {
      GET: async () => json(await loadGrades()),
      POST: async (req) => {
        const { rules } = (await req.json().catch(() => ({}))) as { rules?: RulesVersion };
        const t0 = performance.now();
        const r = await runGrading(rules === "v2" ? "v2" : "v1");
        return json({ ...r.grades, oCopy: r.oCopy, ms: Math.round(performance.now() - t0) });
      },
    },
  },
});

console.log(`주무관 PC 화면: http://127.0.0.1:${PC_PORT}`);
