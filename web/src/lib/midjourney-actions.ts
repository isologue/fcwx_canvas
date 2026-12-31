import type { ImageGenerationLogItem, MidjourneyActionSource } from "@/types/image-generation";

/**
 * Midjourney Proxy 动作按钮的中文说明。
 *
 * 按钮来自上游响应里的 `buttons`（不同中转返回的集合不一样：有的只有 U1–U4 / V1–V4，
 * midjourney-proxy-plus 会多返回 Vary / Zoom / Pan / Animate 等），这里按 customId 识别语义，
 * 给界面上的按钮加悬停说明；识别不了时退回按钮自带的 label。
 *
 * `supported` 表示当前链路能否真的执行：需要弹窗补参数（局部重绘 / 自定义扩图）或返回视频（Animate）
 * 的动作暂不支持，界面上置灰并说明原因。
 */
export type MidjourneyActionHint = {
    title: string;
    description: string;
    supported: boolean;
};

const DIRECTION_TEXT: Record<string, { title: string; direction: string }> = {
    left: { title: "向左平移", direction: "左" },
    right: { title: "向右平移", direction: "右" },
    up: { title: "向上平移", direction: "上" },
    down: { title: "向下平移", direction: "下" },
};

function indexAfter(customId: string, marker: string): string {
    const match = new RegExp(`${marker}::(\\d+)`).exec(customId);
    return match ? match[1] : "";
}

/** 根据 customId / label 生成按钮的中文说明。 */
export function describeMidjourneyAction(customId: string, label?: string, operation?: string): MidjourneyActionHint {
    const id = (customId || "").toLowerCase();
    const text = (label || "").trim();

    if (operation === "upscale_4k" || /(?:^|::)upscale_4k(?:::|$)/.test(id)) {
        return { title: "4K 放大", description: "对选中的单张图执行 4K 放大，单独计费", supported: true };
    }
    if (operation === "enhance" || /(?:^|::)enhance(?:::|$)/.test(id)) {
        return { title: "草稿增强", description: "将草稿预览增强为正式结果，需配置增强价格", supported: true };
    }
    if (operation === "inpaint") {
        return { title: "局部重绘", description: "需要蒙版参数，暂不支持此按钮", supported: false };
    }
    if (operation === "upsample") {
        const index = indexAfter(id, "upsample");
        return { title: index ? `U${index} 选图` : "选图", description: "从原结果生成独立单图任务，不会直接放大到 4K", supported: true };
    }
    if (id.includes("upsample")) {
        const index = indexAfter(id, "upsample");
        const title = index ? `U${index} 放大` : "放大（Upscale）";
        return { title, description: index ? `把第 ${index} 张图放大成单张高清图` : "把选中的图放大成单张高清图", supported: true };
    }
    if (id.includes("reroll")) {
        return { title: "重抽（Reroll）", description: "保持当前提示词和参数不变，重新生成一组新图", supported: true };
    }
    if (id.includes("low_variation")) {
        return { title: "轻微变体（Vary Subtle）", description: "在当前图上做轻微变化：整体构图、色调和主体基本保留", supported: true };
    }
    if (id.includes("high_variation")) {
        return { title: "强变体（Vary Strong）", description: "在当前图上做强变化：构图、姿态或场景会有明显改动", supported: true };
    }
    if (id.includes("variation")) {
        const index = indexAfter(id, "variation");
        const title = index ? `V${index} 变体` : "变体（Variation）";
        return { title, description: index ? `以第 ${index} 张图为基础，重新生成一组 4 张变体` : "以选中的图为基础重新生成一组变体", supported: true };
    }
    if (id.includes("inpaint")) {
        return {
            title: "局部重绘（Vary Region）",
            description: "需要先在画面上框选要修改的区域再提交参数；当前版本暂不支持局部重绘，按钮已禁用",
            supported: false,
        };
    }
    if (id.includes("customzoom")) {
        return {
            title: "自定义扩图（Custom Zoom）",
            description: "需要弹窗填写扩图比例和补充提示词；当前版本暂不支持自定义扩图，按钮已禁用",
            supported: false,
        };
    }
    if (id.includes("outpaint")) {
        const title = text || "扩图（Zoom Out）";
        return { title, description: "以当前画面为中心向外扩展，补出四周画面外的内容，输出一张更大的图", supported: true };
    }
    for (const [key, value] of Object.entries(DIRECTION_TEXT)) {
        if (id.includes(`pan_${key}`)) {
            return { title: value.title, description: `把画面向${value.direction}延伸，补出${value.direction}侧画面外的内容，输出一张更大的图`, supported: true };
        }
    }
    if (id.includes("animate")) {
        const high = id.includes("high");
        return {
            title: high ? "生成动画（Animate High motion）" : "生成动画（Animate Low motion）",
            description: "把当前图生成一段短视频；当前版本暂不支持视频结果，按钮已禁用",
            supported: false,
        };
    }
    return { title: text || "Midjourney 动作", description: "按上游指令执行 Midjourney 动作", supported: true };
}

/** 悬停提示文案：标题 + 说明。 */
export function midjourneyActionTooltip(customId: string, label?: string): string {
    const hint = describeMidjourneyAction(customId, label);
    return `${hint.title}：${hint.description}`;
}

/**
 * 画布失败节点的「重试」是否应按原 MJ 动作重新提交。
 * 只有节点确实由某个动作产生（记录了 mjAction）且仍保留源任务 mj.taskId 时才走动作重试；
 * 普通图片节点、换图/裁剪后的节点都返回 null，按原配置重新生成。
 */
export function midjourneyActionRetry(metadata?: { mjAction?: MidjourneyActionSource; mj?: { taskId?: string } }): MidjourneyActionSource | null {
    const action = metadata?.mjAction;
    if (!action || !metadata?.mj?.taskId) return null;
    return action;
}

type MidjourneyButtonLike = { customId: string; label?: string; operation?: string };

function isMidjourneyReroll(button: MidjourneyButtonLike): boolean {
    if ((button.operation || "").toLowerCase() === "reroll") return true;
    return (button.customId || "").toLowerCase().includes("reroll");
}

/**
 * 取动作按钮对应的图序号（1 起）：优先按钮标签 U1–U4 / V1–V4，其次 customId 里的 `::N::`
 * （如 MJ::JOB::upsample::2::hash、MJ::JOB::pan_left::1::hash、MJ::JOB::upscale_hd::1::hash）。
 * 没有序号说明是整组动作（重抽、Vary Strong/Subtle 等），返回 null。
 */
export function midjourneyButtonSlot(button: MidjourneyButtonLike): number | null {
    if (isMidjourneyReroll(button)) return null;
    const labelMatch = /^[UV](\d+)$/i.exec((button.label || "").trim());
    if (labelMatch) return Number(labelMatch[1]);
    const id = (button.customId || "").toLowerCase();
    const customMatch = /::(\d+)(?:::|\b)/.exec(id);
    if (customMatch) return Number(customMatch[1]);
    return null;
}

/**
 * 把一组动作按钮按当前图拆分：
 * - 属于当前图（U2/V2、单图上的 Creative/平移/外扩等）放 imageButtons，展示在这张图下方；
 * - 整组动作（重抽、无法定位到具体图的按钮）放 globalButtons；
 * - 属于其它图的按钮不显示在 current 图下方。
 * 旧记录没有 mjSlot/mjTotal 时无法判断，全部按原样放 globalButtons。
 */
export function splitMidjourneyActionButtons<T extends MidjourneyButtonLike>(
    buttons: T[] | undefined,
    slot?: number,
    total?: number,
): { imageButtons: T[]; globalButtons: T[] } {
    const list = buttons || [];
    if (!slot || !total || slot < 1 || total < 1) return { imageButtons: [], globalButtons: list };
    const imageButtons: T[] = [];
    const globalButtons: T[] = [];
    for (const button of list) {
        if (isMidjourneyReroll(button)) {
            globalButtons.push(button);
            continue;
        }
        if (total === 1) {
            imageButtons.push(button);
            continue;
        }
        const index = midjourneyButtonSlot(button);
        if (index !== null && index >= 1 && index <= total) {
            if (index === slot) imageButtons.push(button);
            continue;
        }
        globalButtons.push(button);
    }
    return { imageButtons, globalButtons };
}

/**
 * 兼容旧记录：历史 MJ 结果只有主条目带 mj 按钮、其余候选图是普通条目，没有 mjSlot/mjTotal。
 * 展示前按「主条目 + 紧随其后的无 mj 图片条目」补出分组序号（按钮能看出至少 4 张时），
 * 这样旧记录也能把 U1/V1、U2/V2 分到对应图下方；只用于展示，不修改持久化记录。
 */
export function hydrateMidjourneyResultGroups(items: ImageGenerationLogItem[]): ImageGenerationLogItem[] {
    let changed = false;
    const out = [...items];
    for (let i = 0; i < out.length; i += 1) {
        const item = out[i];
        if (!item.mj || item.mjSlot || item.mjTotal) continue;
        let maxSlot = 0;
        for (const button of item.mj.buttons || []) {
            const index = midjourneyButtonSlot(button);
            if (index && index > maxSlot) maxSlot = index;
        }
        if (maxSlot < 2) continue;
        // 同组候选图紧跟在主条目后面，遇到下一条带 mj / mjAction 的结果即结束。
        const followers: number[] = [];
        for (let j = i + 1; j < out.length && followers.length < maxSlot - 1; j += 1) {
            const next = out[j];
            if (next.mj || next.mjAction || next.status !== "success" || !next.image) break;
            followers.push(j);
        }
        if (!followers.length) continue;
        const total = 1 + followers.length;
        out[i] = { ...item, mjSlot: 1, mjTotal: total };
        followers.forEach((index, offset) => {
            out[index] = { ...out[index], mj: item.mj, mjSlot: offset + 2, mjTotal: total };
        });
        changed = true;
    }
    return changed ? out : items;
}

/** 是否存在可切换「四宫格」展示的分组（主条目带 mjGrid 且分组多图）。 */
export function midjourneyGridAvailable(items: ImageGenerationLogItem[]): boolean {
    return items.some((item) => Boolean(item.mjGrid) && (item.mjTotal || 0) > 1);
}

/**
 * 「四宫格」展示：把有多张图且有 mjGrid 的 MJ 分组折叠成一条（图片换成四宫格原图），
 * 动作按钮仍用原按钮列表（整组 U1–U4 / V1–V4 都显示在四宫格下方）。
 * 没有 mjGrid 的旧记录保持分图；其它结果原样保留。
 */
export function collapseMidjourneyGridItems(items: ImageGenerationLogItem[]): ImageGenerationLogItem[] {
    const consumed = new Set<number>();
    const out: ImageGenerationLogItem[] = [];
    for (let i = 0; i < items.length; i += 1) {
        if (consumed.has(i)) continue;
        const item = items[i];
        const taskId = item.mj?.taskId;
        const total = item.mjTotal || 0;
        if (!taskId || total < 2) {
            out.push(item);
            continue;
        }
        const groupIndexes: number[] = [];
        for (let j = 0; j < items.length; j += 1) {
            const entry = items[j];
            if (entry.mj?.taskId === taskId && entry.mjTotal === total) groupIndexes.push(j);
        }
        if (groupIndexes.length <= 1) {
            out.push(item);
            continue;
        }
        groupIndexes.forEach((index) => consumed.add(index));
        const group = groupIndexes.map((index) => items[index]);
        const main = group.find((entry) => entry.mjSlot === 1) || group[0];
        if (!main.mjGrid) {
            out.push(...group);
            continue;
        }
        out.push({ ...main, image: main.mjGrid, mjSlot: undefined, mjTotal: undefined, mjGrid: undefined });
    }
    return out;
}

export type MidjourneyPromptMeta = {
    version?: string;
    ratio?: string;
    hd?: boolean;
    quality?: string;
    thinking?: boolean;
    draft?: boolean;
};

/**
 * 从 Midjourney 最终提示词里解析结果展示参数。
 * 通用配置里的 quality / resolution / size 不会发给 MJ，结果下方不能拿它们当画质/比例展示。
 */
export function parseMidjourneyPromptMeta(prompt: string): MidjourneyPromptMeta {
    const text = prompt || "";
    const versionMatch = /(?:^|\s)--(?:v|version)(?:\s+|=)(\S+)/i.exec(text);
    const nijiMatch = /(?:^|\s)--niji(?:\s+|=)(\S+)/i.exec(text);
    const arMatch = /(?:^|\s)--ar(?:\s+|=)(\S+)/i.exec(text);
    const qMatch = /(?:^|\s)--q(?:\s+|=)(\S+)/i.exec(text);
    return {
        version: nijiMatch ? `Niji ${nijiMatch[1]}` : versionMatch ? `V${versionMatch[1]}` : undefined,
        ratio: arMatch?.[1],
        hd: /(?:^|\s)--hd(?:\s|$)/i.test(text),
        quality: qMatch?.[1],
        ...(/(?:^|\s)--thinking(?=\s|$)/i.test(text) && !/(?:^|\s)--thinking(?:\s+|=)0(?=\s|$)/i.test(text) ? { thinking: true } : {}),
        ...(/(?:^|\s)--draft(?=\s|$)/i.test(text) ? { draft: true } : {}),
    };
}

/** 结果下方那行小字（Midjourney 版）：模型 · 版本 · 比例 · HD · 质量 · Fast · MOAI 余额。 */
export function midjourneyResultMetaParts(meta: { model?: string; prompt?: string; byok?: boolean; midjourneyMode?: "relax" | "fast" }): string[] {
    const model = meta.model ? meta.model.split("::").pop() || "" : "";
    const parsed = parseMidjourneyPromptMeta(meta.prompt || "");
    return [
        model,
        parsed.version,
        parsed.ratio,
        parsed.hd ? "HD" : "",
        parsed.thinking ? "思考" : "",
        parsed.draft ? "草稿" : "",
        parsed.quality ? `质量 ${parsed.quality}` : "",
        meta.midjourneyMode === "fast" ? "Fast" : "",
        meta.byok ? "MOAI 余额" : "",
    ].filter(Boolean) as string[];
}

/** Relax / Fast 切换按钮文案；Fast 展示用户模型倍率（整数省略小数）。 */
export function midjourneySpeedLabel(speed: "relax" | "fast", fastMultiplier = 2) {
    if (speed === "relax") return "Relax";
    const value = Number.isFinite(fastMultiplier) && fastMultiplier >= 1 ? fastMultiplier : 2;
    return `Fast ×${Number.isInteger(value) ? value : value.toFixed(2)}`;
}
