import axios from "axios";
import { useUploadStore } from "@/stores/use-upload-store";

import { jobAuthHeaders, runGenerationJob, type GenerationJobView, type MediaJobOptions } from "@/services/api/generation-jobs";
import { buildAiProxyUrl, buildApiUrl, proxyChannelId, proxyUserModelId, resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";
import type { EditableFileKind, EditableFileLog, EditableFileTask, StoredEditableFile } from "@/types/file-generation";

const CREATE_PATH: Record<EditableFileKind, string> = { ppt: "/ppt/generations", psd: "/psd/generations", svg: "/svg/generations" };

export function resolveFileRequestConfig(config: AiConfig, model: string) {
    const resolved = resolveModelRequestConfig(config, model);
    if (resolved.apiFormat !== "openai") throw new Error("文件生成目前要求 OpenAI 兼容渠道");
    if (!resolved.baseUrl.trim() || !resolved.apiKey.trim()) throw new Error("请先配置文件模型渠道和 API Key");
    return resolved;
}

/** 文件生成任务的请求体：旧直连路径与后端任务路径共用同一份结构。 */
function buildFileJobPayload(requestConfig: AiConfig, input: { prompt: string; clientTaskId: string; images: string[] }) {
    return {
        model: requestConfig.model,
        prompt: input.prompt,
        client_task_id: input.clientTaskId,
        base64_images: input.images,
    };
}

/**
 * 提交后端文件生成任务（新架构主入口）。
 *
 * 文件类任务的结果由服务端转存到本站存储，页面直接用 `generationJobItems(job)`
 * 拿到的 storageKey 下载，不需要再让前端二次导入。
 */
export async function requestFileJob(
    config: AiConfig,
    model: string,
    input: { kind: EditableFileKind; prompt: string; clientTaskId: string; images: string[] },
    options?: MediaJobOptions,
): Promise<{ job: GenerationJobView; result: unknown }> {
    const requestConfig = resolveFileRequestConfig(config, model);
    if (input.kind === "psd" && !input.images.length) throw new Error("PSD 生成至少需要一张参考图");
    const { job } = await runGenerationJob({
        kind: "file",
        model: requestConfig.model,
        url: buildApiUrl(requestConfig.baseUrl, CREATE_PATH[input.kind]),
        method: "POST",
        body: buildFileJobPayload(requestConfig, input),
        headers: jobAuthHeaders(requestConfig),
        // credentialId 让服务端注入托管密钥；userModelId 决定按哪个定价扣点。
        credentialId: proxyChannelId(requestConfig),
        userModelId: proxyUserModelId(config),
        pricingVersion: config.pricingVersion,
        // 仅用于调用日志；计费参数由服务端从请求体里自己解析。
        requestParams: { kind: input.kind, model: requestConfig.model, promptLength: input.prompt.length, imageCount: input.images.length },
        submitId: options?.submitId,
        logId: options?.logId,
        itemId: options?.itemId,
        taskCreatedAt: options?.taskCreatedAt,
        onBeforePost: options?.onBeforePost,
        signal: options?.signal,
        onProgress: options?.onProgress,
        onSubmitted: options?.onSubmitted,
        onPostStarted: options?.onPostStarted,
    });
    return { job, result: job.result };
}

/** 任务只返回上游地址时，按任务 id + 产物地址转存到本站存储。 */
export async function importEditableFileUrls(taskId: string, kind: EditableFileKind, primaryURL: string, zipURL?: string): Promise<{ primary?: StoredEditableFile; zip?: StoredEditableFile }> {
    const response = await axios.post<{ code: number; msg?: string; data?: { files?: { primary?: StoredEditableFile; zip?: StoredEditableFile } } }>(
        "/go-api/storage/editable-files/import-urls",
        { taskId, kind, primaryUrl: primaryURL, zipUrl: zipURL || "" },
    );
    const files = response.data?.data?.files;
    if (response.data?.code !== 0 || !files) throw new Error(response.data?.msg || "文件转存失败");
    return files;
}

export async function downloadEditableFile(config: AiConfig, model: string, fileUrl: string, filename: string, stored?: StoredEditableFile) {
    let downloadUrl: string;
    if (stored?.storageKey) {
        downloadUrl = `/go-api/storage/files/${encodeURIComponent(stored.storageKey)}`;
    } else {
        const base = new URL(resolveFileRequestConfig(config, model).baseUrl);
        const url = new URL(fileUrl, base);
        if (url.origin !== base.origin) throw new Error("上游文件链接与当前模型渠道域名不一致");
        downloadUrl = buildAiProxyUrl(url.toString(), proxyChannelId(resolveFileRequestConfig(config, model)));
    }
    const { start, update, setCollapsed } = useUploadStore.getState();
    const transferId = start(filename, "file", 0, "download");
    setCollapsed(false);
    try {
        update(transferId, { status: "downloading" });
        const response = await axios.get<Blob>(downloadUrl, {
            responseType: "blob",
            onDownloadProgress: ({ loaded, total }) => update(transferId, {
                receivedBytes: loaded, bytes: total || 0, totalKnown: Boolean(total),
                progress: total ? Math.min(100, Math.floor(loaded / total * 100)) : 0,
            }),
        });
        const blob = response.data;
        if (!blob.size) throw new Error("下载到的文件为空");
        if (/application\/json|text\/html/i.test(blob.type)) throw new Error("下载返回了错误页面，未保存文件");
        update(transferId, { status: "processing", progress: 100, bytes: blob.size, receivedBytes: blob.size, totalKnown: true });
        const { saveAs } = await import("file-saver");
        saveAs(blob, filename);
        update(transferId, { status: "success" });
    } catch (error) {
        const status = axios.isAxiosError(error) ? error.response?.status : undefined;
        const reason = status === 404 || status === 410 ? "文件已被清理或下载链接已失效" : error instanceof Error ? error.message : "文件下载失败";
        update(transferId, { status: "error", error: reason });
        throw new Error(reason);
    }
}
