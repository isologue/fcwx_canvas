import { NextRequest } from "next/server";

/*
 * 提示词配图交给 Go 提供（提示词库已迁到 Go）。
 *
 * 保留这个路径而不是让前端直接用 /go-api/...，是为了让提示词数据里的
 * coverUrl 与站点同源、与具体后端实现无关，以后换实现也不用改数据。
 */
const GO_ORIGIN = process.env.GO_API_ORIGIN?.trim() || "http://server:8380";

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
    const { id } = await context.params;
    const target = `${GO_ORIGIN.replace(/\/+$/, "")}/api/prompts/resources/${encodeURIComponent(id)}/content${request.nextUrl.search}`;
    const headers = new Headers();
    // 图片按登录态限定可见来源，会话 Cookie 必须原样转给 Go。
    const cookie = request.headers.get("cookie");
    if (cookie) headers.set("cookie", cookie);
    const ifNoneMatch = request.headers.get("if-none-match");
    if (ifNoneMatch) headers.set("if-none-match", ifNoneMatch);

    const response = await fetch(target, { headers, redirect: "manual" });
    const outHeaders = new Headers();
    for (const key of ["content-type", "cache-control", "etag", "content-length"]) {
        const value = response.headers.get(key);
        if (value) outHeaders.set(key, value);
    }
    return new Response(response.body, { status: response.status, headers: outHeaders });
}