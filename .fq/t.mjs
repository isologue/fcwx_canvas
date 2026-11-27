import { chromium } from "playwright";
const BASE = "http://127.0.0.1:3003";
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
const fails = [];
const check = (n, ok, d = "") => { if (!ok) fails.push(n); console.log(`${ok ? "OK  " : "FAIL"} ${n}${d ? "  " + d : ""}`); };
const toasts = () => page.evaluate(() => Array.from(document.querySelectorAll(".ant-message-notice-title")).map(e => e.innerText.trim()));
await page.goto(BASE + "/create", { waitUntil: "domcontentloaded", timeout: 90000 });
await page.waitForTimeout(1800);
if (await page.locator("input#password").count()) {
  const f = page.locator('input#username, input#account').first();
  if (await f.count()) await f.fill("admin");
  await page.locator("input#password").fill("admin2026");
  await page.locator(".ant-modal button").filter({ hasText: /登\s*录/ }).first().click();
  await page.waitForTimeout(5000);
  await page.goto(BASE + "/create", { waitUntil: "domcontentloaded", timeout: 90000 });
  await page.waitForTimeout(3000);
}
// 切到 PPT&PSD
await page.locator('button').filter({ hasText: /^图片$/ }).first().click();
await page.waitForTimeout(600);
await page.locator(".ant-dropdown:not(.ant-dropdown-hidden)").locator("text=PPT&PSD").first().click();
await page.waitForTimeout(1500);
const model = await page.evaluate(() => document.querySelector('[role="combobox"]')?.textContent?.trim());
console.log("  文件模型:", JSON.stringify(model));
await page.locator("textarea").first().fill("生成一个 2 页的茶文化 PPT");
await page.locator('button[aria-label="生成"]').first().click();
await page.waitForTimeout(2500);
const t = await toasts();
console.log("  点击生成后的提示:", JSON.stringify(t));
check("不再提示「没有可用的文件模型」", !t.some(x => /没有可用的文件模型|没有可用的模型/.test(x)), JSON.stringify(t));
// 检查是否真的提交了任务（出现进度/日志）
const submitted = await page.evaluate(() => /生成中|排队|正在生成|PPTX/.test(document.body.innerText));
console.log("  页面是否进入生成态:", submitted);
await page.screenshot({ path: "file-generate.png" });
console.log(`\nFAILURES=${fails.length}`);
await browser.close();
