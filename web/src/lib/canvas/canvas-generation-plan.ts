import { effectiveImageCount } from "@/lib/image-generation-log";
import { isUserModelValue, userModelIdOf } from "@/stores/use-user-model-store";

export type CanvasImageCandidate = { modelId: string; apiFormat?: string };

/**
 * 画布图片生成前的候选/数量解析。
 * - 用户模型只在这里解析一次候选：数量判断与实际提交复用同一份候选，子节点不再各自再查一次。
 * - 候选解析失败（接口临时异常会返回空数组）直接抛错停止生成，不能按旧协议的批量数量继续提交。
 * - 非用户模型（管理员渠道模式）按渠道协议算数量，模型就是自身。
 */
export async function resolveCanvasImagePlan(input: {
    model: string;
    requestedCount: number;
    channels?: Array<{ id: string; apiFormat?: string }>;
    resolveCandidates: (userModelId: string) => Promise<CanvasImageCandidate[]>;
}): Promise<{ models: string[]; count: number }> {
    if (isUserModelValue(input.model)) {
        const candidates = await input.resolveCandidates(userModelIdOf(input.model));
        if (!candidates.length) throw new Error("这个模型暂时没有可用渠道，请联系管理员");
        return {
            models: candidates.map((item) => item.modelId),
            count: effectiveImageCount(candidates[0]?.apiFormat, input.requestedCount),
        };
    }
    const apiFormat = input.channels?.find((channel) => input.model.startsWith(`${channel.id}::`))?.apiFormat;
    return { models: [input.model], count: effectiveImageCount(apiFormat, input.requestedCount) };
}
