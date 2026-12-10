# 섞인 업무 폴더로 지침 묻기: 공개분만 AI로 (가칭)

공무원용 RAG 반출 판정 게이트. Build with Qwen: AutoRAG Hackathon 2026 자유 아이디어 트랙.

<!-- 이 README의 문장은 초안이다. 제출 전에 본인 말투로 고칠 것 -->

## 해결할 문제

동 주민센터의 신규 주무관은 물어볼 사람 없이 해마다 바뀌는 지침과 질의응답집을 뒤져 해석하고, 조항을 근거로 민원인에게 답해야 한다. 그런데 그 지침이 든 업무 폴더에는 대상자 명단, 전임자 메모, 검토 중인 공문이 섞여 있어서 폴더째 AI에 맡길 수 없다.

이 도구는 섞인 폴더를 주무관 PC 안에서 AutoRAG로 검색한다. 검색된 발췌는 출처 파일의 등급(O 공개 / S 민감 / C 기밀 / 확인 필요)에 따라 나눈다. 공개(O) 발췌만 기관 중계서버를 거쳐 제공 Qwen에 보내고, 조항이 붙은 해석 답과 작년 판 대비 변경을 받는다. 밖으로 나간 것은 모두 반출 기록에 남는다. 판정 규칙이 바뀌면 지난 반출 중 새 규칙에 걸리는 문자열을 실제로 담고 나간 건만 골라 소명한다.

- 쓰는 사람: 사회복지직 신규 주무관 (가상 인물 A, 동 맞춤형복지팀)
- 배포하고 기록을 보는 사람: 기관 정보화·보안 담당관. 반출 기록은 기관 단위 소명용이고 개인 평가용이 아니다
- 데이터: 합성 문서 7건 ([data/](data/README.md)). 실제 기관 자료와 실명은 없다

```
주무관 PC (업무망, Qwen 키 없음)                         중계서버 (DMZ 대역, Qwen 키)                 제공 Qwen
  섞인 업무 폴더 ── AutoRAG Lite 색인·검색 (bm25-only)
  파일 등급 판정 (규칙 R1~R5, 파일 단위, sha256)
  질문 식별자 검사 ──────────────── /rewrite ───────────────────────────────────▶ qwen3.8-flash
  S·unknown 발췌 → PC 패널 (원문·위치만)
  O 발췌만 ─────────────────────── /answer: 출처 대조(공개 사본 부분 문자열)
                                           → 리랭크 ────────────────────────────▶ qwen3-rerank
                                           → 조항 따라가기·작년 판 비교 (코드)
                                           → 답 생성 ───────────────────────────▶ qwen4-max
                                           → 인용 검사 ([E1] ID만, 위치는 코드가 붙임)
                                  /librarian: AutoRAG Agent 사서 루프 (공개 사본 작업공간) ─▶ qwen3.8-flash
                                  egress.jsonl (나간 본문·sha256·규칙 판본), /justify (소급 소명)
```

## 사용 모델

모든 호출은 중계서버 프로세스에서만 나가고, `enable_thinking: false`를 명시한다. 판정, 소명 문장, 파일 업로드, 웹 검색에는 모델을 쓰지 않는다.

| 모델 | 용도 | 위치 |
| --- | --- | --- |
| `qwen3.8-flash` | 주무관 입말 질문을 지침 용어 검색어 2~3개로 바꾸기 (JSON 스키마) | [src/relay.ts](src/relay.ts) `/rewrite` |
| `qwen3-rerank` | 출처 대조를 통과한 O 후보 재정렬, 1위 점수가 낮으면 답 모델을 부르지 않음 | [src/qwen.ts](src/qwen.ts) `rerank` |
| `qwen4-max` | 공개 발췌만으로 해석 답 생성 (JSON 스키마, 발췌 ID 인용). 실패하면 `qwen3.7-plus` | [src/relay.ts](src/relay.ts) `/answer` |
| `qwen3.8-flash` | AutoRAG Agent 사서 루프의 채팅 모델과 판단 모델(Jev `sllm` 백엔드) | [src/librarian.ts](src/librarian.ts) |

## 실행 방법

필요: Node 24 이상, Bun 1.2 이상. 제공 Qwen 키와 OpenAI 호환 주소(`.../compatible-mode/v1`).

```bash
bun install
cp .env.relay.example .env.relay   # DASHSCOPE_API_KEY, DASHSCOPE_BASE_URL 입력. 이 파일은 중계서버만 읽는다
bun run setup                      # .work/ 아래 AutoRAG 설정 두 벌 생성 (키·주소 없음)
bun run grade -- --rules v1        # PC 색인 + 파일 등급 판정 + 공개 사본 동기화
```

터미널 두 개에서:

```bash
bun run relay   # 중계서버 127.0.0.1:18787 (Qwen 키 보유)
bun run pc      # 주무관 PC 화면 http://127.0.0.1:3000 (키가 보이면 종료)
```

화면에서 질문하기 → "게이트 끔 미리보기"(dry-run, 보내지 않음) → "규칙 v2로 다시 판정"(소급 소명) 순서로 시연한다. 지표 재현은 두 서버를 띄운 채 `bun run metrics` → [docs/results.md](docs/results.md).

## AutoRAG Agent 사용 위치

`@autorag/librarian` 2.16.4 (버전 고정).

| 어디서 | 무엇 | 코드 |
| --- | --- | --- |
| 주무관 PC | `createAutoRAGLite().refresh()`: 섞인 업무 폴더 색인. 판정은 파싱된 사본을 파일 단위로 읽는다 | [src/grade.ts:62](src/grade.ts) |
| 주무관 PC | `AutoRAGLite.retrieve()`: 원 질문 + 바꾼 검색어 검색, 원본 경로·사본 줄·절 | [src/search.ts:30](src/search.ts) |
| 중계서버 | `createAutoRAGLite().refresh()`: 공개 사본 작업공간 색인 (판정이 바뀌면 다시) | [src/relay.ts:41](src/relay.ts) |
| 중계서버 | `AutoRAGAgent.searchDocuments()`: 사서 루프. 모델·Jev = 제공 Qwen, 호출은 중계서버 통과 경로를 지나 반출 기록에 남는다 | [src/librarian.ts:44](src/librarian.ts) |

사서 루프는 검색 중에 발췌를 모델·Jev로 보내기 때문에 공개 사본만 있는 중계서버 쪽에서만 돌린다. 주무관 PC의 섞인 폴더에는 모델 없는 Lite만 쓴다.

## 결과 (합성 데이터로 평가)

합성 문서 7건, 질문 6개, 규칙 판본마다 한 번 실행한 값이다. 전체 표는 [docs/results.md](docs/results.md).

| | 규칙 v1 | 규칙 v2 |
| --- | --- | --- |
| 라우팅 기대값 일치 | 6/6 | 6/6 |
| S 발췌 송신 수 (게이트 끔 dry-run → 켬) | 32 → 7 | 32 → 0 |
| 외부 요청에 든 명단 성명 (12개 중) | 1 | 0 |
| 인용 검사 통과 (문장) | 17/17 | 20/20 |
| 파일 등급 정답 일치 | 6/7 | 7/7 |

v1이 놓친 파일 1건(이름과 이자 금액만 있고 번호가 없는 민원 사례 정리)이 게이트 켬 7건의 출처다. v2(이름 규칙 추가)로 다시 판정하면 이 파일이 S가 되고, 소급 소명은 v1 시절 반출 중 그 이름을 실제로 담고 나간 건만 고른다. 리랭크 기준값 0.6은 이 합성 질문들의 점수를 보고 정한 값이다.

## 사전 준비물 (13:00 이전)

주최 측 규정이 허용한 범위(데이터 수집·정제, 평가셋, 개발 환경·SDK 설치, 색인 생성) 안에서 아래만 미리 준비했다. 서비스 코드는 모두 13:00 이후 이 저장소에서 작성했다.

- 합성 문서 7건과 원본 Markdown: [data/](data/README.md). 실제 기관 자료와 실명은 없다
- 골든셋(파일별 정답 등급과 기대 라우팅): [data/golden.json](data/golden.json)
- `@autorag/librarian@2.16.4` 설치와 Lite 색인 동작 확인 (MacBook Air M1 8GB, 하드웨어 자동 등급 `bm25-only`)
