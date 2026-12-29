import type { AiTextMessage } from "@/services/api/image";
import i18n from "@/i18n";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { videoReferenceLabel } from "@/lib/video-references";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import { CanvasNodeType, type CanvasGenerationMode, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import { getGenerationResourceNodes, getGroupResourceNodes } from "@/lib/canvas/canvas-resource-references";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import { referenceImagesError } from "@/lib/reference-image-limits";

/** 单节点、重试与组运行使用同一类型解析；配置节点以自身选中的能力为准。 */
export function canvasNodeGenerationMode(node?: CanvasNodeData): CanvasGenerationMode {
    if (node?.type === CanvasNodeType.Config) return node.metadata?.generationMode || "image";
    return (node && getNodeDefinition(node.type)?.useBuiltinPanel?.mode)
        || (node?.type === CanvasNodeType.Text ? "text" : node?.type === CanvasNodeType.Video ? "video" : node?.type === CanvasNodeType.Audio ? "audio" : "image");
}

/** 与编辑器保持一致，显式空值不被过期的生成提示词覆盖。 */
export function canvasNodePrompt(node?: CanvasNodeData): string {
    return node?.metadata?.composerContent ?? node?.metadata?.prompt ?? (node?.type === CanvasNodeType.Config ? "" : node?.metadata?.resolvedPrompt ?? "");
}

export type NodeGenerationContext = {
    prompt: string;
    referenceImages: ReferenceImage[];
    referenceVideos: ReferenceVideo[];
    referenceAudios: ReferenceAudio[];
    textCount: number;
    imageCount: number;
    videoCount: number;
    audioCount: number;
};

/** 三个手动生成入口按实际组装的输入判断，文本/音频不能只靠媒体。 */
export function hasNodeGenerationInput(mode: CanvasGenerationMode, context: Pick<NodeGenerationContext, "prompt" | "referenceImages" | "referenceVideos" | "referenceAudios">) {
    return Boolean(context.prompt.trim()) || (mode === "image" ? context.referenceImages.length > 0 : mode === "video" ? Boolean(context.referenceImages.length || context.referenceVideos.length || context.referenceAudios.length) : false);
}

export async function restoreNodeGenerationContext(prompt: string, references: { images: string[]; videos: string[]; audios: string[] }) {
    const { resolveMediaUrl } = await import("@/services/file-storage");
    const isUrl = (value: string) => /^https?:\/\//i.test(value) || value.startsWith("/go-api/storage/files/");
    const referenceImages = references.images.map((value, index) => ({ id: `retry-image-${index}`, name: `reference-${index + 1}.png`, type: "image/png", storageKey: isUrl(value) ? undefined : value, dataUrl: isUrl(value) ? value : "" }));
    const referenceVideos = await Promise.all(references.videos.map(async (value, index) => {
        const storageKey = isUrl(value) ? undefined : value;
        return { id: `retry-video-${index}`, name: `reference-${index + 1}.mp4`, type: "video/mp4", storageKey, url: await resolveMediaUrl(storageKey, storageKey ? "" : value) };
    }));
    const referenceAudios = await Promise.all(references.audios.map(async (value, index) => {
        const storageKey = isUrl(value) ? undefined : value;
        return { id: `retry-audio-${index}`, name: `reference-${index + 1}.mp3`, type: "audio/mpeg", storageKey, url: await resolveMediaUrl(storageKey, storageKey ? "" : value) };
    }));
    return { prompt, referenceImages, referenceVideos, referenceAudios, textCount: 0, imageCount: referenceImages.length, videoCount: referenceVideos.length, audioCount: referenceAudios.length };
}

export type CanvasImageReferencePlan = {
    referenceImages: ReferenceImage[];
    hasConnectedReferenceImages: boolean;
    writeBackToImageNode: boolean;
    usesSourceReference: boolean;
};

/**
 * 画布图片本次究竟拿哪些图作参考。实际提交与各面板价格预估必须共用这一份选择逻辑：
 * - 有连入参考图时优先用上游参考图，不把节点上一次结果图再当参考；
 * - 默认覆盖已有生成结果（writeBack + generationType）时排除旧结果，按文生图处理；
 * - 上传图/保留为参考的旧图才把节点自身内容当作唯一参考图。
 */
export function resolveCanvasImageReferences(input: {
    sourceNode: CanvasNodeData | undefined;
    connectedReferenceImages: ReferenceImage[];
    nodeRegenerateBehavior?: string;
}): CanvasImageReferencePlan {
    const sourceNode = input.sourceNode;
    const isImageNode = sourceNode?.type === CanvasNodeType.Image;
    const hasConnectedReferenceImages = input.connectedReferenceImages.length > 0;
    const writeBackToImageNode = isImageNode && (!sourceNode?.metadata?.content || input.nodeRegenerateBehavior === "overwrite");
    const usesSourceReference = Boolean(isImageNode && sourceNode?.metadata?.content && !hasConnectedReferenceImages && (!writeBackToImageNode || !sourceNode.metadata.generationType));
    const sourceReference: ReferenceImage[] =
        usesSourceReference && sourceNode?.metadata?.content
            ? [
                  {
                      id: sourceNode.id,
                      name: `${sourceNode.title || sourceNode.id}.png`,
                      type: sourceNode.metadata.mimeType || "image/png",
                      dataUrl: sourceNode.metadata.content,
                      bytes: sourceNode.metadata.bytes,
                      storageKey: sourceNode.metadata.storageKey,
                  },
              ]
            : [];
    return {
        referenceImages: sourceReference.length ? sourceReference : input.connectedReferenceImages,
        hasConnectedReferenceImages,
        writeBackToImageNode,
        usesSourceReference: sourceReference.length > 0,
    };
}

/** 图片节点带着已恢复的参考图即可空提示词重试（请求构造会按协议补默认提示词）；其它情况仍要求重试提示词。 */
export function canRetryCanvasImageWithEmptyPrompt(input: { isImageNode: boolean; useReferenceImages: boolean; referenceImages: ReferenceImage[] }) {
    return input.isImageNode && input.useReferenceImages && input.referenceImages.length > 0;
}

type NodeGenerationResourceInput = {
    nodeId: string;
    type: "text" | "image" | "video" | "audio";
    title: string;
    text?: string;
    image?: ReferenceImage;
    video?: ReferenceVideo;
    audio?: ReferenceAudio;
};

type NodeGenerationGroupInput = {
    nodeId: string;
    type: "group";
    title: string;
    children: NodeGenerationResourceInput[];
};

export type NodeGenerationInput = NodeGenerationResourceInput | NodeGenerationGroupInput;

export function buildNodeGenerationContext(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], prompt: string): NodeGenerationContext {
    const inputs = buildNodeGenerationInputs(nodeId, nodes, connections, prompt);
    const sourceNode = nodes.find((node) => node.id === nodeId);
    if ((sourceNode?.type === CanvasNodeType.Config && Boolean(sourceNode.metadata?.composerContent?.trim())) || /@\[node:/.test(prompt)) {
        return withBuiltinImagePrompt(buildComposerGenerationContext(inputs, prompt), sourceNode);
    }

    const resourceInputs = flattenGenerationInputs(inputs);
    let textIndex = 0;
    const upstreamText = resourceInputs.flatMap((input) => (input.text ? [textBlock(generationLabel("text", textIndex++), input.text)] : [])).join("\n\n");
    const referenceImages = resourceInputs.map((input) => input.image).filter((image): image is ReferenceImage => Boolean(image));
    const referenceVideos = resourceInputs.map((input) => input.video).filter((video): video is ReferenceVideo => Boolean(video));
    const referenceAudios = resourceInputs.map((input) => input.audio).filter((audio): audio is ReferenceAudio => Boolean(audio));

    return withBuiltinImagePrompt({
        prompt: upstreamText ? `${prompt}\n\n${upstreamText}` : prompt,
        referenceImages,
        referenceVideos,
        referenceAudios,
        textCount: resourceInputs.filter((input) => input.type === "text").length,
        imageCount: referenceImages.length,
        videoCount: referenceVideos.length,
        audioCount: referenceAudios.length,
    }, sourceNode);
}

/** 插件前缀只在有效输入上附加；面板、组预检和提交共用最终文本。 */
function withBuiltinImagePrompt(context: NodeGenerationContext, node?: CanvasNodeData): NodeGenerationContext {
    const panel = node && getNodeDefinition(node.type)?.useBuiltinPanel;
    return panel?.writeBackToSelf && panel.mode === "image" && hasNodeGenerationInput("image", context)
        ? { ...context, prompt: (panel.promptPrefix || "") + context.prompt.trim() } : context;
}

function buildComposerGenerationContext(inputs: NodeGenerationInput[], prompt: string): NodeGenerationContext {
    const inputByNodeId = new Map(inputs.map((input) => [input.nodeId, input]));
    const selectedInputs: NodeGenerationResourceInput[] = [];
    const labelByNodeId = new Map<string, string>();
    const textBlocks: string[] = [];
    const counts = { image: 0, video: 0, audio: 0, text: 0 };
    let hasToken = false;
    let lastIndex = 0;
    let nextPrompt = "";

    for (const match of prompt.matchAll(/@\[node:([^\]]+)\]/g)) {
        if (match.index === undefined) continue;
        hasToken = true;
        nextPrompt += prompt.slice(lastIndex, match.index);
        const input = inputByNodeId.get(match[1]);
        if (input) {
            const labels = flattenGenerationInputs([input]).map((resource) => {
                let label = labelByNodeId.get(resource.nodeId);
                if (!label) {
                    label = generationLabel(resource.type, counts[resource.type]++);
                    labelByNodeId.set(resource.nodeId, label);
                    if (resource.type === "text") textBlocks.push(textBlock(label, resource.text || ""));
                    else selectedInputs.push(resource);
                }
                return resource.type === "text" ? `【${label}】` : label;
            });
            nextPrompt += labels.join("、");
        }
        lastIndex = match.index + match[0].length;
    }

    nextPrompt += prompt.slice(lastIndex);
    if (textBlocks.length) nextPrompt = `${nextPrompt.trim()}\n\n${textBlocks.join("\n\n")}`;
    const referenceImages = selectedInputs.map((input) => input.image).filter((image): image is ReferenceImage => Boolean(image));
    const referenceVideos = selectedInputs.map((input) => input.video).filter((video): video is ReferenceVideo => Boolean(video));
    const referenceAudios = selectedInputs.map((input) => input.audio).filter((audio): audio is ReferenceAudio => Boolean(audio));

    if (!hasToken) {
        // 未显式插入 @ 引用时，组装提示词仍应使用全部已连接资源。
        // 否则配置面板虽然显示了参考图，实际请求会把资源全部丢弃。
        const flattened = flattenGenerationInputs(inputs);
        const connectedInputs = flattened.filter((input) => input.type !== "text");
        const connectedText = flattened
            .map((input) => input.text)
            .filter(Boolean)
            .join("\n\n");
        const connectedImages = connectedInputs.map((input) => input.image).filter((image): image is ReferenceImage => Boolean(image));
        const connectedVideos = connectedInputs.map((input) => input.video).filter((video): video is ReferenceVideo => Boolean(video));
        const connectedAudios = connectedInputs.map((input) => input.audio).filter((audio): audio is ReferenceAudio => Boolean(audio));

        return {
            prompt: connectedText ? `${prompt}\n\n${connectedText}` : prompt,
            referenceImages: connectedImages,
            referenceVideos: connectedVideos,
            referenceAudios: connectedAudios,
            textCount: flattened.filter((input) => input.type === "text").length,
            imageCount: connectedImages.length,
            videoCount: connectedVideos.length,
            audioCount: connectedAudios.length,
        };
    }

    return {
        prompt: nextPrompt,
        referenceImages,
        referenceVideos,
        referenceAudios,
        textCount: counts.text,
        imageCount: referenceImages.length,
        videoCount: referenceVideos.length,
        audioCount: referenceAudios.length,
    };
}

export function buildNodeGenerationInputs(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], prompt = ""): NodeGenerationInput[] {
    return getGenerationResourceNodes(nodeId, nodes, connections, prompt).flatMap((node): NodeGenerationInput[] => {
        if (node.type === CanvasNodeType.Group) {
            const children = getGroupResourceNodes(node.id, nodes).flatMap(readNodeGenerationResource);
            return children.length ? [{ nodeId: node.id, type: "group", title: node.title, children }] : [];
        }
        return readNodeGenerationResource(node);
    });
}

function flattenGenerationInputs(inputs: NodeGenerationInput[]) {
    const resources = inputs.flatMap((input) => (input.type === "group" ? input.children : [input]));
    return [...new Map(resources.map((input) => [input.nodeId, input])).values()];
}

function readNodeGenerationResource(node: CanvasNodeData): NodeGenerationResourceInput[] {
    const image = readReferenceImage(node);
    if (image) return [{ nodeId: node.id, type: "image", title: node.title, image }];
    const video = readReferenceVideo(node);
    if (video) return [{ nodeId: node.id, type: "video", title: node.title, video }];
    const audio = readReferenceAudio(node);
    if (audio) return [{ nodeId: node.id, type: "audio", title: node.title, audio }];
    const resource = getNodeDefinition(node.type)?.resource?.(node);
    if (resource?.kind === "image" && resource.url) return [{ nodeId: node.id, type: "image", title: node.title, image: { id: node.id, name: `${node.title || node.id}.png`, type: node.metadata?.mimeType || "image/png", dataUrl: resource.url, storageKey: node.metadata?.storageKey } }];
    if (resource?.kind === "video" && resource.url) return [{ nodeId: node.id, type: "video", title: node.title, video: { id: node.id, name: `${node.title || node.id}.mp4`, type: node.metadata?.mimeType || "video/mp4", url: resource.url, storageKey: node.metadata?.storageKey } }];
    if (resource?.kind === "audio" && resource.url) return [{ nodeId: node.id, type: "audio", title: node.title, audio: { id: node.id, name: `${node.title || node.id}.mp3`, type: node.metadata?.mimeType || "audio/mpeg", url: resource.url, storageKey: node.metadata?.storageKey } }];
    if (resource?.kind === "text" && resource.text) return [{ nodeId: node.id, type: "text", title: node.title, text: resource.text }];
    const text = readNodeTextInput(node);
    return text ? [{ nodeId: node.id, type: "text", title: node.title, text }] : [];
}

export function buildNodeResponseMessages(context: NodeGenerationContext): AiTextMessage[] {
    if (!context.referenceImages.length) {
        return [{ role: "user", content: context.prompt }];
    }

    return [
        {
            role: "user",
            content: [{ type: "text" as const, text: context.prompt }, ...context.referenceImages.map((image) => ({ type: "image_url" as const, image_url: { url: image.dataUrl } }))],
        },
    ];
}

export async function hydrateNodeGenerationContext(context: NodeGenerationContext) {
    const knownError = await referenceImagesError(context.referenceImages.filter((image) => Number(image.bytes) > 0 || image.dataUrl?.startsWith("data:")));
    if (knownError) throw new Error(knownError);
    const { imageToDataUrl } = await import("@/services/image-storage");
    const prepared = { ...context, referenceImages: await Promise.all(context.referenceImages.map(async (image) => ({ ...image, url: image.url || (/^https?:\/\//i.test(image.dataUrl) ? image.dataUrl : undefined), dataUrl: await imageToDataUrl(image), dataUrlPrepared: true as const }))) };
    const error = await referenceImagesError(prepared.referenceImages);
    if (error) throw new Error(error);
    return prepared;
}

function readNodeTextInput(node: CanvasNodeData) {
    if (node.type === CanvasNodeType.Text) return node.metadata?.content || node.metadata?.prompt || "";
    return node.metadata?.prompt || "";
}

function textBlock(label: string, text: string) {
    return `【${label}】\n${text}`;
}

function generationLabel(type: NodeGenerationResourceInput["type"], index: number) {
    if (type === "image") return imageReferenceLabel(index);
    if (type === "video") return videoReferenceLabel("video", index);
    if (type === "audio") return videoReferenceLabel("audio", index);
    return i18n.t("canvas.composer.resources.text", { index: index + 1 });
}

function readReferenceImage(node: CanvasNodeData): ReferenceImage | null {
    if (node.type !== CanvasNodeType.Image || !node.metadata?.content) return null;
    return {
        id: node.id,
        name: `${node.title || node.id}.png`,
        type: node.metadata.mimeType || "image/png",
        dataUrl: node.metadata.content,
        bytes: node.metadata.bytes,
        storageKey: node.metadata.storageKey,
    };
}

function readReferenceVideo(node: CanvasNodeData): ReferenceVideo | null {
    if (node.type !== CanvasNodeType.Video || !node.metadata?.content) return null;
    return {
        id: node.id,
        name: `${node.title || node.id}.mp4`,
        type: node.metadata.mimeType || "video/mp4",
        url: node.metadata.content,
        storageKey: node.metadata.storageKey,
        bytes: node.metadata.bytes,
        width: node.metadata.naturalWidth,
        height: node.metadata.naturalHeight,
        durationMs: node.metadata.durationMs,
    };
}

function readReferenceAudio(node: CanvasNodeData): ReferenceAudio | null {
    if (node.type !== CanvasNodeType.Audio || !node.metadata?.content) return null;
    return {
        id: node.id,
        name: `${node.title || node.id}.mp3`,
        type: node.metadata.mimeType || "audio/mpeg",
        url: node.metadata.content,
        storageKey: node.metadata.storageKey,
        durationMs: node.metadata.durationMs,
    };
}
