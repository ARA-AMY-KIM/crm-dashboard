// PNB 스쿼드 작업 타임라인 — 공용 코드 (지라 조회 · Supabase REST · 상태 분류 · 동기화)
// 지라는 읽기 전용: 이 파일의 지라 호출은 search/jql(조회), issue/bulkfetch(조회), board/{id}/sprint(조회)뿐이다.

const JIRA_BASE = "https://ajnetworks.atlassian.net/rest/api/3";
const JIRA_AGILE = "https://ajnetworks.atlassian.net/rest/agile/1.0";
const PROJECT = "PNB";
// 설계 문서: 버그 유형도 작업으로 포함. JQL에서 한글 유형 이름은 결과 0건이 돼서 ID로 지정
const TASK_TYPE_IDS = ["10007", "10012"]; // 작업, 버그
const TASK_TYPES = new Set(TASK_TYPE_IDS);
const DONE_KEEP_DAYS = 28; // 완료 작업 노출 기간(4주)
const NEW_RANK_STEP = 1000;

// 지라에서 읽는 필드 — 설계 문서 "확인한 필드" 표의 ID만
const FIELDS = [
  "issuetype", "status", "summary", "assignee", "created",
  "customfield_10015", // 시작 날짜
  "duedate",           // 기한(배포 예정일)
  "customfield_10504", // 최종완료일
  "resolutiondate",
  "customfield_10020", // 스프린트
  "customfield_10019", // 순위(LexoRank)
  "parent", "customfield_10014", // 상위 / 에픽 링크
  "updated",
];

// ── 상태 분류: pnb-plan(public/pnb-plan/index.html)의 9개 그룹 매핑 그대로 ─────
const DONE_S    = new Set(["최종 완료", "# 최종 완료"]);
const INPROG_S  = new Set([
  "# 기획 진행 중", "# 디자인 대기", "# 개발 대기", "# 개발 진행 중",
  "# QA 대기", "# QA 진행 중", "# 디자인 진행 중", "# 디자인 검토 대기",
  "# 작업 진행 중", "진행 중", "기획 완료", "디자인 작업 완료",
]);
const QA_S      = new Set(["# QA 대기", "# QA 진행 중"]);
const DESIGN_S  = new Set(["# 디자인 대기", "# 디자인 진행 중", "# 디자인 검토 대기"]);
const DEPLOY_S  = new Set(["# 배포 대기", "배포 대기"]);
const BACKLOG_S = new Set(["Backlog", "BACKLOG", "백로그", "# 백로그"]);
const TODO_S    = new Set(["할 일", "# 할 일", "이슈 오픈"]);
// pnb-plan 작업 티켓의 보류 목록 + '작업 중지'(pnb-plan에서는 Plan 티켓 보류에만 있음)
const NOISSUE_S = new Set(["이슈 아님", "# 이슈 아님", "보류", "# 보류", "작업 중지"]);
const PLANNING_S = new Set(["# 기획 진행 중", "기획 진행 중"]);

// 작업 티켓 → 9개 그룹 (backlog / todo / plan / design / dev / qa / deploy / done / hold)
// pnb-plan과 같은 순서로 판정. 매핑에 없는 상태는 지라 상태 범주로 대체(known=false).
function taskGroup(name, category) {
  const s = name || "";
  if (DONE_S.has(s)) return { g: "done", known: true };
  if (NOISSUE_S.has(s)) return { g: "hold", known: true };
  if (BACKLOG_S.has(s)) return { g: "backlog", known: true };
  if (TODO_S.has(s)) return { g: "todo", known: true };
  if (PLANNING_S.has(s)) return { g: "plan", known: true };
  if (DESIGN_S.has(s)) return { g: "design", known: true };
  if (QA_S.has(s)) return { g: "qa", known: true };
  if (DEPLOY_S.has(s)) return { g: "deploy", known: true };
  if (INPROG_S.has(s)) return { g: "dev", known: true };
  if (category === "done") return { g: "done", known: false };
  if (category === "new") return { g: "todo", known: false };
  return { g: "dev", known: false };
}

// 9개 그룹 → 시안의 박스 색 4종
const BAR_OF_GROUP = {
  backlog: "todo", todo: "todo", plan: "prog", design: "prog", dev: "prog",
  qa: "qa", deploy: "qa", done: "done", hold: "todo",
};

// 하위 작업 → 부하 표 열 (prog / qa / todo / done / nope)
// pnb-plan Plan 티켓 분류(이슈 아님 / 할 일 / 완료 / 진행 중)에 QA 대기를 더함
const SUB_DONE = new Set(["기획 완료", "최종 완료", "# 최종 완료"]);
function subGroup(name, category) {
  const s = name || "";
  if (NOISSUE_S.has(s)) return "nope";
  if (SUB_DONE.has(s) || category === "done") return "done";
  if (QA_S.has(s)) return "qa";
  if (TODO_S.has(s) || BACKLOG_S.has(s) || category === "new") return "todo";
  return "prog";
}

// ── 날짜 (KST 기준 주 계산) ──────────────────────────────────
const DAY = 86400000;
const kstToday = () => new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
function mondayOf(isoDate) {
  const d = new Date(isoDate + "T00:00:00Z");
  const dow = (d.getUTCDay() + 6) % 7; // 월=0
  return new Date(d.getTime() - dow * DAY).toISOString().slice(0, 10);
}
const weeksBetween = (monA, monB) => Math.round((new Date(monB) - new Date(monA)) / (7 * DAY));
const dateOnly = (v) => (v ? String(v).slice(0, 10) : null);
const kstDate = (v) => (v ? new Date(Date.parse(v) + 9 * 3600000).toISOString().slice(0, 10) : null);

// 다음(예정) 스프린트: PNB 보드의 진행 중 스프린트에 없고 예정 스프린트에만 걸린 작업 → 가장 이른 예정 스프린트
const PNB_BOARD = 755;
function futureSprintOf(sprints) {
  const s = (Array.isArray(sprints) ? sprints : []).filter((x) => x.boardId === PNB_BOARD);
  if (s.some((x) => x.state === "active")) return null;
  const f = s.filter((x) => x.state === "future" && x.startDate).sort((a, b) => (a.startDate < b.startDate ? -1 : 1))[0];
  if (!f) return null;
  return { id: f.id, name: f.name || "", start: kstDate(f.startDate), end: kstDate(f.endDate) || kstDate(f.startDate) };
}
// 예정 스프린트 주간에서 시작하는 계획 박스. 기한이 스프린트보다 뒤면 기한 주까지
function sprintPlan(fs, dueDate) {
  const start = mondayOf(fs.start);
  let end = mondayOf(fs.end);
  if (dueDate && mondayOf(dueDate) > end) end = mondayOf(dueDate);
  return { plan_start: start, plan_weeks: Math.max(1, weeksBetween(start, end) + 1) };
}
// 이번 동기화에서 예정 스프린트에 맞춰 박스를 옮길 작업이면 새 계획, 아니면 null.
// 지난 스프린트를 거친 이월 작업은 제외: 스프린트 종료~다음 시작 사이에는 이월 작업도 '예정'만 걸린 것처럼 보임
function sprintMove(row, known, prevSprints) {
  const fs = futureSprintOf(row.sprints);
  if (!fs) return null;
  if (row.sprints.some((x) => x.boardId === PNB_BOARD && x.state === "closed")) return null;
  const prevFs = known ? futureSprintOf(prevSprints) : null;
  if (prevFs && prevFs.id === fs.id) return null;
  return sprintPlan(fs, row.due_date);
}

// ── 지라 (읽기 전용) ─────────────────────────────────────────
function jiraHeaders() {
  const email = process.env.JIRA_EMAIL;
  const token = process.env.JIRA_API_TOKEN;
  if (!email || !token) throw new Error("JIRA_EMAIL / JIRA_API_TOKEN 환경변수 없음");
  return {
    Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

// 스프린트 시작·종료는 티켓 수정 시각을 바꾸지 않아 증분 동기화에 안 잡힘.
// 지라의 PNB 보드 진행 중 스프린트와 저장된 값이 다르면, 달라진 스프린트 id를 돌려줌(조회 전용 API)
async function changedActiveSprintIds() {
  const res = await fetch(`${JIRA_AGILE}/board/${PNB_BOARD}/sprint?state=active`, { headers: jiraHeaders() });
  if (!res.ok) throw new Error(`지라 스프린트 조회 실패 ${res.status}`);
  const jira = ((await res.json()).values || []).map((x) => x.id);
  const filter = encodeURIComponent(JSON.stringify([{ boardId: PNB_BOARD, state: "active" }]));
  const rows = await sbSelectAll(`jira_issues?select=sprints&kind=eq.task&sync_state=eq.active&sprints=cs.${filter}`);
  const db = new Set();
  rows.forEach((r) => (r.sprints || []).forEach((x) => { if (x.boardId === PNB_BOARD && x.state === "active") db.add(x.id); }));
  return [...new Set([...jira.filter((id) => !db.has(id)), ...[...db].filter((id) => !jira.includes(id))])];
}

// pnb-plan의 fetchAll과 같은 방식(POST /search/jql + nextPageToken). 오류 응답은 예외로 올림.
async function jiraSearchAll(jql) {
  const headers = jiraHeaders();
  let all = [];
  let nextPageToken;
  for (;;) {
    const body = { jql, maxResults: 100, fields: FIELDS };
    if (nextPageToken) body.nextPageToken = nextPageToken;
    const res = await fetch(`${JIRA_BASE}/search/jql`, { method: "POST", headers, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`지라 검색 실패 ${res.status}: ${JSON.stringify(data.errorMessages || data).slice(0, 300)}`);
    const issues = data.issues || [];
    all = all.concat(issues);
    if (data.isLast || !data.nextPageToken || issues.length === 0) break;
    nextPageToken = data.nextPageToken;
  }
  return all;
}

// 키 목록 존재 확인 + 최신값 조회. 없는/권한 없는 키는 missing으로.
// (JQL key in (...)은 없는 키가 섞이면 전체가 오류라 bulkfetch 사용 — 조회 전용 API)
async function jiraBulkFetch(keys) {
  const headers = jiraHeaders();
  const found = [];
  const missing = [];
  for (let i = 0; i < keys.length; i += 100) {
    const chunk = keys.slice(i, i + 100);
    const res = await fetch(`${JIRA_BASE}/issue/bulkfetch`, {
      method: "POST", headers, body: JSON.stringify({ issueIdsOrKeys: chunk, fields: FIELDS }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`지라 bulkfetch 실패 ${res.status}: ${JSON.stringify(data.errorMessages || data).slice(0, 300)}`);
    const got = new Set();
    for (const is of data.issues || []) {
      // 다른 프로젝트로 이동하면 새 키로 돌아옴 → 원래 키는 missing 처리
      if (chunk.includes(is.key) && is.key.startsWith(PROJECT + "-")) { found.push(is); got.add(is.key); }
    }
    for (const k of chunk) if (!got.has(k)) missing.push(k);
  }
  return { found, missing };
}

// 지라 이슈 → jira_issues 행. 작업/하위 작업이 아니면 null(에픽 등).
function toRow(issue, nowIso) {
  const f = issue.fields || {};
  const it = f.issuetype || {};
  let kind = null;
  if (it.subtask) kind = "subtask";
  else if (TASK_TYPES.has(String(it.id))) kind = "task";
  if (!kind) return null;
  const parentKey = f.parent?.key || null;
  return {
    key: issue.key,
    kind,
    parent_key: kind === "subtask" ? parentKey : null,
    type_name: it.name || null,
    summary: f.summary || null,
    status_name: f.status?.name || null,
    status_category: f.status?.statusCategory?.key || null,
    assignee_name: f.assignee?.displayName || null,
    created_at: f.created || null,
    start_date: dateOnly(f.customfield_10015),
    due_date: dateOnly(f.duedate),
    final_done_date: dateOnly(f.customfield_10504),
    resolved_at: f.resolutiondate || null,
    sprints: f.customfield_10020 || null,
    jira_rank: f.customfield_10019 || null,
    epic_key: kind === "task" ? (parentKey || f.customfield_10014 || null) : (f.customfield_10014 || null),
    // 작업의 parent는 에픽. 지라가 parent에 요약(summary)을 같이 줌
    epic_name: kind === "task" ? (f.parent?.fields?.summary || null) : null,
    jira_updated_at: f.updated || null,
    last_seen_at: nowIso,
    sync_state: "active",
  };
}

// ── Supabase REST (secret 키 = service_role 권한) ─────────────
// 새 형식 키(sb_secret_… / sb_publishable_…)는 JWT가 아니므로 apikey 헤더에만 넣는다.
// Authorization: Bearer에는 넣지 않는다(Bearer는 로그인 사용자 JWT 전용).
function sbConf() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 환경변수 없음");
  return { url: url.replace(/\/$/, ""), key };
}
async function sb(method, path, body, prefer) {
  const { url, key } = sbConf();
  const headers = { apikey: key, "Content-Type": "application/json" };
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(`${url}/rest/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${method} ${path.split("?")[0]} 실패 ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}
const sbSelect = (path) => sb("GET", path);
async function sbSelectAll(path) {
  // PostgREST 기본 1000행 제한 대비 페이지 조회
  const out = [];
  for (let off = 0; ; off += 1000) {
    const sep = path.includes("?") ? "&" : "?";
    const rows = await sbSelect(`${path}${sep}limit=1000&offset=${off}`);
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}
async function sbUpsert(table, rows, onConflict) {
  for (let i = 0; i < rows.length; i += 500) {
    await sb("POST", `${table}?on_conflict=${onConflict}`, rows.slice(i, i + 500), "resolution=merge-duplicates,return=minimal");
  }
}
const sbPatch = (path, body) => sb("PATCH", path, body, "return=minimal");
const sbInsert = (table, body, ret = false) => sb("POST", table, body, ret ? "return=representation" : "return=minimal");
const inList = (keys) => `in.(${keys.map((k) => `"${k}"`).join(",")})`;

// ── 동기화 ───────────────────────────────────────────────────
// mode: 'full'(전체 대조) | 'incremental'(증분) | 'manual'(지금 동기화 = 증분)
async function runSync(mode) {
  const startedAt = new Date().toISOString();
  const [run] = await sbInsert("sync_runs", { mode, started_at: startedAt }, true);
  const stats = { fetched_count: 0, updated_count: 0, new_count: 0, gone_count: 0 };
  const extra = {};
  try {
    let effective = mode;
    let sinceMin = null;
    if (mode !== "full") {
      const last = await sbSelect("sync_runs?select=started_at&error=is.null&finished_at=not.is.null&order=started_at.desc&limit=1");
      if (!last.length) effective = "full"; // 첫 실행은 전체 대조
      else sinceMin = Math.ceil((Date.now() - new Date(last[0].started_at).getTime()) / 60000) + 5;
    }

    const fetched = new Map(); // key → 지라 이슈
    if (effective === "full") {
      const tasks = await jiraSearchAll(
        `project = ${PROJECT} AND issuetype in (${TASK_TYPE_IDS.join(", ")}) AND (statusCategory != Done OR resolutiondate >= -${DONE_KEEP_DAYS}d) ORDER BY key`
      );
      tasks.forEach((i) => fetched.set(i.key, i));
      const keys = tasks.map((i) => i.key);
      for (let i = 0; i < keys.length; i += 100) {
        const subs = await jiraSearchAll(`parent in (${keys.slice(i, i + 100).join(",")}) ORDER BY key`);
        subs.forEach((s) => fetched.set(s.key, s));
      }
    } else {
      // 상대 시간(-N분)이라 지라 계정 시간대와 무관
      const upd = await jiraSearchAll(`project = ${PROJECT} AND updated >= -${sinceMin}m ORDER BY updated`);
      upd.forEach((i) => fetched.set(i.key, i));
      // 진행 중 스프린트가 바뀌었으면(새 스프린트 시작 / 지난 스프린트 종료) 그 스프린트들의 작업을 다시 읽음
      try {
        const ids = await changedActiveSprintIds();
        if (ids.length) {
          const more = await jiraSearchAll(`project = ${PROJECT} AND issuetype in (${TASK_TYPE_IDS.join(", ")}) AND sprint in (${ids.join(",")}) ORDER BY key`);
          more.forEach((i) => fetched.set(i.key, i));
          extra.sprint_changed = { ids, refetched: more.length };
        }
      } catch (e) { extra.sprint_check_error = e.message; }
    }

    const nowIso = new Date().toISOString();
    const rows = [];
    for (const is of fetched.values()) { const r = toRow(is, nowIso); if (r) rows.push(r); }
    stats.fetched_count = fetched.size;

    // 삭제·이동·권한 상실 확인 대상: DB의 active 행 중 이번에 안 받은 것
    //  full: 보관 안 된 작업 + 그 하위 작업 전체
    //  증분: 화면에 있는 미완료 작업 + 그 하위 작업 (설계 문서 '제안')
    const activeTasks = await sbSelectAll(
      "jira_issues?select=key,status_category,task_plan!inner(archived_at)&kind=eq.task&sync_state=eq.active&task_plan.archived_at=is.null"
    );
    const watchTasks = activeTasks.filter((t) => effective === "full" || t.status_category !== "done").map((t) => t.key);
    let watchSubs = [];
    if (watchTasks.length) {
      for (let i = 0; i < watchTasks.length; i += 100) {
        const part = await sbSelectAll(
          `jira_issues?select=key,status_category&kind=eq.subtask&sync_state=eq.active&parent_key=${inList(watchTasks.slice(i, i + 100))}`
        );
        watchSubs.push(...part.filter((s) => effective === "full" || s.status_category !== "done").map((s) => s.key));
      }
    }
    const recheck = [...watchTasks, ...watchSubs].filter((k) => !fetched.has(k));
    let goneKeys = [];
    if (recheck.length) {
      const { found, missing } = await jiraBulkFetch(recheck);
      for (const is of found) { const r = toRow(is, nowIso); if (r) rows.push(r); else missing.push(is.key); }
      goneKeys = missing;
      stats.fetched_count += found.length;
    }

    // 작업 → 하위 작업 유형 변경 감지용: 기존 kind
    const keysAll = rows.map((r) => r.key);
    const prevKind = new Map();
    const prevDue = new Map(); // 기한 변경 감지용: 지난 동기화 때의 기한
    const prevSprints = new Map(); // 예정 스프린트 변경 감지용
    for (let i = 0; i < keysAll.length; i += 200) {
      const part = await sbSelect(`jira_issues?select=key,kind,due_date,sprints&key=${inList(keysAll.slice(i, i + 200))}`);
      part.forEach((p) => { prevKind.set(p.key, p.kind); prevDue.set(p.key, p.due_date || null); prevSprints.set(p.key, p.sprints || null); });
    }

    try {
      await sbUpsert("jira_issues", rows, "key");
    } catch (e) {
      // epic_name 컬럼을 아직 안 만들었으면(SQL 미실행) 그 값만 빼고 저장
      if (!/epic_name/.test(e.message)) throw e;
      await sbUpsert("jira_issues", rows.map(({ epic_name, ...r }) => r), "key");
    }
    stats.updated_count = rows.length;

    if (goneKeys.length) {
      for (let i = 0; i < goneKeys.length; i += 200) {
        const chunk = goneKeys.slice(i, i + 200);
        await sbPatch(`jira_issues?key=${inList(chunk)}`, { sync_state: "gone", last_seen_at: nowIso });
        await sbPatch(`task_plan?task_key=${inList(chunk)}&archived_at=is.null`, { archived_at: nowIso, archive_reason: "gone" });
      }
      stats.gone_count = goneKeys.length;
    }

    // ── task_plan: 신규 생성 / 보관 / 보관 해제 ───────────────
    const taskRows = rows.filter((r) => r.kind === "task");
    const becameSub = rows.filter((r) => r.kind === "subtask" && prevKind.get(r.key) === "task").map((r) => r.key);
    if (becameSub.length) {
      await sbPatch(`task_plan?task_key=${inList(becameSub)}&archived_at=is.null`, { archived_at: nowIso, archive_reason: "became_subtask" });
    }

    const plans = new Map();
    const taskKeys = taskRows.map((r) => r.key);
    for (let i = 0; i < taskKeys.length; i += 200) {
      const part = await sbSelect(`task_plan?select=task_key,plan_start,plan_weeks,archived_at,archive_reason&task_key=${inList(taskKeys.slice(i, i + 200))}`);
      part.forEach((p) => plans.set(p.task_key, p));
    }

    const existingCount = (await sbSelect("task_plan?select=task_key&limit=1")).length;
    const maxRankRow = await sbSelect("task_plan?select=rank&order=rank.desc&limit=1");
    let nextRank = maxRankRow.length ? Number(maxRankRow[0].rank) + NEW_RANK_STEP : NEW_RANK_STEP;

    const today = kstToday();
    const thisMon = mondayOf(today);
    const newTasks = taskRows.filter((r) => !plans.has(r.key));
    // 첫 실행: 지라 순위(LexoRank) 순서로 전체 채움. 이후: 맨 아래에 추가.
    if (!existingCount) newTasks.sort((a, b) => String(a.jira_rank || "~").localeCompare(String(b.jira_rank || "~")));
    const inserts = newTasks.map((r) => {
      const startMon = r.start_date ? mondayOf(r.start_date) : thisMon;
      const weeks = r.due_date ? Math.max(1, weeksBetween(startMon, mondayOf(r.due_date)) + 1) : 1;
      const row = { task_key: r.key, plan_start: startMon, plan_weeks: weeks, rank: nextRank, starred: false, group_id: null, first_seen_at: nowIso, archived_at: null, archive_reason: null };
      nextRank += NEW_RANK_STEP;
      return row;
    });
    if (inserts.length) await sbUpsert("task_plan", inserts, "task_key");
    stats.new_count = inserts.length;
    inserts.forEach((p) => plans.set(p.task_key, p));

    // 지라 기한이 바뀌면 계획 박스 끝을 새 기한 주까지 맞춤(시작 주는 그대로, 기한이 시작보다 앞이면 그 주 1주)
    let dueMoved = 0;
    for (const r of taskRows) {
      const p = plans.get(r.key);
      if (!p || !p.plan_start || !prevKind.has(r.key) || !r.due_date) continue;
      if (prevDue.get(r.key) === r.due_date) continue;
      const dueMon = mondayOf(r.due_date);
      const start = dueMon < p.plan_start ? dueMon : p.plan_start;
      const weeks = Math.max(1, weeksBetween(start, dueMon) + 1);
      if (start === p.plan_start && weeks === p.plan_weeks) continue;
      await sbPatch(`task_plan?task_key=eq.${r.key}`, { plan_start: start, plan_weeks: weeks });
      p.plan_start = start; p.plan_weeks = weeks; dueMoved++;
    }
    extra.due_moved = dueMoved; // sync_runs에는 컬럼이 없어 결과로만 돌려줌

    // 예정 스프린트에 새로 걸리면(또는 다른 예정 스프린트로 바뀌면) 계획 박스를 그 스프린트 주간부터 기한 주까지로
    let sprintMoved = 0;
    for (const r of taskRows) {
      const p = plans.get(r.key);
      const np = p && sprintMove(r, prevKind.has(r.key), prevSprints.get(r.key));
      if (!np) continue;
      if (np.plan_start === p.plan_start && np.plan_weeks === p.plan_weeks) continue;
      await sbPatch(`task_plan?task_key=eq.${r.key}`, np);
      p.plan_start = np.plan_start; p.plan_weeks = np.plan_weeks; sprintMoved++;
    }
    extra.sprint_moved = sprintMoved;

    // 상태에 따른 보관 / 해제
    const doneCut = Date.now() - DONE_KEEP_DAYS * DAY;
    const toArchive = { no_issue: [], done_expired: [] };
    const toRestore = [];
    for (const r of taskRows) {
      const p = plans.get(r.key);
      if (!p) continue;
      const { g } = taskGroup(r.status_name, r.status_category);
      const doneExpired = g === "done" && r.resolved_at && new Date(r.resolved_at).getTime() < doneCut;
      if (!p.archived_at) {
        if (g === "hold") toArchive.no_issue.push(r.key);
        else if (doneExpired) toArchive.done_expired.push(r.key);
      } else {
        const reason = p.archive_reason;
        if (reason === "no_issue" && g !== "hold") toRestore.push(r.key);
        else if (reason === "done_expired" && g !== "done") toRestore.push(r.key);
        else if (reason === "gone" || reason === "became_subtask") {
          if (g === "hold") { if (reason !== "no_issue") await sbPatch(`task_plan?task_key=eq.${r.key}`, { archive_reason: "no_issue" }); }
          else if (!doneExpired) toRestore.push(r.key);
        }
      }
    }
    for (const [reason, keys] of Object.entries(toArchive)) {
      if (keys.length) await sbPatch(`task_plan?task_key=${inList(keys)}`, { archived_at: nowIso, archive_reason: reason });
    }
    if (toRestore.length) await sbPatch(`task_plan?task_key=${inList(toRestore)}`, { archived_at: null, archive_reason: null });

    await syncGroupArchive(nowIso);

    await sbPatch(`sync_runs?id=eq.${run.id}`, { ...stats, finished_at: new Date().toISOString() });
    return { id: run.id, mode, effective, ...stats, ...extra };
  } catch (err) {
    await sbPatch(`sync_runs?id=eq.${run.id}`, { ...stats, finished_at: new Date().toISOString(), error: String(err.message || err).slice(0, 2000) }).catch(() => {});
    throw err;
  }
}

// 그룹의 작업이 모두 보관되면 그룹 보관, 다시 살아나면 해제 (소속 작업이 없는 새 그룹은 그대로)
async function syncGroupArchive(nowIso) {
  const groups = await sbSelectAll("task_groups?select=id,archived_at");
  if (!groups.length) return;
  const members = await sbSelectAll("task_plan?select=group_id,archived_at&group_id=not.is.null");
  const stat = new Map();
  for (const m of members) {
    const s = stat.get(m.group_id) || { total: 0, live: 0 };
    s.total++; if (!m.archived_at) s.live++;
    stat.set(m.group_id, s);
  }
  for (const g of groups) {
    const s = stat.get(g.id);
    if (!s) continue;
    if (s.live === 0 && !g.archived_at) await sbPatch(`task_groups?id=eq.${g.id}`, { archived_at: nowIso });
    if (s.live > 0 && g.archived_at) await sbPatch(`task_groups?id=eq.${g.id}`, { archived_at: null });
  }
}

module.exports = {
  JIRA_BASE, DONE_KEEP_DAYS, taskGroup, subGroup, BAR_OF_GROUP, kstToday, mondayOf,
  sb, sbSelect, sbSelectAll, sbPatch, sbInsert, sbUpsert, inList, runSync, syncGroupArchive, jiraSearchAll, toRow,
  futureSprintOf, sprintPlan, sprintMove, changedActiveSprintIds,
};
