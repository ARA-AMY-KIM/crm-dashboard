// PNB 스쿼드 작업 타임라인 — 화면 API
//  GET  ?type=config  : 로그인용 Supabase URL·publishable 키 (공개 값)
//  GET  ?type=board   : 화면 데이터 (로그인 + 허용 이메일 필요)
//  POST {action, ...} : 툴 데이터 저장 / 지금 동기화 (로그인 + 허용 이메일 필요)
// 지라는 읽기 전용. 이 함수가 지라에 하는 일은 runSync('manual')의 조회뿐.
const core = require("./lib/pnb-timeline-core");

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const reply = (statusCode, body) => ({ statusCode, headers: JSON_HEADERS, body: JSON.stringify(body) });

const allowedEmails = () =>
  (process.env.PNB_TIMELINE_ALLOWED_EMAILS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

// 로그인 토큰 확인: Supabase Auth에 사용자 조회. apikey=publishable 키, Bearer=사용자 JWT.
const authCache = new Map(); // token → { email, exp }
async function authEmail(event) {
  const h = event.headers || {};
  const m = /^Bearer\s+(.+)$/i.exec(h.authorization || h.Authorization || "");
  if (!m) return null;
  const token = m[1];
  const hit = authCache.get(token);
  if (hit && hit.exp > Date.now()) return hit.email;
  const url = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const res = await fetch(`${url}/auth/v1/user`, {
    headers: { apikey: process.env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const user = await res.json();
  const email = (user.email || "").toLowerCase();
  authCache.set(token, { email, exp: Date.now() + 60000 });
  if (authCache.size > 200) authCache.delete(authCache.keys().next().value);
  return email;
}

const PNB_BOARD_ID = 755; // 설계 문서: PNB 스프린트 보드
const SPRINT_STATE_ORDER = { active: 0, future: 1, closed: 2 };
function sprintText(sprints) {
  if (!Array.isArray(sprints) || !sprints.length) return "";
  const pnb = sprints.filter((x) => x.boardId === PNB_BOARD_ID);
  const s = [...(pnb.length ? pnb : sprints)].sort((a, b) => (SPRINT_STATE_ORDER[a.state] ?? 3) - (SPRINT_STATE_ORDER[b.state] ?? 3) || (b.id || 0) - (a.id || 0))[0];
  return s.name || "";
}
// 상세 창용: 작업이 걸쳤던 스프린트 전부(진행 중 → 예정 → 지난 것 최신순)
function sprintList(sprints) {
  if (!Array.isArray(sprints)) return [];
  return [...sprints]
    .sort((a, b) => (SPRINT_STATE_ORDER[a.state] ?? 3) - (SPRINT_STATE_ORDER[b.state] ?? 3) || (b.id || 0) - (a.id || 0))
    .map((x) => ({ name: x.name || "", state: x.state || "", pnb: x.boardId === PNB_BOARD_ID }));
}

async function board() {
  const [plans, subsRaw, groups, memos, runs, firstRun] = await Promise.all([
    core.sbSelectAll("task_plan?select=*,jira_issues!inner(*)&jira_issues.sync_state=eq.active&order=rank.asc"),
    core.sbSelectAll("jira_issues?select=key,parent_key,type_name,summary,status_name,status_category,assignee_name&kind=eq.subtask&sync_state=eq.active&order=key.asc"),
    core.sbSelectAll("task_groups?select=*&archived_at=is.null&order=created_at.asc"),
    core.sbSelectAll("task_memos?select=*&order=created_at.asc"),
    core.sbSelect("sync_runs?select=*&order=started_at.desc&limit=1"),
    core.sbSelect("sync_runs?select=finished_at&error=is.null&finished_at=not.is.null&order=started_at.asc&limit=1"),
  ]);
  const lastOk = await core.sbSelect("sync_runs?select=finished_at,mode&error=is.null&finished_at=not.is.null&order=started_at.desc&limit=1");
  const seedAt = firstRun[0] ? new Date(firstRun[0].finished_at).getTime() : 0;

  const memoBy = new Map();
  for (const m of memos) (memoBy.get(m.task_key) || memoBy.set(m.task_key, []).get(m.task_key)).push({ id: m.id, body: m.body, created_at: m.created_at });

  const tasks = [];
  const archive = [];
  const liveKeys = new Set();
  for (const p of plans) {
    const j = p.jira_issues;
    if (j.kind !== "task") continue;
    const { g, known } = core.taskGroup(j.status_name, j.status_category);
    const t = {
      key: j.key, title: j.summary, type: j.type_name, status: j.status_name, group: g, groupKnown: known,
      bar: core.BAR_OF_GROUP[g], owner: j.assignee_name || "미배정",
      created: j.created_at ? j.created_at.slice(0, 10) : "", started: j.start_date || "",
      due: j.due_date || "", finalDone: j.final_done_date || "", resolved: j.resolved_at ? j.resolved_at.slice(0, 10) : "",
      sprint: sprintText(j.sprints), sprints: sprintList(j.sprints), epicKey: j.epic_key || "", epicName: j.epic_name || "",
      inActiveSprint: Array.isArray(j.sprints) && j.sprints.some((s) => s.state === "active" && s.boardId === PNB_BOARD_ID),
      futureSprint: core.futureSprintOf(j.sprints),
      planStart: p.plan_start, planWeeks: p.plan_weeks, rank: Number(p.rank), starred: p.starred, groupId: p.group_id,
      isNew: !!seedAt && new Date(p.first_seen_at).getTime() > seedAt && Date.now() - new Date(p.first_seen_at).getTime() < 7 * 86400000,
      memos: memoBy.get(j.key) || [],
    };
    if (!p.archived_at) { tasks.push(t); liveKeys.add(t.key); }
    else if (p.archive_reason === "no_issue") archive.push({ key: t.key, title: t.title, archivedAt: p.archived_at, memos: t.memos });
  }
  archive.sort((a, b) => (a.archivedAt < b.archivedAt ? 1 : -1));

  const subtasks = subsRaw
    .filter((s) => liveKeys.has(s.parent_key))
    .map((s) => ({ key: s.key, parent: s.parent_key, type: s.type_name, title: s.summary, status: s.status_name, who: s.assignee_name || "미배정", col: core.subGroup(s.status_name, s.status_category) }));

  return {
    tasks, subtasks, archive,
    groups: groups.map((g) => ({ id: g.id, name: g.name, color: g.color, description: g.description || "", sortOrder: g.sort_order ?? null })),
    lastSync: lastOk[0] ? lastOk[0].finished_at : null,
    lastRun: runs[0] ? { at: runs[0].started_at, error: runs[0].error, finished: !!runs[0].finished_at } : null,
    jiraBase: "https://ajnetworks.atlassian.net/browse/",
  };
}

const KEY_RE = /^PNB-\d+$/;
const isMonday = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "") && new Date(d + "T00:00:00Z").getUTCDay() === 1;

async function liveTask(key) {
  if (!KEY_RE.test(key || "")) throw Object.assign(new Error("잘못된 작업 키"), { status: 400 });
  const rows = await core.sbSelect(`task_plan?select=task_key&task_key=eq.${key}`);
  if (!rows.length) throw Object.assign(new Error("툴에 없는 작업"), { status: 404 });
}

async function act(body) {
  const a = body.action;
  if (a === "sync") return { result: await core.runSync("manual") };
  if (a === "plan") {
    await liveTask(body.key);
    const weeks = Number(body.weeks);
    if (!isMonday(body.start) || !Number.isInteger(weeks) || weeks < 1 || weeks > 104) throw Object.assign(new Error("계획 주간 값 오류"), { status: 400 });
    await core.sbPatch(`task_plan?task_key=eq.${body.key}`, { plan_start: body.start, plan_weeks: weeks });
    return {};
  }
  if (a === "ranks") {
    // 그룹 순서 변경 등으로 여러 작업 순번을 한 번에 다시 매길 때
    const items = Array.isArray(body.items) ? body.items.slice(0, 1000) : [];
    for (const it of items) {
      if (!KEY_RE.test(it.key || "") || !Number.isFinite(Number(it.rank))) throw Object.assign(new Error("순번 값 오류"), { status: 400 });
    }
    for (let i = 0; i < items.length; i += 10) {
      await Promise.all(items.slice(i, i + 10).map((it) => core.sbPatch(`task_plan?task_key=eq.${it.key}`, { rank: Number(it.rank) })));
    }
    return { updated: items.length };
  }
  if (a === "rank") {
    await liveTask(body.key);
    const r = Number(body.rank);
    if (!Number.isFinite(r)) throw Object.assign(new Error("순번 값 오류"), { status: 400 });
    await core.sbPatch(`task_plan?task_key=eq.${body.key}`, { rank: r });
    return {};
  }
  if (a === "star") {
    await liveTask(body.key);
    await core.sbPatch(`task_plan?task_key=eq.${body.key}`, { starred: !!body.starred });
    return {};
  }
  if (a === "group") {
    await liveTask(body.key);
    await core.sbPatch(`task_plan?task_key=eq.${body.key}`, { group_id: body.groupId || null });
    return {};
  }
  if (a === "createGroup") {
    const name = String(body.name || "").trim().slice(0, 40);
    const color = /^#[0-9A-Fa-f]{6}$/.test(body.color || "") ? body.color : "#0E7490";
    if (!name) throw Object.assign(new Error("그룹 이름 없음"), { status: 400 });
    const [g] = await core.sbInsert("task_groups", { name, color }, true);
    if (body.key) { await liveTask(body.key); await core.sbPatch(`task_plan?task_key=eq.${body.key}`, { group_id: g.id }); }
    return { group: { id: g.id, name: g.name, color: g.color, description: "", sortOrder: null } };
  }
  if (a === "groupOrder") {
    // 그룹별 보기에서 그룹 순서를 끌어 바꿨을 때. 작업 순번(전체 순서)은 건드리지 않음
    const items = Array.isArray(body.items) ? body.items.slice(0, 200) : [];
    for (const it of items) {
      if (!/^[0-9a-f-]{36}$/i.test(it.id || "") || !Number.isFinite(Number(it.order))) throw Object.assign(new Error("그룹 순서 값 오류"), { status: 400 });
    }
    for (let i = 0; i < items.length; i += 10) {
      await Promise.all(items.slice(i, i + 10).map((it) => core.sbPatch(`task_groups?id=eq.${it.id}`, { sort_order: Number(it.order) })));
    }
    return {};
  }
  if (a === "updateGroup") {
    const id = String(body.id || "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw Object.assign(new Error("그룹 id 오류"), { status: 400 });
    const name = String(body.name || "").trim().slice(0, 40);
    if (!name) throw Object.assign(new Error("그룹 이름 없음"), { status: 400 });
    const description = String(body.description || "").trim().slice(0, 300) || null;
    await core.sbPatch(`task_groups?id=eq.${id}`, { name, description });
    return {};
  }
  if (a === "addMemo") {
    await liveTask(body.key);
    const text = String(body.body || "").trim().slice(0, 2000);
    if (!text) throw Object.assign(new Error("메모 내용 없음"), { status: 400 });
    const [m] = await core.sbInsert("task_memos", { task_key: body.key, body: text }, true);
    return { memo: { id: m.id, body: m.body, created_at: m.created_at } };
  }
  if (a === "deleteMemo") {
    if (!/^[0-9a-f-]{36}$/i.test(body.id || "")) throw Object.assign(new Error("메모 id 오류"), { status: 400 });
    await core.sb("DELETE", `task_memos?id=eq.${body.id}`, undefined, "return=minimal");
    return {};
  }
  throw Object.assign(new Error("알 수 없는 action"), { status: 400 });
}

exports.handler = async (event) => {
  try {
    const q = event.queryStringParameters || {};
    if (event.httpMethod === "GET" && q.type === "config") {
      return reply(200, { supabaseUrl: process.env.SUPABASE_URL, supabaseKey: process.env.SUPABASE_ANON_KEY });
    }

    const email = await authEmail(event);
    if (!email) return reply(401, { error: "로그인이 필요합니다" });
    if (!allowedEmails().includes(email)) return reply(403, { error: "접근 권한이 없는 계정입니다", email });

    if (event.httpMethod === "GET" && q.type === "board") return reply(200, await board());
    if (event.httpMethod === "POST") {
      let body;
      try { body = JSON.parse(event.body || "{}"); } catch { return reply(400, { error: "JSON 형식 오류" }); }
      return reply(200, { ok: true, ...(await act(body)) });
    }
    return reply(400, { error: "type=board 또는 POST 필요" });
  } catch (err) {
    return reply(err.status || 500, { error: String(err.message || err) });
  }
};
