import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const webDir = dirname(fileURLToPath(import.meta.url));
const localVersion = readFileSync(resolve(webDir, "../VERSION"), "utf8").trim() || "dev";
const localChangelog = readFileSync(resolve(webDir, "../CHANGELOG.md"), "utf8");

function parseChangelog(content: string) {
    return content
        .split(/^## /m)
        .slice(1)
        .map((block) => {
            const [title = "", ...lines] = block.trim().split("\n");
            const [, version = title.trim(), date = ""] = title.match(/^(.+?)(?:\s+-\s+(.+))?$/) || [];
            return {
                version: version.trim(),
                date: date.trim(),
                items: lines
                    .map((line) => line.trim().match(/^\+\s+\[(.+?)\]\s+(.+)$/))
                    .filter((match): match is RegExpMatchArray => Boolean(match))
                    .map((match) => ({ type: match[1], content: match[2] })),
            };
        })
        .filter((release) => release.items.length);
}

export default function nextConfig(phase: string): NextConfig {
    const isDev = phase === PHASE_DEVELOPMENT_SERVER;
    const releases = parseChangelog(localChangelog);

    return {
        output: "standalone",
        allowedDevOrigins: isDev ? ["*.*.*.*"] : [],
        // Go 后端只接管 /go-api/*，其余 /api/* 仍由 Next 处理，避免迁移过程中互相覆盖。
        // 注意：rewrites 在构建时求值，容器里 GO_API_ORIGIN 在运行期才有值，
        // 因此这里固定转发到 compose 里的服务名，由部署环境决定解析结果。
        /**
     * 图片/视频转存是服务端把上游媒体下载回本站，几十 MB 的视频经常超过 30s。
     * Next 的 rewrite 代理默认 30s 就断开（前端会看到 500），这里放宽到 5 分钟。
     */
    experimental: { proxyTimeout: 300000 },
    async rewrites() {
            const origin = process.env.GO_API_ORIGIN?.trim() || "http://server:8080";
            return [{ source: "/go-api/:path*", destination: `${origin.replace(/\/+$/, "")}/api/:path*` }];
        },
        env: {
            NEXT_PUBLIC_APP_VERSION: localVersion,
            NEXT_PUBLIC_APP_RELEASES: JSON.stringify(releases),
        },
    };
}
