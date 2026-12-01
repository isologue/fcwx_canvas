"use client";

import axios from "axios";
import { nanoid } from "nanoid";

/*
 * 生成请求的「未送达」兜底。
 *
 * 扣点在 Go 代理转发前就发生了。如果用户在创建任务阶段刷新 / 关页面 / 切网络，
 * 上游可能已经接了任务、渠道费用也扣了，但我们这边结果送不回去，用户会白扣一次点。
 *
 * 做法：给每个计费 POST 打一个 requestId，浏览器离开时用 sendBeacon 告诉服务端
 * 「这些请求没送达」，服务端核对还在「待送达」状态的扣点后退款。
 * 正常收到响应的会立即从待送达集合里移除，不会误退。
 */
const pending = new Map<string, AbortSignal | undefined>();
let installed = false;

export function installAiRequestGuard() {
    if (installed || typeof window === "undefined") return;
    installed = true;

    axios.interceptors.request.use((config) => {
        const url = String(config.url || "");
        const method = String(config.method || "get").toLowerCase();
        // 只跟踪走代理的 POST（创建生成任务）；轮询是 GET，不扣点也不用跟踪。
        if (method !== "post" || !url.includes("/ai-proxy")) return config;
        const requestId = nanoid();
        pending.set(requestId, config.signal as AbortSignal | undefined);
        config.headers.set("X-Canvas-Request-Id", requestId);
        (config as { __canvasRequestId?: string }).__canvasRequestId = requestId;
        return config;
    });

    axios.interceptors.response.use(
        (response) => {
            const requestId = (response.config as { __canvasRequestId?: string }).__canvasRequestId;
            // 把 requestId 挂到响应体上，业务层据此在任务失败时结算退款。
            if (requestId && response.data && typeof response.data === "object") {
                try {
                    (response.data as Record<string, unknown>).__canvasChargeRequestId = requestId;
                } catch {
                    // ignore
                }
            }
            // BYOK 标记：后端用用户自己的 MOAI key 转发时会带这个响应头。
            const byokHeader = typeof response.headers?.get === "function" ? response.headers.get("x-canvas-byok") : response.headers?.["x-canvas-byok"];
            if (response.data && typeof response.data === "object" && String(byokHeader || "") === "1") {
                try {
                    (response.data as Record<string, unknown>).__canvasByok = true;
                } catch {
                    // ignore
                }
            }
            release(requestId);
            return response;
        },
        (error) => {
            release((error?.config as { __canvasRequestId?: string } | undefined)?.__canvasRequestId);
            throw error;
        },
    );

    /*
     * 刷新 / 关页面时，还没收到响应的创建请求按「已消费」处理，不退款：
     * 请求已经发给上游了，只是我们不知道结果，不能假设用户没消耗。
     */
    const flush = () => {
        for (const requestId of pending.keys()) {
            try {
                navigator.sendBeacon("/go-api/generation/settle", new Blob([JSON.stringify({ requestId, outcome: "success", reason: "页面离开，按已消费处理" })], { type: "application/json" }));
            } catch {
                // ignore
            }
        }
        pending.clear();
    };
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);
}

function release(requestId?: string) {
    if (requestId) pending.delete(requestId);
}

/** 从响应体（或 axios 响应对象）里取这次扣点对应的 requestId。 */
export function chargeRequestIdOf(value: unknown): string {
    if (!value || typeof value !== "object") return "";
    const direct = (value as Record<string, unknown>).__canvasChargeRequestId;
    if (typeof direct === "string" && direct) return direct;
    const config = (value as { config?: { __canvasRequestId?: string } }).config;
    return config?.__canvasRequestId || "";
}

/** 结算一次生成：任务最终失败时退款，成功时清掉服务端登记。 */
export async function settleGenerationCharge(requestId: string, outcome: "success" | "failed", reason?: string): Promise<void> {
    if (!requestId) return;
    release(requestId);
    try {
        await axios.post("/go-api/generation/settle", { requestId, outcome, reason: reason || "" });
    } catch {
        // 结算失败不影响主流程；服务端登记会在一小时后自动过期。
    }
}

/**
 * 用户主动停止生成：把指定请求的扣点标记为已消费（按规则取消不退点）。
 * 传 signals 时只处理这些请求对应的在途创建请求，避免 A 画布停止时把 B 的扣点也一起消费。
 * 不传 signals 时保持旧行为（处理全部在途请求）。
 */
export function consumePendingGenerationCharges(reason = "用户取消生成", signals?: AbortSignal | AbortSignal[]): void {
    const scope = signals ? new Set(Array.isArray(signals) ? signals : [signals]) : null;
    const ids = [...pending.keys()].filter((requestId) => {
        if (!scope) return true;
        const signal = pending.get(requestId);
        return Boolean(signal && scope.has(signal));
    });
    for (const requestId of ids) pending.delete(requestId);
    for (const requestId of ids) void settleGenerationCharge(requestId, "success", reason);
}