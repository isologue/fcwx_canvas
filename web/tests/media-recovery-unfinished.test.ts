import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// 视频 / 文件 / 音频的「恢复」catch 必须和图片路径一样区分「未完成」与「失败」。
//
// 之前只有图片会识别 isGenerationUnfinishedError，其余三者无条件 patch 成
// status: "failed"。而恢复逻辑只重试 status === "pending" 的任务，一旦被标
// failed 就再也不会自动接管；服务端任务可能仍在排队/执行甚至稍后成功，
// 用户看到的却是失败，重新生成还会二次扣点。
//
// 这几段逻辑埋在页面组件内部，没有可单独导出的判定函数，
// 因此这里直接对源码做契约断言：三个恢复分支都必须引用该判定，
// 且未完成分支必须保留 pending 而不是写 failed。

const source = readFileSync(new URL("../src/views/create/index.tsx", import.meta.url), "utf8");

// 取某个函数体（从函数声明到下一个顶层函数声明之间）。
function functionBody(name: string): string {
    const start = source.indexOf(`const ${name} = `);
    if (start < 0) throw new Error(`未找到 ${name}`);
    const next = source.indexOf("\n    const ", start + 1);
    const block = next < 0 ? source.slice(start) : source.slice(start, next);
    return block;
}

test("视频恢复分支识别未完成任务并保留 pending", () => {
    const body = functionBody("resumeVideoTask");
    expect(body).toContain("isGenerationUnfinishedError");
    expect(body).toContain('status: "pending"');
    // 未完成时必须保留 jobId，否则下次进入页面无法重新接管。
    expect(body).not.toContain("jobId: undefined");
});

test("文件恢复分支识别未完成任务并保留 pending", () => {
    const body = functionBody("resumeFileTask");
    expect(body).toContain("isGenerationUnfinishedError");
    expect(body).toContain('status: "pending"');
    expect(body).not.toContain("jobId: undefined");
});

test("音频恢复分支识别未完成任务并保留 pending", () => {
    const body = functionBody("resumeAudioTask");
    expect(body).toContain("isGenerationUnfinishedError");
    expect(body).toContain('status: "pending"');
    expect(body).not.toContain("jobId: undefined");
});

test("三个恢复分支的失败态只用于真正的终态失败", () => {
    for (const name of ["resumeVideoTask", "resumeFileTask", "resumeAudioTask"]) {
        const body = functionBody(name);
        // failed 必须出现在 else 分支里（即非未完成时才判失败）。
        expect(body).toContain('status: "failed"');
        expect(body).toContain("isGenerationUnfinishedError(error)");
    }
});
