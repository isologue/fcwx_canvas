import { create } from "zustand";
import type { GenerationLog } from "@/types/image-generation";
import type { AiConfig } from "@/stores/use-config-store";

// 跨页跳转时历史会话可能先恢复旧配置。命令只保留业务参数，不复制渠道和密钥。
export type WorkbenchSettings = Partial<Pick<AiConfig,
    "imageModel" | "videoModel" | "quality" | "resolution" | "size" | "count" | "videoSeconds" |
    "vquality" | "videoGenerateAudio" | "videoWatermark" | "videoMode" | "videoWorkflowId"
>>;

export type WorkbenchCommand = {
    nonce: number;
    taskId?: string;
    settings?: WorkbenchSettings;
    prompt?: string;
    run: boolean;
};

export type WorkbenchGenerationTask = {
    id: string;
    kind: "image" | "video";
    status: "queued" | "running" | "succeeded" | "failed";
    prompt?: string;
    createdAt: string;
    updatedAt: string;
    successCount?: number;
    failCount?: number;
    error?: string;
    owner?: { logId: string; itemIds: string[] };
};

type WorkbenchAgentStore = {
    imageCommand: WorkbenchCommand | null;
    videoCommand: WorkbenchCommand | null;
    tasks: WorkbenchGenerationTask[];
    dispatchImage: (command: Omit<WorkbenchCommand, "nonce" | "taskId">) => string | undefined;
    dispatchVideo: (command: Omit<WorkbenchCommand, "nonce" | "taskId">) => string | undefined;
    updateTask: (id: string, patch: Partial<Pick<WorkbenchGenerationTask, "status" | "successCount" | "failCount" | "error" | "owner">>) => void;
    clearImageCommand: () => void;
    clearVideoCommand: () => void;
};

let nonce = 0;
const nextNonce = () => (nonce += 1);

export const useWorkbenchAgentStore = create<WorkbenchAgentStore>((set) => ({
    imageCommand: null,
    videoCommand: null,
    tasks: [],
    dispatchImage: (command) => {
        const commandNonce = nextNonce();
        const task = command.run ? createTask("image", commandNonce, command.prompt) : undefined;
        set((state) => ({ imageCommand: { ...command, nonce: commandNonce, taskId: task?.id }, tasks: task ? [task, ...state.tasks].slice(0, 30) : state.tasks }));
        return task?.id;
    },
    dispatchVideo: (command) => {
        const commandNonce = nextNonce();
        const task = command.run ? createTask("video", commandNonce, command.prompt) : undefined;
        set((state) => ({ videoCommand: { ...command, nonce: commandNonce, taskId: task?.id }, tasks: task ? [task, ...state.tasks].slice(0, 30) : state.tasks }));
        return task?.id;
    },
    updateTask: (id, patch) => set((state) => ({ tasks: state.tasks.map((task) => (task.id === id ? { ...task, ...patch, updatedAt: new Date().toISOString() } : task)) })),
    clearImageCommand: () => set({ imageCommand: null }),
    clearVideoCommand: () => set({ videoCommand: null }),
}));

// 会话可以反复追加相同提示词。只统计命令创建的条目，恢复或取消待确认期间不写终态。
export function syncWorkbenchTasks(logs: GenerationLog[]) {
    const store = useWorkbenchAgentStore.getState();
    for (const task of store.tasks) {
        if (task.status !== "running" || !task.owner) continue;
        const { logId, itemIds } = task.owner;
        const log = logs.find((entry) => entry.id === logId);
        if (!log) continue;
        const entries = task.kind === "video" ? log.videos || [] : log.items;
        const owned = entries.filter((entry) => itemIds.includes(entry.id));
        if (!owned.length || owned.length !== itemIds.length || owned.some((entry) => entry.status !== "success" && entry.status !== "failed")) continue;
        const successCount = owned.filter((entry) => entry.status === "success").length;
        store.updateTask(task.id, {
            status: successCount ? "succeeded" : "failed",
            successCount, failCount: owned.length - successCount,
            error: owned.find((entry) => entry.status === "failed")?.error,
            owner: undefined,
        });
    }
}

function createTask(kind: "image" | "video", commandNonce: number, prompt?: string): WorkbenchGenerationTask {
    const now = new Date().toISOString();
    return { id: `${kind}-${commandNonce}`, kind, status: "queued", prompt, createdAt: now, updatedAt: now };
}
