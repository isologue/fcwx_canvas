"use client";

import { Suspense, useEffect, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { App, Button } from "antd";
import { Download, FileUp, Plus, Workflow } from "lucide-react";

import { AuthRequired } from "@/components/layout/auth-required";
import { SiteThemeDecoration } from "@/components/layout/site-theme-decoration";
import styles from "@/components/canvas/canvas-project-list.module.css";
import { readZip } from "@/lib/zip";
import { setMediaBlob } from "@/services/file-storage";
import { setImageBlob } from "@/services/image-storage";
import { CanvasDeleteProjectsDialog } from "@/components/canvas/canvas-delete-projects-dialog";
import { CanvasProjectCard } from "@/components/canvas/canvas-project-card";
import type { CanvasExportFile } from "@/types/canvas-export";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { exportCanvasProjects } from "@/lib/canvas/canvas-export";
import { hasAgentUrlBootstrap } from "@/lib/agent/agent-url-bootstrap";

function CanvasPageContent() {
    const { message } = App.useApp();
    const router = useRouter();
    const searchParams = useSearchParams();
    const inputRef = useRef<HTMLInputElement>(null);
    const autoOpenRef = useRef(false);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const projects = useCanvasStore((state) => state.projects);
    const loadProjects = useCanvasStore((state) => state.loadProjects);
    const createProject = useCanvasStore((state) => state.createProject);
    const importProject = useCanvasStore((state) => state.importProject);
    const selectedIds = useCanvasUiStore((state) => state.selectedProjectIds);
    const setDeleteIds = useCanvasUiStore((state) => state.setDeleteProjectIds);

    const mode = searchParams.get("mode");
    const agentMode = mode === "new" || mode === "recent" || mode === "choose";
    const agentQuery = agentMode ? `?${searchParams.toString()}` : "";
    const enterProject = (id: string) => {
        router.push(`/canvas/${id}${agentQuery}`);
    };
    const createAndEnter = async () => enterProject(await createProject(`方寸万象 ${projects.length + 1}`));

    const importCanvas = async (file?: File) => {
        if (!file) return;
        try {
            const zip = await readZip(file);
            const projectFile = zip.get("projects.json");
            if (!projectFile) throw new Error("missing projects.json");
            const data = JSON.parse(await projectFile.text()) as CanvasExportFile;
            await Promise.all(
                data.projects.flatMap((project) =>
                    project.files.map(async (item) => {
                        const blob = zip.get(item.path);
                        if (!blob) return;
                        const typedBlob = blob.type ? blob : blob.slice(0, blob.size, item.mimeType);
                        await (item.storageKey.startsWith("image:") ? setImageBlob(item.storageKey, typedBlob, { title: item.path, source: "canvas-import", showProgress: true }) : setMediaBlob(item.storageKey, typedBlob, { title: item.path, source: "canvas-import", showProgress: true }));
                    }),
                ),
            );
            await Promise.all(data.projects.map((item) => importProject(item.project)));
            message.success(`已导入 ${data.projects.length} 个画布`);
        } catch {
            message.error("导入失败，请选择有效的画布压缩包");
        } finally {
            if (inputRef.current) inputRef.current.value = "";
        }
    };

    useEffect(() => {
        void loadProjects();
    }, [loadProjects]);

    useEffect(() => {
        if (autoOpenRef.current || (mode !== "new" && mode !== "recent")) return;
        autoOpenRef.current = true;
        void (async () => {
            const latestProjects = await loadProjects();
            enterProject(mode === "new" ? await createProject(`方寸万象 ${latestProjects.length + 1}`) : latestProjects[0]?.id || (await createProject(`方寸万象 ${latestProjects.length + 1}`)));
        })();
    }, [createProject, loadProjects, mode]);

    if (hydrated && (mode === "new" || mode === "recent")) return <main className="flex h-full items-center justify-center bg-background text-sm text-fg-muted">正在打开画布...</main>;

    return (
        <main data-canvas-project-list className={`${styles.page} h-full overflow-auto text-fg`}>
            <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-5 sm:px-8 sm:py-8">
                <header className={`${styles.header} flex flex-wrap items-center justify-between gap-4`}>
                    <SiteThemeDecoration placement="corner" />
                    <div className="flex min-w-0 items-center gap-4">
                        <span className={styles.headerIcon} aria-hidden="true"><Workflow className="size-6" /></span>
                        <div className="min-w-0">
                            <h1 className="text-[24px] font-semibold tracking-tight">我的画布</h1>
                            <p className="mt-1 text-[13px] text-fg-muted">{projects.length ? `共 ${projects.length} 个画布` : "还没有画布"}</p>
                        </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        {selectedIds.length ? (
                            <>
                                <Button disabled={!hydrated} icon={<Download className="size-4" />} onClick={() => void exportCanvasProjects(projects.filter((project) => selectedIds.includes(project.id)), `方寸万象-${selectedIds.length}个项目`)}>
                                    导出选中
                                </Button>
                                <Button disabled={!hydrated} onClick={() => setDeleteIds(selectedIds)}>
                                    删除选中
                                </Button>
                            </>
                        ) : null}
                        {projects.length ? (
                            <Button disabled={!hydrated} onClick={() => setDeleteIds(projects.map((project) => project.id))}>
                                删除全部
                            </Button>
                        ) : null}
                        <Button disabled={!hydrated} icon={<FileUp className="size-4" />} onClick={() => inputRef.current?.click()}>
                            导入画布
                        </Button>
                        <Button data-canvas-list-primary disabled={!hydrated} type="primary" icon={<Plus className="size-4" />} onClick={() => void createAndEnter()}>
                            新建画布
                        </Button>
                    </div>
                </header>

                {!hydrated ? (
                    <section className={`${styles.empty} flex min-h-[360px] items-center justify-center text-sm text-fg-muted`}>正在加载画布...</section>
                ) : projects.length ? (
                    <div className="grid min-w-0 grid-cols-1 gap-5 sm:grid-cols-2 xl:grid-cols-3">
                        {projects.map((project) => (
                            <CanvasProjectCard key={project.id} project={project} />
                        ))}
                    </div>
                ) : (
                    <section className={`${styles.empty} flex min-h-[360px] flex-col items-center justify-center px-4 text-center`}>
                        <span className={`${styles.headerIcon} mb-4`} aria-hidden="true"><Workflow className="size-6" /></span>
                        <h2 className="text-xl font-medium">还没有画布</h2>
                        <p className="mt-3 text-sm text-fg-muted">新建一个画布后，就可以独立保存节点、连线和画布外观。</p>
                        <Button data-canvas-list-primary type="primary" className="mt-6" icon={<Plus className="size-4" />} onClick={() => void createAndEnter()}>
                            新建画布
                        </Button>
                    </section>
                )}
            </div>

            <input ref={inputRef} type="file" accept="application/zip,.zip" className="hidden" onChange={(event) => void importCanvas(event.target.files?.[0])} />
            <CanvasDeleteProjectsDialog />
        </main>
    );
}

export default function CanvasPage() {
    return (
        <AuthRequired title="请先登录后使用我的画布">
            <Suspense fallback={<main className="flex h-full items-center justify-center bg-background text-sm text-fg-muted">正在加载画布...</main>}>
                <CanvasPageContent />
            </Suspense>
        </AuthRequired>
    );
}
