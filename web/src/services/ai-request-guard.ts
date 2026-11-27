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
const pending = new Set<string>();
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
        pending.add(requestId);
        config.headers.set("X-Canvas-Request-Id", requestId);
        (config as { __canvasRequestId?: string }).__canvasRequestId = requestId;
        return config;
    });

    axios.interceptors.response.use(
        (response) => {
            release((response.config as { __canvasRequestId?: string }).__canvasRequestId);
            return response;
        },
        (error) => {
            release((error?.config as { __canvasRequestId?: string } | undefined)?.__canvasRequestId);
            throw error;
        },
    );

    // 刷新 / 关页面时把还没收到响应的请求告诉服务端，由服务端退款。
    const flush = () => {
        for (const requestId of pending) {
            try {
                navigator.sendBeacon("/go-api/generation/abandon", new Blob([JSON.stringify({ requestId })], { type: "application/json" }));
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
