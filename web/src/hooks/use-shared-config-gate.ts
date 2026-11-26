"use client";

import { App } from "antd";

import { useUserStore } from "@/stores/use-user-store";

/**
 * 需要「先配置才能继续」时的统一提示。
 *
 * 偏好设置入口已经从用户侧移除：渠道和默认模型由管理员维护，用户只需要选模型。
 * 所以这里不再弹配置面板，而是提示去该去的地方。
 */
export function useSharedConfigGate() {
    const { message } = App.useApp();
    const isAdmin = useUserStore((state) => state.user?.role === "admin");

    return (_shouldPromptContinue = false) => {
        message.warning(isAdmin ? "当前没有可用的模型，请到「管理 → 默认配置」检查渠道和模型。" : "当前没有可用的模型，请联系管理员配置。");
    };
}
