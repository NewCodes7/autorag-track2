<p align="center"><img src="docs/brand/retriever-logo.png" alt="서류를 물어 오는 골든 리트리버 로고" width="120"></p>

# 가져올개

> 명단이 섞인 업무 폴더에서 **공개 문서 조각만** 골라 Qwen에 묻는 공무원용 RAG 반출 판정 게이트

- **대회:** Build with Qwen: AutoRAG Hackathon 2026 · 자유 아이디어 트랙
- **이름:** 서류를 물어 오는 리트리버 ("가져올게" + 개)
- **바로가기:** [해결할 문제](#해결할-문제) · [사용 모델](#사용-모델) · [실행 방법](#실행-방법) · [AutoRAG Agent 사용 위치](#autorag-agent-사용-위치) · [주요 기술 결정](#주요-기술-결정) · [결과](#결과-합성-데이터로-평가)

<!-- 이 README의 문장은 초안이다. 제출 전에 본인 말투로 고칠 것 -->

## 한눈에 보기

| 범주 | 내용 |
| --- | --- |
| **문제** | 질문엔 개인정보가 없어도, 검색이 끌고 온 조각에 명단·메모가 섞여 외부 AI로 나간다 |
| **해결** | 조각마다 **출처 파일의 등급**(O/S/C)을 보고 공개(O)만 중계서버를 거쳐 Qwen에 보낸다 |
| **판정** | 로컬 규칙 4~5개, 파일 단위, **LLM 없음** |
| **Qwen** | 검색어 바꾸기 `qwen3.8-flash` · 리랭크 `qwen3-rerank` · 답 생성 `qwen4-max` · 사서 루프 `qwen3.8-flash` |
| **AutoRAG** | PC: Lite 색인·BM25 검색 · 중계서버: `AutoRAGAgent.searchDocuments` 사서 루프 (공개 사본에서만) |
| **기록** | 나간 것은 모두 반출 기록에, 규칙이 바뀌면 **이미 나간 것만** 다시 찾아 소명 |
| **결과** | 외부로 나간 민감(S) 발췌 **32건 → 7건(v1) → 0건(v2)**, 인용 검사 20/20 (합성 데이터) |
| **정책 맥락** | 국가 망 보안체계(N2SF) "외부 AI에는 공개(O)만" + 사내 AI 도입, 그 사이 빈 층 |

## 해결할 문제

![자료를 찾는 동안 어르신은 창구에서 기다리며 지친다](docs/images/slide-counter-before.png)

- **사용자:** 동 행정복지센터 사회복지직 신규 주무관 (가상 인물 A)
- **업무:** 물어볼 사람 없이 해마다 바뀌는 지침·질의응답집을 뒤져 조항을 근거로 민원인에게 답해야 한다
- **장벽:** 그 업무 폴더에 대상자 명단·전임자 메모·검토 중 공문이 섞여 있어 폴더째 AI에 맡길 수 없다

![이자소득을 물었는데, 명단이 딸려 나갈 뻔했다](docs/images/slide-hook.png)

- **핵심:** 새는 곳은 질문이 아니라 **검색 결과**다. 질문은 개인정보 0자인데 같은 단어가 든 명단·메모가 함께 걸린다
- **게이트가 없으면:** topK 10을 그대로 보낼 때 합성 질문 6개에서 S 발췌 **32건**이 함께 나간다 (dry-run, [docs/results.md](docs/results.md))

![업무 폴더는 섞여 있어서 통째로 못 맡긴다](docs/images/slide-folder.png)

### 왜 지금인가: 정책은 정해졌고, 집행하는 층이 비어 있다

![정책은 정해졌고, 조각을 나눠 보낼 층만 비어 있다](docs/images/slide-policy.png)

- **정해진 것:** N2SF는 외부 AI에 O만 · 국정원 가이드북은 상용 AI를 DMZ 중계서버로 · 범정부 AI 공통기반은 업무망 안 내부 AI
- **비어 있는 것:** 등급은 시스템 단위인데 RAG는 등급이 다른 조각을 한 요청에 섞는다 → 조각마다 어디로 보낼지 정하는 층
- **가져올개의 짝:** C·S·O → 파일 등급 판정 · DMZ 중계서버 → 출처 대조·반출 기록 · 내부 AI → 사내 로컬 AI 자리
- **출처 (모두 보도 기준 2차, 원문 미확인):**
  - N2SF: [디지털데일리](https://www.ddaily.co.kr/page/view/2025012316455942967), [바이라인](https://byline.network/2026/09/18-635/) · 가이드북: [CIO](https://www.cio.com/article/4103809/), [요약](https://maily.so/nnsp/posts/wjzdpq65z3p) · 공통기반: [바이라인](https://byline.network/2025/11/25-512/), [지디넷](https://zdnet.co.kr/view/?no=20260908160644)
  - 61.0% 등급분류·문서태깅: [바이라인 설문](https://byline.network/2026/10/21-622/) · 59% 보안지침 적용: [브런치](https://brunch.co.kr/@ainote/175) · 67.5% 외부망 AI: [AI매터스](https://aimatters.co.kr/news-report/ai-report/32558/) · 서울시 18.3%: [뉴데일리](https://www.newdaily.co.kr/site/data/html/2026/10/14/2026101400145.html)

![현 문제: 개인 AI를 사용하며 보안 판단은 혼자 져야 한다](docs/images/slide-shadow-ai.png)

## 어떻게 동작하나

![질문이 멀쩡해도, 끌려온 민감한 조각은 안 나간다](docs/images/slide-flow.png)

![예시 질문 하나가 실제로 지나간 길](docs/images/slide-path.png)

![PC는 단어로 찾고, 뜻은 공개분에서만 Qwen이](docs/images/slide-arch.png)

- **PC (업무망, 키 없음):** 판정 → Lite 검색 → O가 아닌 발췌는 PC 패널에 원문·위치만
- **중계서버 (DMZ, 키 보관):** 출처 대조 → 리랭크 → 조항 따라가기·작년 판 비교(코드) → 답 생성 → 인용 검사
- **기록:** Qwen 호출은 보내기 **전에** 본문째 `egress.jsonl`에, 규칙이 바뀌면 지난 반출을 다시 훑어 소명 (`/justify`)

### 파일 등급 판정 규칙

![검색은 AutoRAG, 반출 판단은 파일 등급](docs/images/slide-grades.png)

| 규칙 | 무엇을 보나 | 등급 |
| --- | --- | --- |
| R1 식별자 | 주민등록번호(날짜·검증식), 휴대전화, "N동 N호" 주소 | S |
| R2 표 머리글 | 성명·주민등록번호·연락처·주소 같은 열 이름 | S |
| R3 관례 표지 | "(안)"·"내부 검토용"·"비공개" 등은 S, "대외비"는 C, "공개 구분: 공개"는 O | S·C·O |
| R4 폴더 기본값 | `지침/`은 O, 그 밖은 unknown | O·unknown |
| R5 이름 (v2 추가) | "이름 세 글자 + 어르신" (번호 없이 이름만 든 문장) | S |

- **코드:** [src/rules.ts](src/rules.ts)
- **일부러 넣은 놓친 사례:** v1은 번호 없이 이름만 든 민원 사례 정리를 O로 놓친다 → v2에서 S

## 사용 모델

- **나가는 곳:** 모든 Qwen 호출은 중계서버에서만 (PC에는 키 없음), 모든 호출에 `enable_thinking: false`
- **쓰지 않는 곳:** 등급 판정, 소명 문장, 파일 업로드, 웹 검색. 모델에게 쓰기 도구 없음

| 모델 | 용도 | 위치 |
| --- | --- | --- |
| `qwen3.8-flash` | 일상 말투 질문 → 지침 용어 검색어 2~3개 (JSON 스키마) | [src/relay.ts](src/relay.ts) `/rewrite` |
| `qwen3-rerank` | 출처 대조를 통과한 O 후보 재정렬. 1위 < 0.6이면 답 모델 안 부름. 실패 시 PC 검색 점수 순서 | [src/qwen.ts](src/qwen.ts) `rerank` |
| `qwen4-max` | 공개 발췌만으로 해석 답 생성 (JSON 스키마, 발췌 ID 인용) | [src/relay.ts](src/relay.ts) `/answer` |
| `qwen3.7-plus` | `qwen4-max` 실패 시 대체 | [src/qwen.ts](src/qwen.ts) |
| `qwen3.8-flash` | AutoRAG Agent 사서 루프의 채팅 모델과 판단 모델(Jev `sllm`) | [src/librarian.ts](src/librarian.ts) |
| 사내 로컬 AI (미연결) | 외부로 안 보내는 질문을 PC 검색 결과 상위 8개로 답할 자리. 이 PC·사설망 주소만. 지금은 원문·위치만 | [src/local.ts](src/local.ts) `answerLocally` |

## 실행 방법

- **필요:** Node 24+, Bun 1.2+, 제공 Qwen 키와 OpenAI 호환 주소(`.../compatible-mode/v1`)

```bash
bun install
cp .env.relay.example .env.relay   # DASHSCOPE_API_KEY, DASHSCOPE_BASE_URL 입력 (중계서버만 읽음)
bun run setup                      # .work/ 아래 AutoRAG 설정 두 벌 생성
bun run grade -- --rules v1        # PC 색인 + 파일 등급 판정 + 공개 사본 동기화
```

```bash
bun run relay   # 터미널 1: 중계서버 127.0.0.1:18787 (Qwen 키 보유)
bun run pc      # 터미널 2: 주무관 화면 http://127.0.0.1:3000
```

- **주무관 탭:** 예시 카드로 질문 → "PC 안에서만 보기"(뺀 발췌) → 근거를 누르면 원문의 그 줄 → "사서 루프로 근거 더 찾기"
- **보안 담당관 탭:** 반출 기록 → "게이트 끔 미리보기"(dry-run) → "규칙 v2로 다시 판정"(소급 소명)
- **지표 재현:** `bun run metrics` → [docs/results.md](docs/results.md) · **처음 상태로:** `bun run reset` 후 중계서버 재시작
- **사내 로컬 AI (선택):** `LOCAL_LLM_BASE_URL=http://127.0.0.1:11434/v1 LOCAL_LLM_MODEL=<모델> bun run pc`

## AutoRAG Agent 사용 위치

- **패키지:** `@autorag/librarian` 2.16.4 (버전 고정)

| 어디서 | 무엇 | 코드 |
| --- | --- | --- |
| 주무관 PC | `createAutoRAGLite().refresh()`: 섞인 업무 폴더 색인 | [src/grade.ts:62](src/grade.ts) |
| 주무관 PC | `AutoRAGLite.retrieve()`: 원 질문 + 바꾼 검색어 BM25 검색 | [src/search.ts:40](src/search.ts) |
| 중계서버 | `createAutoRAGLite().refresh()`: 공개 사본 작업공간 색인 | [src/relay.ts:42](src/relay.ts) |
| 중계서버 | **`AutoRAGAgent.searchDocuments()`: 사서 루프.** 모델·Jev = 제공 Qwen, 호출은 중계서버(`/qwen/*`)를 지나 반출 기록에. 화면의 "사서 루프로 근거 더 찾기" 버튼 | [src/librarian.ts:53](src/librarian.ts) |

- **사서 루프는 중계서버에서만:** 루프는 검색 중 발췌를 모델·Jev로 보낸다 → 공개 사본만 있는 곳에서만
- **루프 설정:** 웹 검색·질의 분해 끔, Jev는 `sllm` 백엔드 (기본값은 외부 서비스로 나감)

![PC 검색은 넷 중 둘만: 빠진 이유는 사양과 반출](docs/images/slide-channels.png)

## 주요 기술 결정

### 1. 라우팅: O가 아닌 조각을 먼저 빼고, 남은 것으로 등급을 정한다

- **결정:** 검색 발췌마다 출처 파일 등급을 보고 S·C·unknown을 **먼저 빼서** PC 패널(원문·위치)로 보낸다 → 요청 등급 = max(질문, 남은 발췌) → O면 중계서버, 아니면 내부 경로(사내 로컬 AI 자리)
- **왜:** "발췌 중 최고 등급"으로 정하면 명단 한 줄만 같이 걸려도 멀쩡한 지침 질문이 통째로 내부로 간다. 공개 근거가 있는데도 외부 AI를 못 쓰는 모순
- **효과:** 데모 질문은 S 6건을 PC에 남기고 O 10건으로 Qwen 답을 받는다. 답이 S 파일에만 있는 질문은 리랭크 1위 < 0.6이면 답 모델을 부르지 않고 내부로 돌린다
- **버린 대안:** 요청 단위 최고 등급, 질문만 검사하는 DLP식 필터

### 2. 판정: 파일 단위, 규칙으로, LLM 없이

- **결정:** 색인 때 한 번, 파일 단위로 규칙 4개(v2는 5개)가 C·S·O·unknown을 매긴다. 키는 원본 경로 + sha256, 판정 뒤 파일이 바뀌면 unknown
- **왜 파일 단위:** 조각만 보면 무해해 보이는 메모 발췌도 출처 파일이 S면 막힌다. 청크 경계는 색인 설정마다 흔들린다
- **왜 LLM 없이:** S 문서를 클라우드 LLM에 "이거 민감해?"라고 묻는 순간이 반출이다. unknown은 자동 처리하지 않는다
- **버린 대안:** 청크마다 판정, LLM 분류기

### 3. 중계서버: 나가는 길을 한 곳에 모아 다시 보고 남긴다

- **결정:** Qwen 키·출처 대조·반출 기록을 DMZ 중계서버 한 곳에 둔다 (국정원 가이드북의 DMZ 중계서버 권고, 2차)
- **출처 대조:** 발췌가 공개 사본에 글자 그대로 있는지 본다. PC가 붙인 "O" 꼬리표를 믿지 않는 화이트리스트
- **기록과 소급 소명:** Qwen 호출은 보내기 **전에** 본문째 기록한다. 규칙이 바뀌면 새 규칙에 걸리는 문자열을 실제로 담고 나간 건만 골라 소명한다 → 판정이 틀려 나간 것도 뒤에서 잡는다
- **버린 대안:** PC가 Qwen에 직결, 꼬리표 신뢰, 응답 뒤 기록

## 결과 (합성 데이터로 평가)

![게이트는 막고, 놓친 것은 기록이 다시 잡는다](docs/images/slide-metrics.png)

| 지표 (질문 6개, 문서 7건, 1회) | 규칙 v1 | 규칙 v2 |
| --- | --- | --- |
| 라우팅 기대값 일치 | 6/6 | 6/6 |
| S 발췌 송신 수 (게이트 끔 dry-run → 켬) | 32 → 7 | 32 → **0** |
| 외부 요청에 든 명단 성명 (12개 중) | 1 | **0** |
| 인용 검사 통과 (문장) | 17/17 | 20/20 |
| 파일 등급 정답 일치 | 6/7 | 7/7 |

- **v1의 7건:** 모두 v1이 놓친 파일 1건에서 나왔다 → v2로 다시 판정하면 S, 소급 소명은 그 이름을 실제로 담고 나간 건만 고른다
- **전체 표:** [docs/results.md](docs/results.md)

## 도입하면

![같은 창구, 이번엔 조항을 짚어 바로 답한다](docs/images/slide-counter-after.png)

![주무관 한 명에서, 지침을 다루는 모든 공무원으로](docs/images/slide-vision.png)

- **다른 업무로:** C·S·O 기준은 공공기관 공통. 지침 폴더와 식별자 규칙만 바꾼다
- **내부 모델 연결:** 범정부 AI 공통기반이나 기관 내부 모델을 `LOCAL_LLM_BASE_URL`로 붙인다

## 한계

- **평가 범위:** 합성 문서 7건, 기초연금 한 업무, 질문 6개. 실제 기관 폴더에서는 시험 안 함
- **판정:** 정규식·표지 규칙이라 놓친 파일은 나갈 수 있다 → 소급 소명으로 뒤에서 잡는다
- **질문:** 식별자 정규식만 거쳐 검색어 바꾸기로 먼저 나간다. 자유 서술 개인정보는 못 막는다
- **미연결·미측정:** 사내 로컬 AI는 자리만, 0.6은 합성 질문 기준, 다른 업무·공통기반 연동은 실험 전
- **배치:** 데모의 중계서버는 같은 노트북의 별도 프로세스

## 데이터와 사전 준비물 (13:00 이전)

![시연 데이터 7건은 현장 문서를 본떠 직접 만들었다](docs/images/slide-data-made.png)

- **전부 합성:** 실제 기관 자료·실명·개인정보 없음 ([data/](data/README.md))
- **미리 준비한 것 (규정 허용 범위):** 합성 문서 7건과 원본 Markdown, 골든셋 [data/golden.json](data/golden.json), `@autorag/librarian@2.16.4` 설치와 Lite 색인 확인 (M1 8GB, `bm25-only`)
- **서비스 코드:** 모두 13:00 이후 이 저장소에서 작성
- **그림:** 발표 장표에서 가져옴 (대체 글꼴로 렌더)
