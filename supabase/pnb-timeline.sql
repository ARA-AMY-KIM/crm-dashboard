-- PNB 스쿼드 작업 타임라인 — Supabase 테이블
-- 기준: 「PNB 스쿼드 작업 타임라인 — 구현 설계」(2026-12-01)
-- 실행: Supabase 대시보드 > SQL Editor에서 한 번 실행. 다시 실행해도 안전(if not exists).
--
-- 접근 방식
--   모든 테이블은 RLS를 켜고 정책을 두지 않는다 → 브라우저(anon / authenticated 키)로는 읽기·쓰기 모두 불가.
--   화면은 Netlify 함수(pnb-timeline)만 호출하고, 함수가 Supabase 로그인 토큰의 이메일을
--   환경변수 PNB_TIMELINE_ALLOWED_EMAILS와 대조한 뒤 service_role 키로 DB에 접근한다.
--   → 허용 이메일은 환경변수 1개에서만 관리된다.

create extension if not exists pgcrypto;

-- ─────────────────────────────────────────────────────────────
-- 1. jira_issues — 지라 사본. 작업과 하위 작업을 한 테이블에. 동기화만 씀.
-- ─────────────────────────────────────────────────────────────
create table if not exists public.jira_issues (
  key              text primary key,                         -- PNB-2391
  kind             text not null check (kind in ('task', 'subtask')),
  parent_key       text,                                     -- 하위 작업의 상위 작업 키
  type_name        text,                                     -- 작업, 버그, BE, FE, Planning, QA, bug(QA) …
  summary          text,
  status_name      text,                                     -- '# 기획 진행 중' 등 지라 원본 이름
  status_category  text,                                     -- 해야 할 일 / 진행 중 / 완료 (statusCategory.key: new / indeterminate / done)
  assignee_name    text,
  created_at       timestamptz,                              -- created
  start_date       date,                                     -- customfield_10015 시작 날짜
  due_date         date,                                     -- duedate 기한(배포 예정일)
  final_done_date  date,                                     -- customfield_10504 최종완료일(배포 완료일)
  resolved_at      timestamptz,                              -- resolutiondate
  sprints          jsonb,                                    -- customfield_10020 배열 그대로
  jira_rank        text,                                     -- customfield_10019 LexoRank (첫 실행 순번 초기값용) ※설계 표에 없던 컬럼
  epic_key         text,                                     -- parent(에픽) 또는 customfield_10014
  jira_updated_at  timestamptz,                              -- updated
  last_seen_at     timestamptz not null default now(),       -- 마지막으로 지라에서 확인한 시각
  sync_state       text not null default 'active' check (sync_state in ('active', 'gone'))
);

create index if not exists jira_issues_parent_idx on public.jira_issues (parent_key);
create index if not exists jira_issues_kind_state_idx on public.jira_issues (kind, sync_state);

-- ─────────────────────────────────────────────────────────────
-- 2. task_groups — 툴 그룹. 툴만 씀.
-- ─────────────────────────────────────────────────────────────
create table if not exists public.task_groups (
  id           uuid primary key default gen_random_uuid(),
  name         text not null check (length(trim(name)) > 0),
  color        text not null,                                -- '#B4237A'
  created_at   timestamptz not null default now(),
  archived_at  timestamptz                                   -- 소속 작업이 모두 보관되면 자동 보관
);
-- 그룹 순서 (나중에 추가된 컬럼. 그룹별 보기에서 그룹을 끌어 바꾼 순서)
alter table public.task_groups add column if not exists sort_order double precision;
-- 에픽 이름 (나중에 추가된 컬럼)
alter table public.jira_issues add column if not exists epic_name text;
-- 그룹 설명 (나중에 추가된 컬럼. 이미 테이블이 있으면 이 줄만 실행)
alter table public.task_groups add column if not exists description text;

-- ─────────────────────────────────────────────────────────────
-- 3. task_plan — 작업 1건당 1행. 툴만 씀. (동기화는 신규 행 생성·보관/해제만)
-- ─────────────────────────────────────────────────────────────
create table if not exists public.task_plan (
  task_key        text primary key references public.jira_issues (key),
  plan_start      date not null check (extract(isodow from plan_start) = 1),  -- 계획 시작 주의 월요일
  plan_weeks      integer not null default 1 check (plan_weeks >= 1),
  rank            numeric not null,                          -- 1000, 1500, 2000 … 드래그 시 앞뒤 중간값
  starred         boolean not null default false,            -- 이번 주 집중
  group_id        uuid references public.task_groups (id) on delete set null,
  first_seen_at   timestamptz not null default now(),        -- "신규" 1주 표시 기준
  archived_at     timestamptz,                               -- 보관 시각(보관함 '처리일')
  archive_reason  text check (archive_reason in ('done_expired', 'no_issue', 'became_subtask', 'gone'))  -- ※설계 표에 없던 컬럼: 복귀 규칙·보관함 필터용
);

create index if not exists task_plan_active_rank_idx on public.task_plan (rank) where archived_at is null;
create index if not exists task_plan_group_idx on public.task_plan (group_id);

-- ─────────────────────────────────────────────────────────────
-- 4. task_memos — 작업 메모. 툴만 씀. 작성·삭제만(수정 없음).
-- ─────────────────────────────────────────────────────────────
create table if not exists public.task_memos (
  id          uuid primary key default gen_random_uuid(),
  task_key    text not null references public.jira_issues (key),
  body        text not null check (length(trim(body)) > 0),
  created_at  timestamptz not null default now()
);

create index if not exists task_memos_task_idx on public.task_memos (task_key, created_at);

-- ─────────────────────────────────────────────────────────────
-- 5. sync_runs — 동기화 1회당 1행. 헤더의 "지라 동기화 12/1 09:00"
-- ─────────────────────────────────────────────────────────────
create table if not exists public.sync_runs (
  id              bigint generated always as identity primary key,
  mode            text not null check (mode in ('incremental', 'full', 'manual')),
  started_at      timestamptz not null default now(),
  finished_at     timestamptz,
  fetched_count   integer,                                   -- 지라에서 받은 이슈 수
  updated_count   integer,                                   -- jira_issues upsert 수
  new_count       integer,                                   -- task_plan 신규 생성 수
  gone_count      integer,                                   -- gone 처리 수
  error           text
);

create index if not exists sync_runs_started_idx on public.sync_runs (started_at desc);

-- ─────────────────────────────────────────────────────────────
-- 접근 차단: RLS on + 정책 없음 + anon/authenticated 권한 회수
-- (service_role은 RLS를 우회하므로 Netlify 함수만 접근 가능)
-- ─────────────────────────────────────────────────────────────
alter table public.jira_issues enable row level security;
alter table public.task_groups enable row level security;
alter table public.task_plan   enable row level security;
alter table public.task_memos  enable row level security;
alter table public.sync_runs   enable row level security;

revoke all on public.jira_issues, public.task_groups, public.task_plan, public.task_memos, public.sync_runs
  from anon, authenticated;
