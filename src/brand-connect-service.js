const fs = require("fs");
const path = require("path");
const net = require("net");
const { spawn } = require("child_process");
const { chromium } = require("./playwright-provider");

function sanitizeKeyword(value) {
  return (
    String(value || "")
      .trim()
      .replace(/[<>:"/\\|?*]/g, "_")
      .replace(/\s+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_+|_+$/g, "") || "전체"
  );
}

function normalizeHttpUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    return /^https?:$/i.test(parsed.protocol) ? parsed.toString() : "";
  } catch {
    return "";
  }
}

function normalizeShoppingConnectLink(value) {
  const normalized = normalizeHttpUrl(value);
  if (!normalized) return "";
  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase();
    if (host !== "naver.me" && host !== "www.naver.me") {
      return "";
    }
    if (!parsed.pathname || parsed.pathname === "/") {
      return "";
    }
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "";
  }
}

function shuffleArray(items) {
  const next = Array.isArray(items) ? [...items] : [];
  for (let i = next.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [next[i], next[j]] = [next[j], next[i]];
  }
  return next;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

class BrandConnectService {
  constructor({ projectRoot, outputBaseDir, clipboard, onLog }) {
    this.projectRoot = projectRoot;
    this.outputBaseDir = outputBaseDir || "";
    this.clipboard = clipboard;
    this.onLog = onLog || (() => {});
  }

  resolveChromeExecutablePath() {
    const candidates = [
      process.env.CHROME_PATH,
      process.env.GOOGLE_CHROME_SHIM,
      path.join(process.env.PROGRAMFILES || "", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env["PROGRAMFILES(X86)"] || "", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env.PROGRAMFILES || "", "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(process.env["PROGRAMFILES(X86)"] || "", "Microsoft", "Edge", "Application", "msedge.exe")
    ].filter(Boolean);

    for (const candidate of candidates) {
      if (candidate && fs.existsSync(candidate)) {
        return candidate;
      }
    }

    throw new Error("Chrome 실행 파일을 찾지 못했습니다.");
  }

  async createManualChromeSession(userDataDir) {
    const chromePath = this.resolveChromeExecutablePath();
    const debugPort = await getFreePort();
    const chromeProcess = spawn(
      chromePath,
      [
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${userDataDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "about:blank"
      ],
      {
        stdio: "ignore",
        windowsHide: false
      }
    );

    let browser = null;
    let lastError = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
        break;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }

    if (!browser) {
      if (!chromeProcess.killed) {
        chromeProcess.kill();
      }
      throw lastError || new Error("Chrome 디버그 세션 연결에 실패했습니다.");
    }

    const context = browser.contexts()[0];
    if (!context) {
      await browser.close().catch(() => {});
      if (!chromeProcess.killed) {
        chromeProcess.kill();
      }
      throw new Error("Chrome 브라우저 컨텍스트를 찾지 못했습니다.");
    }

    const page = context.pages()[0] || (await context.newPage());
    return { browser, context, page, chromeProcess };
  }

  async clickIfVisible(page, selectors) {
    for (const selector of selectors) {
      const target = page.locator(selector).first();
      try {
        if (await target.isVisible({ timeout: 800 })) {
          await target.click({ timeout: 1800 });
          return true;
        }
      } catch (_) {}
    }
    return false;
  }

  async dismissPopups(page) {
    await this.clickIfVisible(page, [
      "button.BannerPopup_btn_no_see__JRrR4",
      "button:has-text('7일 보지 않기')"
    ]);
    await page.waitForTimeout(100).catch(() => {});

    await this.clickIfVisible(page, [
      "button:has(svg path[d*='M4.239 14.61'])",
      "button[aria-label*='닫기']",
      "button:has-text('닫기')"
    ]);
  }

  async waitForManualLogin(page, timeoutMs = 180000) {
    const readySelectors = [
      "input[type='search'][placeholder*='상품명']",
      "button.ProductItem_btn__6S6T0",
      "div.ProductSearch_section__zj64h"
    ];
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      for (const selector of readySelectors) {
        const ok = await page.locator(selector).first().isVisible().catch(() => false);
        if (ok) return true;
      }
      await page.waitForTimeout(400);
    }
    return false;
  }

  async waitForLoginPageExit(page, timeoutMs = 180000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const currentUrl = String(page.url() || "");
      if (!currentUrl.includes("nid.naver.com/nidlogin.login")) {
        return true;
      }
      await page.waitForTimeout(400).catch(() => {});
    }
    return false;
  }

  async minimizeBrowserWindow(page) {
    try {
      const session = await page.context().newCDPSession(page);
      const { windowId } = await session.send("Browser.getWindowForTarget");
      if (windowId) {
        await session.send("Browser.setWindowBounds", {
          windowId,
          bounds: { windowState: "minimized" }
        });
        return true;
      }
    } catch (_) {}
    return false;
  }

  async maximizeBrowserWindow(page) {
    try {
      const session = await page.context().newCDPSession(page);
      const { windowId } = await session.send("Browser.getWindowForTarget");
      if (windowId) {
        await session.send("Browser.setWindowBounds", {
          windowId,
          bounds: { windowState: "maximized" }
        });
        return true;
      }
    } catch (_) {}
    return false;
  }

  async clickConfirmOnly(page) {
    const buttons = page.locator("button.Alert_btn__K1Hyb");
    const count = await buttons.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const btn = buttons.nth(i);
      const visible = await btn.isVisible().catch(() => false);
      if (!visible) continue;
      const text = ((await btn.innerText().catch(() => "")) || "").trim();
      if (text === "확인") {
        await btn.click({ timeout: 1500 }).catch(() => {});
        await page.waitForTimeout(120).catch(() => {});
        return true;
      }
    }
    return false;
  }

  async extractLinkFromDialog(page) {
    const values = await page
      .evaluate((requestedMode) => {
        const out = [];
        const push = (v) => {
          const t = String(v || "").trim();
          if (t) out.push(t);
        };
        document.querySelectorAll("input, textarea, a").forEach((el) => {
          if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") push(el.value);
          if (el.tagName === "A") {
            push(el.getAttribute("href"));
            push(el.textContent);
          }
        });
        return out;
      })
      .catch(() => []);

    for (const v of values) {
      const url = normalizeShoppingConnectLink(v);
      if (url) return url;
    }
    return "";
  }

  async switchToTop100Tab(page) {
    const switched = await page
      .evaluate((requestedMode) => {
        const normalize = (v) => String(v || "").replace(/\s+/g, " ").trim();
        const tabs = Array.from(
          document.querySelectorAll("button[role='tab'].RecommendedProductCategoryTab_tab__3qYXZ:not([disabled])")
        );
        const target = tabs.find((tab) => normalize(tab.textContent).includes("링크발급 TOP100"));
        if (!target) return false;
        target.scrollIntoView({ block: "nearest", inline: "center" });
        target.click();
        return true;
      })
      .catch(() => false);

    if (!switched) return false;
    await page.waitForTimeout(900).catch(() => {});

    return page
      .evaluate(() => {
        const normalize = (v) => String(v || "").replace(/\s+/g, " ").trim();
        const selected = Array.from(
          document.querySelectorAll("button[role='tab'].RecommendedProductCategoryTab_tab__3qYXZ[aria-selected='true']")
        );
        return selected.some((el) => normalize(el.textContent).includes("링크발급 TOP100"));
      })
      .catch(() => false);
  }

  async switchToTop100TabWithFallback(page, mode = "issue") {
    const switched = await page
      .evaluate((requestedMode) => {
        const normalize = (v) => String(v || "").replace(/\s+/g, " ").trim();
        const exactSelectorsByMode = {
          order: [
            "#__next > div > main > div > div > div > div:nth-child(5) > div.ProductSearch_tab_list__LCSrX > div > div > button:nth-child(4)"
          ],
          issue: [
            "#__next > div > main > div > div > div > div:nth-child(5) > div.ProductSearch_tab_list__LCSrX > div > div > button:nth-child(5)"
          ]
        };
        const tablist =
          document.querySelector("div[role='tablist'][class*='RecommendedProductCategoryTab_root']") ||
          document.querySelector("div[role='tablist']");
        if (!tablist) return { ok: false, strategy: "none", label: "", reason: "no-tablist" };

        const tabs = Array.from(tablist.querySelectorAll("button[role='tab']:not([disabled])"));
        if (!tabs.length) return { ok: false, strategy: "none", label: "", reason: "no-tabs" };

        const clickTab = (tab, strategy) => {
          if (!tab) return null;
          tab.scrollIntoView({ block: "nearest", inline: "center" });
          if (typeof tablist.scrollLeft === "number") {
            const left = Math.max(0, tab.offsetLeft - Math.max(0, (tablist.clientWidth - tab.clientWidth) / 2));
            tablist.scrollLeft = left;
          }
          tab.click();
          return { ok: true, strategy, label: normalize(tab.textContent), reason: "" };
        };

        for (const selector of exactSelectorsByMode[requestedMode] || []) {
          const exactTab = document.querySelector(selector);
          if (exactTab && exactTab.tagName === "BUTTON" && !exactTab.disabled) {
            return clickTab(exactTab, `exact-selector-${requestedMode}`);
          }
        }

        // 1순위: 주문 TOP100
        const orderTop100 = tabs.find((tab) => {
          const label = normalize(tab.textContent);
          return /주문/i.test(label) && /TOP\s*100/i.test(label);
        });
        if (requestedMode === "order" && orderTop100) {
          return clickTab(orderTop100, "priority-1-order-top100");
        }

        // 2순위: 발급/링크발급 TOP100
        const issueTop100 = tabs.find((tab) => {
          const label = normalize(tab.textContent);
          return /(발급|링크발급)/i.test(label) && /TOP\s*100/i.test(label);
        });
        if (requestedMode === "issue" && issueTop100) {
          return clickTab(issueTop100, "priority-1-issue-top100");
        }

        if (requestedMode === "order" && issueTop100) {
          return clickTab(issueTop100, "priority-2-issue-top100");
        }
        if (requestedMode === "issue" && orderTop100) {
          return clickTab(orderTop100, "priority-2-order-top100");
        }

        // 3순위: 위치 fallback (5번째/6번째 탭)
        const indexCandidates = requestedMode === "order" ? [3, 4] : [4, 3];
        for (const idx of indexCandidates) {
          if (idx >= 0 && idx < tabs.length) {
            const picked = clickTab(tabs[idx], `priority-3-position-${idx + 1}`);
            if (picked) return picked;
          }
        }

        const maxScroll = Math.max(0, tablist.scrollWidth - tablist.clientWidth);
        const step = Math.max(120, Math.floor(tablist.clientWidth * 0.6) || 120);
        const positions = [];
        for (let left = 0; left <= maxScroll; left += step) {
          positions.push(left);
        }
        if (!positions.includes(maxScroll)) {
          positions.push(maxScroll);
        }
        const searchPositions = Array.from(new Set([...positions, ...positions.slice().reverse()]));

        for (const left of searchPositions) {
          tablist.scrollLeft = left;
          const currentTabs = Array.from(tablist.querySelectorAll("button[role='tab']:not([disabled])"));
          const byText = currentTabs.find((tab) => {
            const label = normalize(tab.textContent);
            if (requestedMode === "order") {
              return /주문/i.test(label) && /TOP\s*100/i.test(label);
            }
            return /(발급|링크발급)/i.test(label) && /TOP\s*100/i.test(label);
          });
          if (byText) {
            return clickTab(byText, `scroll-search-${requestedMode}-${left}`);
          }

          const fallbackIndex = requestedMode === "order" ? 3 : 4;
          if (fallbackIndex >= 0 && fallbackIndex < currentTabs.length) {
            const candidate = currentTabs[fallbackIndex];
            if (candidate) {
              return clickTab(candidate, `scroll-position-${requestedMode}-${left}-${fallbackIndex + 1}`);
            }
          }
        }

        return { ok: false, strategy: "none", label: "", reason: "no-matching-tab" };
      }, mode)
      .catch(() => ({ ok: false, strategy: "none", label: "", reason: "evaluate-error" }));

    if (!switched?.ok) return false;
    this.onLog(`[브랜드커넥트] TOP100 탭 선택: ${switched.strategy} (${switched.label || "-"})`);
    await page.waitForTimeout(900).catch(() => {});

    const verified = await page
      .evaluate(() => {
        const tablist =
          document.querySelector("div[role='tablist'][class*='RecommendedProductCategoryTab_root']") ||
          document.querySelector("div[role='tablist']");
        if (!tablist) return false;
        const selected = tablist.querySelector("button[role='tab'][aria-selected='true']");
        return Boolean(selected);
      })
      .catch(() => false);

    if (!verified) {
      return false;
    }
    return true;
  }

  async switchToTop100TabByVerticalScroll(page, mode = "issue") {
    const targetLabel = mode === "order" ? "주문 TOP100" : "링크발급 TOP100";

    const tryFindAndClick = async (strategy) => {
      return page
        .evaluate((label, currentStrategy) => {
          const normalize = (v) => String(v || "").replace(/\s+/g, " ").trim();
          const root =
            document.querySelector("div.RecommendedProductCategoryTab_inner__1ZrRP") ||
            document.querySelector("div[class*='RecommendedProductCategoryTab_inner']");
          const tabs = Array.from(
            (root || document).querySelectorAll(
              "button.RecommendedProductCategoryTab_tab__3qYXZ[role='tab']:not([disabled])"
            )
          );
          const target = tabs.find((tab) => normalize(tab.textContent) === label);
          if (!target) {
            return { ok: false, strategy: currentStrategy, label: "", reason: "not-found" };
          }
          target.scrollIntoView({ block: "center", inline: "nearest" });
          target.click();
          return { ok: true, strategy: currentStrategy, label: normalize(target.textContent), reason: "" };
        }, targetLabel, strategy)
        .catch(() => ({ ok: false, strategy, label: "", reason: "evaluate-error" }));
    };

    const initial = await tryFindAndClick("initial-visible-search");
    if (initial?.ok) {
      this.onLog(`[브랜드커넥트] TOP100 탭 선택: ${initial.strategy} (${initial.label || "-"})`);
      await page.waitForTimeout(900).catch(() => {});
      return true;
    }

    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" })).catch(() => {});
    await page.waitForTimeout(300).catch(() => {});

    for (let attempt = 0; attempt < 12; attempt += 1) {
      const found = await tryFindAndClick(`vertical-scroll-search-${attempt + 1}`);
      if (found?.ok) {
        this.onLog(`[브랜드커넥트] TOP100 탭 선택: ${found.strategy} (${found.label || "-"})`);
        await page.waitForTimeout(900).catch(() => {});
        return true;
      }
      await page.mouse.wheel(0, 700).catch(() => {});
      await page.waitForTimeout(350).catch(() => {});
    }

    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" })).catch(() => {});
    await page.waitForTimeout(300).catch(() => {});
    const retry = await tryFindAndClick("after-scroll-search");
    if (retry?.ok) {
      this.onLog(`[브랜드커넥트] TOP100 탭 선택: ${retry.strategy} (${retry.label || "-"})`);
      await page.waitForTimeout(900).catch(() => {});
      return true;
    }

    return false;
  }

  async switchToTop100TabLatest(page, mode = "issue") {
    const targetLabel = mode === "order" ? "주문 TOP100" : "링크발급 TOP100";

    const tryFindAndClick = async (strategy) => {
      return page
        .evaluate((label, currentStrategy) => {
          const normalize = (v) => String(v || "").replace(/\s+/g, " ").trim();
          const roots = [
            document.querySelector("div.RecommendedProductCategoryTab_inner__1ZrRP"),
            document.querySelector("div[class*='RecommendedProductCategoryTab_inner']"),
            document
          ].filter(Boolean);

          for (const root of roots) {
            const tabs = Array.from(
              root.querySelectorAll(
                "button.RecommendedProductCategoryTab_tab__3qYXZ[role='tab']:not([disabled]), button[role='tab'].RecommendedProductCategoryTab_tab__3qYXZ:not([disabled]), button[role='tab']:not([disabled])"
              )
            );
            const target = tabs.find((tab) => normalize(tab.textContent) === label);
            if (!target) continue;
            target.scrollIntoView({ block: "center", inline: "nearest" });
            target.click();
            return {
              ok: true,
              strategy: currentStrategy,
              label: normalize(target.textContent)
            };
          }

          return { ok: false, strategy: currentStrategy, label: "" };
        }, targetLabel, strategy)
        .catch(() => ({ ok: false, strategy, label: "" }));
    };

    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" })).catch(() => {});
    await page.waitForTimeout(400).catch(() => {});

    for (let attempt = 0; attempt < 18; attempt += 1) {
      const found = await tryFindAndClick(
        attempt === 0 ? "initial-visible-search" : `vertical-scroll-search-${attempt}`
      );
      if (found?.ok) {
        this.onLog(`[브랜드커넥트] TOP100 탭 선택: ${found.strategy} (${found.label || "-"})`);
        await page.waitForTimeout(1000).catch(() => {});
        return true;
      }
      await page.mouse.wheel(0, 900).catch(() => {});
      await page.waitForTimeout(450).catch(() => {});
    }

    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" })).catch(() => {});
    await page.waitForTimeout(400).catch(() => {});
    const retry = await tryFindAndClick("after-scroll-search");
    if (retry?.ok) {
      this.onLog(`[브랜드커넥트] TOP100 탭 선택: ${retry.strategy} (${retry.label || "-"})`);
      await page.waitForTimeout(1000).catch(() => {});
      return true;
    }

    return false;
  }

  async switchToTop100TabLatest2(page, mode = "issue") {
    const targetLabel = mode === "order" ? "주문 TOP100" : "링크발급 TOP100";

    const tryFindAndClick = async (strategy) => {
      return page
        .evaluate((label, currentStrategy) => {
          const normalize = (v) => String(v || "").replace(/\s+/g, " ").trim();
          const roots = [
            document.querySelector("div.RecommendedProductCategoryTab_inner__1ZrRP"),
            document.querySelector("div[class*='RecommendedProductCategoryTab_inner']"),
            document
          ].filter(Boolean);

          for (const root of roots) {
            const tabs = Array.from(
              root.querySelectorAll(
                "button.RecommendedProductCategoryTab_tab__3qYXZ[role='tab']:not([disabled]), button[role='tab'].RecommendedProductCategoryTab_tab__3qYXZ:not([disabled]), button[role='tab']:not([disabled])"
              )
            );
            const target = tabs.find((tab) => normalize(tab.textContent) === label);
            if (!target) continue;
            target.scrollIntoView({ block: "center", inline: "nearest" });
            target.click();
            return {
              ok: true,
              strategy: currentStrategy,
              label: normalize(target.textContent)
            };
          }

          return { ok: false, strategy: currentStrategy, label: "" };
        }, targetLabel, strategy)
        .catch(() => ({ ok: false, strategy, label: "" }));
    };

    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" })).catch(() => {});
    await page.waitForTimeout(400).catch(() => {});

    for (let attempt = 0; attempt < 18; attempt += 1) {
      const found = await tryFindAndClick(
        attempt === 0 ? "initial-visible-search" : `vertical-scroll-search-${attempt}`
      );
      if (found?.ok) {
        this.onLog(`[브랜드커넥트] TOP100 탭 선택: ${found.strategy} (${found.label || "-"})`);
        await page.waitForTimeout(1000).catch(() => {});
        return true;
      }
      await page.mouse.wheel(0, 900).catch(() => {});
      await page.waitForTimeout(450).catch(() => {});
    }

    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" })).catch(() => {});
    await page.waitForTimeout(400).catch(() => {});
    const retry = await tryFindAndClick("after-scroll-search");
    if (retry?.ok) {
      this.onLog(`[브랜드커넥트] TOP100 탭 선택: ${retry.strategy} (${retry.label || "-"})`);
      await page.waitForTimeout(1000).catch(() => {});
      return true;
    }

    return false;
  }

  async switchToTop100TabLatest3(page, mode = "issue") {
    const targetLabel = mode === "order" ? "주문 TOP100" : "링크발급 TOP100";
    const scopedSelector =
      "div.RecommendedProductCategoryTab_inner__1ZrRP button.RecommendedProductCategoryTab_tab__3qYXZ[role='tab']:not([disabled]), div[class*='RecommendedProductCategoryTab_inner'] button.RecommendedProductCategoryTab_tab__3qYXZ[role='tab']:not([disabled])";
    const fallbackSelector =
      "button.RecommendedProductCategoryTab_tab__3qYXZ[role='tab']:not([disabled]), button[role='tab'].RecommendedProductCategoryTab_tab__3qYXZ:not([disabled])";

    const tryFindAndClick = async (strategy) => {
      const scoped = page.locator(scopedSelector).filter({ hasText: targetLabel }).first();
      if ((await scoped.count().catch(() => 0)) > 0) {
        await scoped.scrollIntoViewIfNeeded().catch(() => {});
        await scoped.click({ timeout: 2000 }).catch(() => {});
        return { ok: true, strategy, label: targetLabel, source: "scoped" };
      }

      const fallback = page.locator(fallbackSelector).filter({ hasText: targetLabel }).first();
      if ((await fallback.count().catch(() => 0)) > 0) {
        await fallback.scrollIntoViewIfNeeded().catch(() => {});
        await fallback.click({ timeout: 2000 }).catch(() => {});
        return { ok: true, strategy, label: targetLabel, source: "fallback" };
      }

      return { ok: false, strategy, label: targetLabel, source: "none" };
    };

    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" })).catch(() => {});
    await page.waitForTimeout(500).catch(() => {});

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const found = await tryFindAndClick(
        attempt === 0 ? "initial-visible-search" : `vertical-scroll-search-${attempt}`
      );
      if (found.ok) {
        this.onLog(`[브랜드커넥트] TOP100 탭 선택: ${found.strategy} (${found.label})`);
        await page.waitForTimeout(1200).catch(() => {});
        return true;
      }
      await page.mouse.wheel(0, 900).catch(() => {});
      await page.waitForTimeout(500).catch(() => {});
    }

    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" })).catch(() => {});
    await page.waitForTimeout(500).catch(() => {});

    const retry = await tryFindAndClick("after-scroll-search");
    if (retry.ok) {
      this.onLog(`[브랜드커넥트] TOP100 탭 선택: ${retry.strategy} (${retry.label})`);
      await page.waitForTimeout(1200).catch(() => {});
      return true;
    }

    return false;
  }

  async switchToTop100Tab(page, mode = "issue") {
    return this.switchToTop100TabLatest3(page, mode);
  }

  async getProductItems(page, { keywordMode = false } = {}) {
    // keywordMode=true: 검색 결과 리스트를 우선 사용
    const keywordList = page.locator(
      "ul.ProductSearchResult_list__KNPPO > li.ProductSearchResult_item__6fGNc"
    );
    const top100List = page.locator(
      "div.ProductSearch_section__zj64h.ProductSearch_recommend__fUl9A ul.ProductSearch_list__sym__ > li.ProductSearch_item__WSYrq"
    );

    const primary = keywordMode ? keywordList : top100List;
    const fallback = keywordMode ? top100List : keywordList;

    let count = await primary.count().catch(() => 0);
    let active = primary;
    if (!count) {
      count = await fallback.count().catch(() => 0);
      active = fallback;
    }

    const items = [];
    for (let i = 0; i < count; i += 1) items.push(active.nth(i));
    return items;
  }

  async collectFromItem(page, item) {
    const buttons = item.locator("button.ProductItem_btn__6S6T0");
    const count = await buttons.count().catch(() => 0);
    let copyBtn = null;
    let issueBtn = null;

    for (let i = 0; i < count; i += 1) {
      const btn = buttons.nth(i);
      const text = ((await btn.innerText().catch(() => "")) || "").trim();
      if (text.includes("링크 복사")) copyBtn = btn;
      if (text.includes("링크 발급")) issueBtn = btn;
    }

    // 1) 링크 복사 우선
    if (copyBtn && (await copyBtn.isVisible().catch(() => false))) {
      this.clipboard.writeText("");
      await copyBtn.click({ timeout: 1800 }).catch(() => {});
      await this.clickConfirmOnly(page);
      const copied = normalizeShoppingConnectLink(this.clipboard.readText());
      if (copied) return { ok: true, reason: "copy", url: copied };

      const dialogUrl = await this.extractLinkFromDialog(page);
      if (dialogUrl) return { ok: true, reason: "copy-dialog", url: dialogUrl };
      return { ok: false, reason: "copy-no-url", url: "" };
    }

    // 2) 링크 발급 -> 확인 -> 복사 재시도
    if (issueBtn && (await issueBtn.isVisible().catch(() => false))) {
      this.clipboard.writeText("");
      await issueBtn.click({ timeout: 1800 }).catch(() => {});
      await this.clickConfirmOnly(page);
      await page.waitForTimeout(160).catch(() => {});

      const copied = normalizeShoppingConnectLink(this.clipboard.readText());
      if (copied) return { ok: true, reason: "issue-clipboard", url: copied };

      const dialogUrl = await this.extractLinkFromDialog(page);
      if (dialogUrl) return { ok: true, reason: "issue-dialog", url: dialogUrl };

      // 동일 아이템에서 복사 버튼이 생성되는 경우 재시도
      const reButtons = item.locator("button.ProductItem_btn__6S6T0");
      const reCount = await reButtons.count().catch(() => 0);
      for (let i = 0; i < reCount; i += 1) {
        const btn = reButtons.nth(i);
        const text = ((await btn.innerText().catch(() => "")) || "").trim();
        if (!text.includes("링크 복사")) continue;
        if (!(await btn.isVisible().catch(() => false))) continue;
        this.clipboard.writeText("");
        await btn.click({ timeout: 1800 }).catch(() => {});
        await this.clickConfirmOnly(page);
        const url = normalizeShoppingConnectLink(this.clipboard.readText()) || (await this.extractLinkFromDialog(page));
        if (url) return { ok: true, reason: "issue-then-copy", url };
      }
      return { ok: false, reason: "issue-no-url", url: "" };
    }

    return { ok: false, reason: "no-button", url: "" };
  }

  saveLinksCsv({ keyword, links }) {
    const baseDir = this.outputBaseDir || this.projectRoot;
    const folder = path.join(baseDir, "shop");
    fs.mkdirSync(folder, { recursive: true });
    const lines = ["link", ...links.map((item) => `"${String(item).replace(/"/g, "\"\"")}"`)];
    const csvText = `${lines.join("\n")}\n`;

    const writeWithRetry = (targetPath, retries = 3, waitMs = 300) => {
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
          fs.writeFileSync(targetPath, csvText, "utf8");
          return true;
        } catch (error) {
          const busy = ["EBUSY", "EPERM", "EACCES"].includes(error?.code);
          if (!busy || attempt === retries) {
            return false;
          }
          const start = Date.now();
          while (Date.now() - start < waitMs) {
            // busy-wait small delay (sync context)
          }
        }
      }
      return false;
    };

    const baseName = sanitizeKeyword(keyword);
    const primaryPath = path.join(folder, `${baseName}.csv`);
    if (writeWithRetry(primaryPath)) {
      return { folder, csvPath: primaryPath };
    }

    // If primary file is locked (e.g. opened in Excel), save to timestamped fallback.
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = [
      now.getFullYear(),
      pad(now.getMonth() + 1),
      pad(now.getDate())
    ].join("") + "_" + [pad(now.getHours()), pad(now.getMinutes()), pad(now.getSeconds())].join("");
    const fallbackPath = path.join(folder, `${baseName}_${stamp}.csv`);
    fs.writeFileSync(fallbackPath, csvText, "utf8");
    return { folder, csvPath: fallbackPath };
  }

  async collectLinks({
    naverId,
    keyword,
    maxLinks = 10,
    headless = false,
    top100Mode = "issue"
  }) {
    const trimmedKeyword = String(keyword || "").trim();
    const normalizedTop100Mode = String(top100Mode || "issue").trim() === "order" ? "order" : "issue";
    const trimmedId = "__manual__";
    const saveKeyword = trimmedKeyword || "전체";
    const targetCount = Math.max(1, Math.min(10, Number(maxLinks || 10)));

    if (!trimmedId) throw new Error("브랜드커넥트 ID가 비어 있습니다.");
    if (headless) throw new Error("브랜드커넥트는 수동 로그인 필요로 헤드리스 모드를 지원하지 않습니다.");

    const userDataDir = path.join(this.outputBaseDir || this.projectRoot || process.cwd(), "profiles", "brand-connect");
    fs.mkdirSync(userDataDir, { recursive: true });
    const { browser, context, page, chromeProcess } = await this.createManualChromeSession(userDataDir);

    const links = [];
    const seen = new Set();

    try {
      this.onLog("[브랜드커넥트] 수집 시작");
      await page.goto("https://nid.naver.com/nidlogin.login", {
        waitUntil: "domcontentloaded",
        timeout: 45000
      });
      await page.locator("input#id, input[name='id'], input[placeholder*='아이디']").first().click({ force: true }).catch(() => {});
      this.onLog("[브랜드커넥트] Chrome 창을 열었습니다.");
      this.onLog("[브랜드커넥트] 네이버 로그인 페이지를 먼저 열었습니다.");
      this.onLog("[브랜드커넥트] 자동 입력 없이 수동 로그인 후 진행해주세요.");

      const loginOk = await this.waitForLoginPageExit(page, 180000);
      if (!loginOk) throw new Error("수동 로그인 대기시간 180초 초과");

      await page.goto("https://brandconnect.naver.com/about/creator", {
        waitUntil: "domcontentloaded",
        timeout: 45000
      });
      const maximized = await this.maximizeBrowserWindow(page);
      if (maximized) {
        this.onLog("[브랜드커넥트] Chrome 창을 최대화한 뒤 탭을 찾습니다.");
      }
      await this.dismissPopups(page);
      await this.clickIfVisible(page, [
        "button.AboutCreatorIntroduction_button_start__WZMzY",
        "button:has-text('브랜드 커넥트 시작하기')"
      ]);
      await page.waitForLoadState("domcontentloaded", { timeout: 20000 }).catch(() => {});
      const readyOk = await this.waitForManualLogin(page, 30000);
      if (!readyOk) {
        await this.dismissPopups(page);
      }
      await page.waitForLoadState("networkidle", { timeout: 25000 }).catch(() => {});
      await this.dismissPopups(page);
      const minimized = await this.minimizeBrowserWindow(page);
      if (minimized) {
        this.onLog("[브랜드커넥트] Chrome 창 최소화 후 수집을 진행합니다.");
      } else if (false) {
        const top100LabelExact = normalizedTop100Mode === "order" ? "주문 TOP100" : "링크발급 TOP100";
        this.onLog(`[브랜드커넥트] ${top100LabelExact} 탭 이동`);
        const switched = await this.switchToTop100Tab(page, normalizedTop100Mode);
        if (!switched) throw new Error(`${top100LabelExact} 탭을 찾지 못했습니다.`);
      } else {
        this.onLog("[브랜드커넥트] Chrome 창 최소화 실패, 현재 상태로 진행합니다.");
      }

      const maximizeBeforeTabSearch = await this.maximizeBrowserWindow(page);
      if (maximizeBeforeTabSearch) {
        this.onLog("[브랜드커넥트] TOP100 버튼 탐색 전 Chrome 창을 최대화했습니다.");
      }
      if (trimmedKeyword) {
        this.onLog(`[브랜드커넥트] 키워드 검색: ${trimmedKeyword}`);
        const searchInput = page.locator(
          "input[type='search'][placeholder*='상품명'], input[type='search'][placeholder*='스토어명'], input[type='search']"
        ).first();
        await searchInput.fill(trimmedKeyword);
        await searchInput.press("Enter");
        await page.waitForTimeout(1200).catch(() => {});
      } else if (true) {
        const top100LabelExact = normalizedTop100Mode === "order" ? "주문 TOP100" : "링크발급 TOP100";
        this.onLog(`[브랜드커넥트] ${top100LabelExact} 탭 이동`);
        const switched = await this.switchToTop100Tab(page, normalizedTop100Mode);
        if (!switched) throw new Error(`${top100LabelExact} 탭을 찾지 못했습니다.`);
      } else {
        this.onLog("[브랜드커넥트] 링크발급 TOP100 탭 이동");
        const top100Label = normalizedTop100Mode === "order" ? "주문 TOP100" : "링크발급 TOP100";
        const top100LabelExact = normalizedTop100Mode === "order" ? "주문 TOP100" : "링크발급 TOP100";
        const switched = await this.switchToTop100Tab(page, normalizedTop100Mode);
        if (!switched) throw new Error(`${top100LabelExact} 탭을 찾지 못했습니다.`);
      }

      const minimizedAfterTabSelection = await this.minimizeBrowserWindow(page);
      if (minimizedAfterTabSelection) {
        this.onLog("[브랜드커넥트] 탭 선택 후 Chrome 창 최소화 상태로 수집을 진행합니다.");
      }

      const keywordMode = Boolean(trimmedKeyword);
      let scanRound = 0;
      while (links.length < targetCount && scanRound < 6) {
        scanRound += 1;
        const items = await this.getProductItems(page, { keywordMode });
        this.onLog(`[브랜드커넥트] ${scanRound}회차 상품 스캔: ${items.length}개`);

        // 매 회차마다 랜덤 순서로 수집
        const randomizedItems = shuffleArray(items);
        for (const item of randomizedItems) {
          if (links.length >= targetCount) break;
          const result = await this.collectFromItem(page, item);
          if (!result.ok) continue;
          if (!result.url || seen.has(result.url)) continue;
          seen.add(result.url);
          links.push(result.url);
          this.onLog(
            `[브랜드커넥트] 링크 수집 ${links.length}/${targetCount} (${result.reason})`
          );
        }

        if (links.length >= targetCount) break;
        await page.mouse.wheel(0, 2600).catch(() => {});
        await page.waitForTimeout(700).catch(() => {});
      }

      const finalKeyword = trimmedKeyword || (normalizedTop100Mode === "order" ? "주문_TOP100" : "링크발급_TOP100");
      const saved = this.saveLinksCsv({ keyword: finalKeyword, links });
      this.onLog(`[브랜드커넥트] 수집 완료: ${links.length}개`);
      this.onLog(`[브랜드커넥트] CSV 저장 완료: ${saved.csvPath}`);

      return {
        keyword: finalKeyword,
        links,
        csvPath: saved.csvPath,
        csvFolder: saved.folder,
        fileName: path.basename(saved.csvPath)
      };
    } finally {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
      if (chromeProcess && !chromeProcess.killed) {
        chromeProcess.kill();
      }
    }
  }
}

module.exports = {
  BrandConnectService
};
