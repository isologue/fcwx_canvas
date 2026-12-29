import { NextRequest } from "next/server";
import { Agent } from "undici";

/*
 * 这里只做一件事：把 AI 请求原样转给 Go 服务端代理（/api/ai-proxy）。
 *
 * 之所以要走中转而不是浏览器直连 Go，是因为会话 Cookie 挂在 Next 这一侧，
 * 由服务端转发可以保证 Go 能读到登录态，同时浏览器永远拿不到真实密钥。
 */
const GO_ORIGIN = process.env.GO_API_ORIGIN?.trim() || "http://server:8380";

// Next 默认 fetch 的 undici headersTimeout 是 300 秒；同步生图/视频可能超过 5 分钟，
// 这里单独放宽代理转发超时，最多等待 10 分钟，不能让它先于前端超时返回 500。
const proxyDispatcher = new Agent({
    headersTimeout: 10 * 60_000,
    bodyTimeout: 0,
    connectTimeout: 60_000,
});

export async function GET(request: NextRequest) {
    return forward(request);
}
export async function POST(request: NextRequest) {
    return forward(request);
}
export async function PUT(request: NextRequest) {
    return forward(request);
}
export async function DELETE(request: NextRequest) {
    return forward(request);
}
export async function PATCH(request: NextRequest) {
    return forward(request);
}

async function forward(request: NextRequest) {
    const target = `${GO_ORIGIN.replace(/\/+$/, "")}/api/ai-proxy${request.nextUrl.search}`;
    const headers = new Headers(request.headers);
    // host 会被 undici 按目标地址重写，显式删掉避免上游困惑。
    headers.delete("host");
    headers.delete("content-length");

    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const response = await fetch(target, {
        method: request.method,
        headers,
        body: hasBody ? await request.arrayBuffer() : undefined,
        // 文本模型是 SSE 流，必须逐块透传，不能整体缓冲。
        duplex: hasBody ? "half" : undefined,
        redirect: "manual",
        dispatcher: proxyDispatcher,
    } as RequestInit & { dispatcher: Agent });

    const outHeaders = new Headers();
    // 只透传业务相关的响应头，避免把 hop-by-hop 头再抛给浏览器。
    for (const key of ["content-type", "cache-control", "x-request-id", "content-length", "x-canvas-byok", "x-canvas-relay-group", "x-canvas-platform-charged"]) {
        const value = response.headers.get(key);
        if (value) outHeaders.set(key, value);
    }
    return new Response(response.body, { status: response.status, headers: outHeaders });
}
