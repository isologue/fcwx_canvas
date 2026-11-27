import { chromium } from "playwright";
const BASE = "http://127.0.0.1:3003";
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
const page = await ctx.newPage();
const reqs = [];
page.on("request", (r) => { if (r.url().includes("ai-proxy") && r.method() !== "GET") reqs.push({ url: r.url().slice(0, 120), body: (r.postData() || "").slice(0, 600) }); });
await page.goto(BASE + "/create", { waitUntil: "domcontentloaded", timeout: 90000 });
await page.waitForTimeout(1800);
if (await page.locator("input#password").count()) {
  const f = page.locator('input#username, input#account').first();
  if (await f.count()) await f.fill("admin");
  await page.locator("input#password").fill("admin2026");
  await page.locator(".ant-modal button").filter({ hasText: /登\s*录/ }).first().click();
  await page.waitForTimeout(5000);
}
// 生成一张参考图：直接调图片接口太慢，这里用 1x1 png 通过 file input 上传
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
// 切到 PPT&PSD + PSD
await page.evaluate(() => {
  const btn = Array.from(document.querySelectorAll("button")).find(b => /^(图片|视频|PPT&PSD|音频)$/.test(b.textContent.trim()));
  btn?.click();
});
await page.waitForTimeout(800);
await page.evaluate(() => {
  const item = Array.from(document.querySelectorAll(".ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu-item")).find(el => el.textContent.includes("PPT"));
  item?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
});
await page.waitForTimeout(1200);
await page.evaluate(() => {
  const btn = Array.from(document.querySelectorAll("button")).find(b => /^(PPTX|PSD|SVG)$/.test(b.textContent.trim()));
  btn?.click();
});
await page.waitForTimeout(800);
const kind = await page.evaluate(() => Array.from(document.querySelectorAll("button")).map(b => b.textContent.trim()).filter(t => /^(PPTX|PSD|SVG)$/.test(t)));
console.log("  类型按钮:", JSON.stringify(kind));
await page.evaluate(() => {
  const item = Array.from(document.querySelectorAll(".ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu-item")).find(el => el.textContent.includes("PSD"));
  item?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
});
await page.waitForTimeout(800);
// 上传参考图
const input = page.locator('input[type="file"]').first();
await input.setInputFiles({ name: "ref.png", mimeType: "image/png", buffer: png });
await page.waitForTimeout(4000);
const refCount = await page.evaluate(() => document.querySelectorAll('img[alt="ref.png"]').length);
console.log("  参考图数量:", refCount);
await page.locator("textarea").first().fill("用参考图生成一个 PSD 卡片");
await page.locator('button[aria-label="生成"]').first().click();
await page.waitForTimeout(9000);
const toasts = await page.evaluate(() => Array.from(document.querySelectorAll(".ant-message-notice-title")).map(e => e.innerText.trim()));
console.log("  提示:", JSON.stringify(toasts));
console.log("  请求体:", JSON.stringify(reqs.slice(-2), null, 1)?.slice(0, 900));
await browser.close();
