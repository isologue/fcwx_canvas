import type { Metadata } from "next";
import Script from "next/script";
import { connection } from "next/server";
import { AntdRegistry } from "@ant-design/nextjs-registry";
import { AppProviders } from "@/components/layout/app-providers";
import { readSiteLogo } from "@/lib/server/site-settings";
import "antd/dist/reset.css";
import "@/styles/globals.css";
import React from "react";

export async function generateMetadata(): Promise<Metadata> {
    const logo = await readSiteLogo();
    return {
        title: "方寸万象",
        description: "一个 AI 创作画布工具",
        // 管理员配置站点 Logo 时优先使用；默认使用 fcwx 内置图标。
        icons: logo
            ? { icon: logo, apple: logo, shortcut: logo }
            : {
                  icon: [
                      { url: "/favicon-light.svg?v=10", type: "image/svg+xml", media: "(prefers-color-scheme: light)" },
                      { url: "/favicon-dark.svg?v=10", type: "image/svg+xml", media: "(prefers-color-scheme: dark)" },
                  ],
                  apple: "/app-icon-192.png",
              },
    };
}

export default async function RootLayout({
    children,
}: Readonly<{
    children: React.ReactNode;
}>) {
    // 页面 HTML / RSC 必须按请求生成，避免反向代理缓存旧页面后仍引用已被新镜像替换的静态资源。
    await connection();
    // 服务端直接读 Logo，首屏就渲染正确图标，避免刷新时先闪一下内置图标。
    const siteLogo = await readSiteLogo();

    return (
        <html lang="zh-CN" suppressHydrationWarning className="font-sans">
            <body
                className="bg-background text-foreground antialiased"
                style={{
                    fontFamily: '"SF Pro Display","SF Pro Text","PingFang SC","Microsoft YaHei","Helvetica Neue",sans-serif',
                }}
            >
                <Script
                    id="theme-script"
                    strategy="beforeInteractive"
                    dangerouslySetInnerHTML={{
                        // 已选过主题就用存的；没选过跟随系统，系统偏好不明时回落极简白。
                        __html: `try{var s=JSON.parse(localStorage.getItem("fcwx:theme_store")||"{}");var stored=s.state&&s.state.theme;var t=stored==="light"||stored==="dark"?stored:(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light");document.documentElement.classList.toggle("dark",t==="dark");document.documentElement.style.colorScheme=t;var setFav=function(){var d=document.documentElement.classList.contains("dark");var l=document.querySelectorAll('link[rel="icon"]');for(var i=0;i<l.length;i++)l[i].setAttribute("href",d?"/favicon-dark.svg?v=10":"/favicon-light.svg?v=10")};document.addEventListener("DOMContentLoaded",setFav);new MutationObserver(setFav).observe(document.documentElement,{attributes:true,attributeFilter:["class"]})}catch(e){}`,
                    }}
                />
                <AntdRegistry>
                    <AppProviders initialSiteLogo={siteLogo}>{children}</AppProviders>
                </AntdRegistry>
            </body>
        </html>
    );
}
