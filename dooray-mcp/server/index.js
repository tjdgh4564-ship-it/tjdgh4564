#!/usr/bin/env node
// 두레이(Dooray) 업무·캘린더 MCP 서버
// 토큰은 환경 변수 DOORAY_API_TOKEN 으로 받는다 (데스크톱 앱 설치 화면에서 입력).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const TOKEN = (process.env.DOORAY_API_TOKEN || "").trim();
const BASE_URL = (process.env.DOORAY_API_BASE_URL || "https://api.dooray.com")
  .trim()
  .replace(/\/+$/, "");

// ---------- 두레이 API 호출 ----------
async function dooray(method, path, { query, body } = {}) {
  if (!TOKEN) {
    throw new Error(
      "두레이 API 토큰이 설정되지 않았습니다. Claude 설정 → 확장 프로그램 → 두레이에서 토큰을 입력하세요."
    );
  }
  const url = new URL(BASE_URL + path);
  for (const [k, v] of Object.entries(query || {})) {
    if (v === undefined || v === null || v === "") continue;
    url.searchParams.set(k, Array.isArray(v) ? v.join(",") : String(v));
  }
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `dooray-api ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`두레이 응답을 읽지 못했습니다 (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  const header = data.header || {};
  if (!res.ok || header.isSuccessful === false) {
    const hint =
      res.status === 401 || res.status === 403
        ? " (토큰이 틀렸거나 만료됐을 수 있습니다)"
        : "";
    throw new Error(
      `두레이 오류 HTTP ${res.status}${hint}: ${header.resultMessage || text.slice(0, 300)}`
    );
  }
  return data;
}

let myMemberIdCache;
async function myMemberId() {
  if (!myMemberIdCache) {
    const r = await dooray("GET", "/common/v1/members/me");
    myMemberIdCache = r.result?.id;
  }
  return myMemberIdCache;
}

const toUsers = (ids = []) =>
  ids.map((id) => ({ type: "member", member: { organizationMemberId: id } }));

// ---------- 도구 정의 ----------
const tools = [
  {
    name: "dooray_me",
    description: "내 두레이 계정 정보(이름, 멤버 ID 등)를 조회한다.",
    inputSchema: { type: "object", properties: {} },
    run: async () => (await dooray("GET", "/common/v1/members/me")).result,
  },
  {
    name: "dooray_list_projects",
    description: "내가 속한 두레이 프로젝트 목록을 조회한다. 업무를 다루기 전에 프로젝트 ID를 찾을 때 쓴다.",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", description: "페이지 번호(0부터)", default: 0 },
        size: { type: "integer", description: "한 페이지 개수(최대 100)", default: 100 },
      },
    },
    run: async ({ page = 0, size = 100 }) => {
      const r = await dooray("GET", "/project/v1/projects", {
        query: { member: "me", page, size },
      });
      return {
        totalCount: r.totalCount,
        projects: (r.result || []).map((p) => ({
          id: p.id,
          code: p.code,
          description: p.description,
          state: p.state,
          type: p.type,
        })),
      };
    },
  },
  {
    name: "dooray_list_tasks",
    description:
      "프로젝트의 업무 목록을 조회한다. 기본값은 나에게 할당된 진행 중 업무(등록·진행). 필터를 바꿔 전체 업무나 완료 업무도 볼 수 있다.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "프로젝트 ID (dooray_list_projects로 확인)" },
        assignedToMe: { type: "boolean", description: "나에게 할당된 업무만", default: true },
        workflowClasses: {
          type: "array",
          items: { type: "string", enum: ["backlog", "registered", "working", "closed"] },
          description: "업무 상태: backlog(대기), registered(할 일), working(진행), closed(완료)",
          default: ["registered", "working"],
        },
        subject: { type: "string", description: "제목 검색어" },
        page: { type: "integer", default: 0 },
        size: { type: "integer", default: 30 },
      },
      required: ["projectId"],
    },
    run: async ({
      projectId,
      assignedToMe = true,
      workflowClasses = ["registered", "working"],
      subject,
      page = 0,
      size = 30,
    }) => {
      const r = await dooray("GET", `/project/v1/projects/${encodeURIComponent(projectId)}/posts`, {
        query: {
          toMemberIds: assignedToMe ? await myMemberId() : undefined,
          postWorkflowClasses: workflowClasses,
          subjects: subject,
          page,
          size,
          order: "-createdAt",
        },
      });
      return {
        totalCount: r.totalCount,
        tasks: (r.result || []).map((t) => ({
          id: t.id,
          number: t.number,
          subject: t.subject,
          workflowClass: t.workflowClass,
          workflow: t.workflow?.name,
          priority: t.priority,
          dueDate: t.dueDate,
          createdAt: t.createdAt,
          assignees: (t.users?.to || []).map((u) => u.member?.name || u.member?.organizationMemberId),
        })),
      };
    },
  },
  {
    name: "dooray_get_task",
    description: "업무 하나의 상세 내용(본문, 담당자, 상태, 마감일)을 조회한다.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        taskId: { type: "string", description: "업무 ID (dooray_list_tasks 결과의 id)" },
      },
      required: ["projectId", "taskId"],
    },
    run: async ({ projectId, taskId }) =>
      (
        await dooray(
          "GET",
          `/project/v1/projects/${encodeURIComponent(projectId)}/posts/${encodeURIComponent(taskId)}`
        )
      ).result,
  },
  {
    name: "dooray_create_task",
    description:
      "프로젝트에 새 업무를 등록한다. 담당자를 지정하지 않으면 나에게 할당한다. 등록 전에 제목·내용·마감일을 사용자에게 확인받는다.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        subject: { type: "string", description: "업무 제목" },
        content: { type: "string", description: "업무 본문(마크다운)" },
        assigneeMemberIds: {
          type: "array",
          items: { type: "string" },
          description: "담당자 멤버 ID 목록. 비우면 나",
        },
        ccMemberIds: { type: "array", items: { type: "string" }, description: "참조자 멤버 ID 목록" },
        dueDate: { type: "string", description: "마감일시 ISO 8601 (예: 2026-12-31T18:00:00+09:00)" },
        priority: {
          type: "string",
          enum: ["highest", "high", "normal", "low", "lowest", "none"],
          default: "none",
        },
      },
      required: ["projectId", "subject"],
    },
    run: async ({ projectId, subject, content = "", assigneeMemberIds, ccMemberIds, dueDate, priority = "none" }) => {
      const to = assigneeMemberIds?.length ? assigneeMemberIds : [await myMemberId()];
      const body = {
        users: { to: toUsers(to), cc: toUsers(ccMemberIds) },
        subject,
        body: { mimeType: "text/x-markdown", content },
        priority,
      };
      if (dueDate) {
        body.dueDate = dueDate;
        body.dueDateFlag = true;
      }
      const r = await dooray("POST", `/project/v1/projects/${encodeURIComponent(projectId)}/posts`, { body });
      return { created: true, taskId: r.result?.id };
    },
  },
  {
    name: "dooray_add_task_comment",
    description: "업무에 댓글을 단다.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        taskId: { type: "string" },
        content: { type: "string", description: "댓글 내용(마크다운)" },
      },
      required: ["projectId", "taskId", "content"],
    },
    run: async ({ projectId, taskId, content }) => {
      const r = await dooray(
        "POST",
        `/project/v1/projects/${encodeURIComponent(projectId)}/posts/${encodeURIComponent(taskId)}/logs`,
        { body: { body: { mimeType: "text/x-markdown", content } } }
      );
      return { created: true, commentId: r.result?.id };
    },
  },
  {
    name: "dooray_list_workflows",
    description: "프로젝트의 업무 상태(워크플로) 목록을 조회한다. 업무 상태를 바꿀 때 workflowId를 찾는 데 쓴다.",
    inputSchema: {
      type: "object",
      properties: { projectId: { type: "string" } },
      required: ["projectId"],
    },
    run: async ({ projectId }) =>
      (await dooray("GET", `/project/v1/projects/${encodeURIComponent(projectId)}/workflows`)).result,
  },
  {
    name: "dooray_set_task_workflow",
    description: "업무 상태를 바꾼다(예: 진행 중, 완료). workflowId는 dooray_list_workflows로 찾는다.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        taskId: { type: "string" },
        workflowId: { type: "string" },
      },
      required: ["projectId", "taskId", "workflowId"],
    },
    run: async ({ projectId, taskId, workflowId }) => {
      await dooray(
        "PUT",
        `/project/v1/projects/${encodeURIComponent(projectId)}/posts/${encodeURIComponent(taskId)}/set-workflow`,
        { body: { workflowId } }
      );
      return { updated: true };
    },
  },
  {
    name: "dooray_list_calendars",
    description: "내가 볼 수 있는 두레이 캘린더 목록을 조회한다.",
    inputSchema: { type: "object", properties: {} },
    run: async () =>
      ((await dooray("GET", "/calendar/v1/calendars")).result || []).map((c) => ({
        id: c.id,
        name: c.name,
        type: c.type,
      })),
  },
  {
    name: "dooray_list_events",
    description: "기간 안의 일정을 조회한다. 캘린더를 지정하지 않으면 모든 캘린더에서 찾는다.",
    inputSchema: {
      type: "object",
      properties: {
        timeMin: { type: "string", description: "시작 일시 ISO 8601 (예: 2026-12-08T00:00:00+09:00)" },
        timeMax: { type: "string", description: "끝 일시 ISO 8601 (예: 2026-12-15T00:00:00+09:00)" },
        calendarIds: { type: "array", items: { type: "string" }, description: "캘린더 ID 목록(선택)" },
      },
      required: ["timeMin", "timeMax"],
    },
    run: async ({ timeMin, timeMax, calendarIds }) => {
      const r = await dooray("GET", "/calendar/v1/calendars/*/events", {
        query: { timeMin, timeMax, calendars: calendarIds },
      });
      return (r.result || []).map((e) => ({
        id: e.id,
        calendarId: e.calendar?.id,
        calendar: e.calendar?.name,
        subject: e.subject,
        startedAt: e.startedAt,
        endedAt: e.endedAt,
        wholeDayFlag: e.wholeDayFlag,
        location: e.location,
      }));
    },
  },
  {
    name: "dooray_create_event",
    description: "캘린더에 새 일정을 등록한다. 등록 전에 날짜·시간·제목을 사용자에게 확인받는다.",
    inputSchema: {
      type: "object",
      properties: {
        calendarId: { type: "string", description: "캘린더 ID (dooray_list_calendars로 확인)" },
        subject: { type: "string" },
        startedAt: { type: "string", description: "시작 ISO 8601 (예: 2026-12-10T14:00:00+09:00)" },
        endedAt: { type: "string", description: "끝 ISO 8601" },
        wholeDayFlag: { type: "boolean", description: "종일 일정 여부", default: false },
        location: { type: "string" },
        content: { type: "string", description: "일정 설명" },
        attendeeMemberIds: { type: "array", items: { type: "string" }, description: "참석자 멤버 ID 목록" },
      },
      required: ["calendarId", "subject", "startedAt", "endedAt"],
    },
    run: async ({ calendarId, subject, startedAt, endedAt, wholeDayFlag = false, location, content = "", attendeeMemberIds }) => {
      const r = await dooray("POST", `/calendar/v1/calendars/${encodeURIComponent(calendarId)}/events`, {
        body: {
          users: { to: toUsers(attendeeMemberIds), cc: [] },
          subject,
          body: { mimeType: "text/html", content },
          startedAt,
          endedAt,
          wholeDayFlag,
          location,
        },
      });
      return { created: true, eventId: r.result?.id };
    },
  },
];

// ---------- MCP 서버 ----------
const server = new Server(
  { name: "dooray", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const tool = tools.find((t) => t.name === req.params.name);
  if (!tool) {
    return { isError: true, content: [{ type: "text", text: `알 수 없는 도구: ${req.params.name}` }] };
  }
  try {
    const result = await tool.run(req.params.arguments || {});
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    return { isError: true, content: [{ type: "text", text: String(err?.message || err) }] };
  }
});

await server.connect(new StdioServerTransport());
