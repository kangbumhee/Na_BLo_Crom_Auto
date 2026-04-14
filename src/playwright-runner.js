const fs = require("fs");
const path = require("path");
const net = require("net");
const { spawn } = require("child_process");
const { chromium } = require("./playwright-provider");
const selectors = require("../config/editor_selectors.json");

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatScheduleParts(isoString) {
  const date = new Date(isoString);
  const minute = date.getMinutes();
  const roundedMinute = Math.ceil(minute / 10) * 10;

  if (roundedMinute === 60) {
    date.setHours(date.getHours() + 1, 0, 0, 0);
  } else {
    date.setMinutes(roundedMinute, 0, 0);
  }

  return {
    date: `${date.getFullYear()}. ${String(date.getMonth() + 1).padStart(2, "0")}. ${String(date.getDate()).padStart(2, "0")}`,
    hour: String(date.getHours()).padStart(2, "0"),
    minute: String(date.getMinutes()).padStart(2, "0")
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function splitIntoSentences(text) {
  const normalized = String(text || "")
    .replace(/\r/g, "\n")
    .replace(/\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!normalized) {
    return [];
  }

  let sentences = normalized
    .split(/(?<=[.!?])\s+/)
    .map((item) => item.trim())
    .filter(Boolean);

  if (sentences.length <= 1) {
    sentences = normalized
      .split(/(?<=다\.)|(?<=요\.)|(?<=죠\.)|(?<=네\.)|(?<=까\?)|(?<=니다\.)/g)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  return sentences.length ? sentences : [normalized];
}

function groupSentences(sentences, size = 2) {
  const groups = [];
  for (let index = 0; index < sentences.length; index += size) {
    groups.push(sentences.slice(index, index + size).join(" ").trim());
  }
  return groups.filter(Boolean);
}

const FTC_DISCLOSURE_TEXT =
  "네이버 쇼핑 커넥트 활동의 일환으로, 판매 발생 시 수수료를 제공받습니다.";

class PlaywrightRunner {
  constructor({ baseDir, onLog, confirmRetry }) {
    this.baseDir = baseDir;
    this.onLog = onLog || (() => {});
    this.confirmRetry = confirmRetry || (async () => false);
    this.sessions = new Map();
    this.ownBlogIdCache = new Map();
    this.isRunning = false;
    this.stoppedAccounts = new Set();
    this.backgroundMode = true;
    this.headlessMode = false;
  }

  ensureNotStopped(accountLabel = "") {
    const stoppedByAccount = accountLabel ? this.stoppedAccounts.has(accountLabel) : false;
    if (!this.isRunning || stoppedByAccount) {
      throw new Error("STOP_REQUESTED");
    }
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

  async closeSession(session) {
    if (!session) {
      return;
    }
    await session.browser?.close().catch(() => {});
    await session.context?.close?.().catch(() => {});
    if (session.chromeProcess && !session.chromeProcess.killed) {
      session.chromeProcess.kill();
    }
  }

  async createChromeSession(key, userDataDir) {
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
        await sleep(250);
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
    return {
      key,
      browser,
      context,
      page,
      headlessMode: this.headlessMode,
      chromeProcess,
      debugPort
    };
  }

  describeContext(context) {
    if (typeof context.url === "function") {
      return context.url() || "main-page";
    }
    return "main-page";
  }

  getSearchContexts(page) {
    return [page, ...page.frames()];
  }

  async findLocator(page, selectorEntry, options = {}) {
    const { visibleOnly = false, contexts = this.getSearchContexts(page) } = options;

    for (const selector of selectorEntry.selectors) {
      for (const context of contexts) {
        const locator = context.locator(selector).first();
        const count = await locator.count().catch(() => 0);
        if (!count) {
          continue;
        }

        if (visibleOnly) {
          const visible = await locator.isVisible().catch(() => false);
          if (!visible) {
            continue;
          }
        }

        return locator;
      }
    }

    throw new Error(`No selector matched for ${JSON.stringify(selectorEntry.selectors)}`);
  }

  async clickConfigured(page, key) {
    let lastError = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        const locator = await this.findLocator(page, selectors[key], { visibleOnly: true });
        await locator.click().catch(async () => {
          await locator.click({ force: true });
        });
        await sleep(180);
        return locator;
      } catch (error) {
        lastError = error;
        await sleep(250);
      }
    }
    throw lastError || new Error(`Failed to click configured selector: ${key}`);
  }

  async fillConfigured(page, key, value) {
    const locator = await this.findLocator(page, selectors[key], { visibleOnly: true });
    await locator.click({ force: true }).catch(() => {});
    await locator.fill("");
    await locator.type(value, { delay: 20 });
    return locator;
  }

  normalizeUrlForCompare(url) {
    try {
      const parsed = new URL(String(url || ""));
      parsed.hash = "";
      return parsed.toString().replace(/\/+$/, "");
    } catch {
      return String(url || "").trim().replace(/\/+$/, "");
    }
  }

  async safeGoto(page, targetUrl, options = {}, label = "navigation") {
    const normalizedTarget = this.normalizeUrlForCompare(targetUrl);
    let lastError = null;

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await page.goto(targetUrl, options);
        await page.waitForLoadState("domcontentloaded").catch(() => {});
        return;
      } catch (error) {
        lastError = error;
        const message = String(error?.message || "");
        const interrupted = /interrupted by another navigation|ERR_ABORTED|Navigation failed because page was closed/i.test(
          message
        );
        const currentUrl = this.normalizeUrlForCompare(page.url());

        if (interrupted && currentUrl && currentUrl === normalizedTarget) {
          this.onLog(`${label} interrupted but target reached: ${currentUrl}`);
          return;
        }

        if (!interrupted || attempt === 3) {
          break;
        }

        this.onLog(`${label} retry ${attempt}/3 after interruption: ${message}`);
        await sleep(350);
      }
    }

    throw lastError;
  }

  async getEditorFrame(page) {
    let best = { context: page, score: 0, detail: "main-page" };

    for (const context of this.getSearchContexts(page)) {
      const titleCount = await context.locator("p.se-text-paragraph .se-fs32, span.__se_placeholder").count().catch(() => 0);
      const moduleCount = await context.locator("div.se-module-text, div.se-module.se-module-text").count().catch(() => 0);
      const paragraphCount = await context.locator("p.se-text-paragraph").count().catch(() => 0);
      const editableCount = await context.locator("[contenteditable='true']").count().catch(() => 0);
      const score = titleCount * 10 + moduleCount * 8 + paragraphCount * 2 + editableCount;

      if (score > best.score) {
        best = {
          context,
          score,
          detail: `${this.describeContext(context)} | title=${titleCount}, module=${moduleCount}, paragraph=${paragraphCount}, editable=${editableCount}`
        };
      }
    }

    this.onLog(`에디터 프레임 후보 선택: ${best.detail}`);
    return best.context;
  }

  async waitForEditorReady(page) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < 30000) {
      const editorContext = await this.getEditorFrame(page);
      const paragraphCount = await editorContext.locator("p.se-text-paragraph").count().catch(() => 0);
      const moduleCount = await editorContext.locator("div.se-module-text, div.se-module.se-module-text").count().catch(() => 0);
      if (paragraphCount > 0 || moduleCount > 0) {
        this.onLog(`에디터 준비 감지: ${this.describeContext(editorContext)}`);
        return editorContext;
      }
      await sleep(500);
    }

    throw new Error("에디터 로딩 대기 시간이 초과되었습니다.");
  }

  async debugFrames(page) {
    const descriptions = [];
    for (const frame of page.frames()) {
      const editables = await frame.locator("[contenteditable='true']").count().catch(() => 0);
      const paragraphs = await frame.locator("p.se-text-paragraph").count().catch(() => 0);
      const modules = await frame.locator("div.se-module-text, div.se-module.se-module-text").count().catch(() => 0);
      descriptions.push(`${frame.url() || "about:blank"} | editable=${editables} paragraph=${paragraphs} module=${modules}`);
    }

    if (descriptions.length) {
      this.onLog(`프레임 상태: ${descriptions.join(" || ")}`);
    }
  }

  async ensureSession(account) {
    const key = account?.label || account?.id || "default";
    if (this.sessions.has(key)) {
      const existing = this.sessions.get(key);
      let modeChanged = Boolean(existing?.headlessMode) !== Boolean(this.headlessMode);
      const preserveLoggedInVisibleSession = Boolean(existing?.preserveSessionAfterLogin);
      if (modeChanged && preserveLoggedInVisibleSession) {
        existing.headlessMode = this.headlessMode;
        modeChanged = false;
        this.onLog(`${key} 계정은 로그인 완료 세션을 유지하므로 기존 세션을 재사용합니다.`);
      }
      if (modeChanged && !preserveLoggedInVisibleSession) {
        this.onLog(
          `${key} 계정 세션 모드가 변경되어(기존 headless=${Boolean(existing?.headlessMode)} -> 현재 headless=${Boolean(this.headlessMode)}) 세션을 재생성합니다.`
        );
        await this.closeSession(existing).catch(() => {});
        this.sessions.delete(key);
      } else if (modeChanged && preserveLoggedInVisibleSession) {
        this.onLog(`${key} 怨꾩젙 濡쒓렇??吏? ?몄뀡??醫낅즺?섏? ?딅퀬 ?댁뼱???ъ슜?⑸땲??`);
      }
    }

    if (this.sessions.has(key)) {
      const existing = this.sessions.get(key);
      try {
        const pages = existing.context?.pages() || [];
        if (pages.length > 0) {
          existing.page = pages[0];
          if (!this.backgroundMode && !this.headlessMode) {
            await this.centerPageWindow(existing.page);
            await existing.page.bringToFront().catch(() => {});
          } else if (!this.headlessMode) {
            await this.centerPageWindow(existing.page);
          }
          this.onLog(`${key} 계정의 브라우저 세션을 재사용합니다.`);
          return existing;
        }
      } catch (_error) {
        this.sessions.delete(key);
      }
      this.sessions.delete(key);
    }

    const userDataDir = path.join(this.baseDir, "profiles", key.replace(/[^a-zA-Z0-9_-]/g, "_"));
    fs.mkdirSync(userDataDir, { recursive: true });

    const session = await this.createChromeSession(key, userDataDir);
    const { context, page } = session;

    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: "https://blog.naver.com"
    }).catch(() => {});
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: "https://m.blog.naver.com"
    }).catch(() => {});

    if (!this.backgroundMode && !this.headlessMode) {
      await this.centerPageWindow(page);
      await page.bringToFront().catch(() => {});
    } else if (!this.headlessMode) {
      await this.centerPageWindow(page);
    }

    this.sessions.set(key, session);
    this.onLog(`${key} 계정용 새 Chrome 창을 열었습니다.`);
    return session;
  }

  getActivePage(context) {
    const pages = context.pages().filter((page) => !page.isClosed());
    if (!pages.length) {
      return null;
    }

    const preferred = pages.find((page) => {
      const url = page.url() || "";
      return url && url !== "about:blank";
    });

    return preferred || pages[pages.length - 1];
  }

  isLoginUrl(url) {
    const currentUrl = String(url || "");
    return currentUrl.includes("nidlogin.login") || currentUrl.includes("signin/v3/");
  }

  async loginIfNeeded(account) {
    const session = await this.ensureSession(account);
    await this.safeGoto(
      session.page,
      "https://nid.naver.com/nidlogin.login",
      { waitUntil: "domcontentloaded" },
      `${session.key} login-page goto`
    );

    if (this.headlessMode) {
      throw new Error("수동 로그인 모드에서는 헤드리스를 사용할 수 없습니다.");
    }

    session.page = this.getActivePage(session.context) || session.page;
    await session.page.bringToFront().catch(() => {});
    this.onLog(`${session.key} 계정 로그인은 수동으로 진행합니다. 로그인 완료 후 자동 진행됩니다.`);
    return session;
  }

  async waitForManualLogin(session, timeoutMs = null) {
    const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
    this.onLog(
      hasTimeout
        ? `${session.key} account auto-login failed. waiting ${Math.floor(timeoutMs / 1000)}s for manual login.`
        : `${session.key} account waiting for manual login with no timeout.`
    );
    const startedAt = Date.now();

    while (true) {
      session.page = this.getActivePage(session.context) || session.page;
      if (!this.headlessMode) {
        await session.page.bringToFront().catch(() => {});
      }

      const currentUrl = session.page.url();
      this.onLog(`${session.key} manual-login wait. current URL: ${currentUrl}`);

      if (!currentUrl.includes("nidlogin.login")) {
        this.onLog(`${session.key} manual login completed.`);
        return;
      }

      if (hasTimeout && Date.now() - startedAt >= timeoutMs) {
        break;
      }
      await sleep(1000);
    }

    session.page = this.getActivePage(session.context) || session.page;
    if (!this.headlessMode) {
      await session.page.bringToFront().catch(() => {});
    }
    if (session.page.url().includes("nidlogin.login")) {
      throw new Error("Manual login was not completed within the allowed waiting time.");
    }
    this.onLog(`${session.key} manual login completed.`);
  }

  async ensureAuthenticated(account) {
    const session = await this.ensureSession(account);
    session.page = this.getActivePage(session.context) || session.page;
    if (!this.headlessMode) {
      await session.page.bringToFront().catch(() => {});
    }

    this.onLog(`${session.key} checking login state.`);
    await this.safeGoto(
      session.page,
      "https://nid.naver.com/nidlogin.login",
      { waitUntil: "domcontentloaded" },
      `${session.key} ensure-auth goto login`
    );
    await session.page.waitForLoadState("networkidle").catch(() => {});

    if (!session.page.url().includes("nidlogin.login")) {
      this.onLog(`${session.key} already logged in.`);
      return session;
    }

    await this.loginIfNeeded(account);

    session.page = this.getActivePage(session.context) || session.page;
    if (!this.headlessMode) {
      await session.page.bringToFront().catch(() => {});
    }

    if (session.page.url().includes("nidlogin.login")) {
      if (this.headlessMode) {
        throw new Error("Auto-login failed in headless mode.");
      }
      await this.waitForManualLogin(session);
    }

    session.page = this.getActivePage(session.context) || session.page;
    if (!this.headlessMode) {
      await session.page.bringToFront().catch(() => {});
    }

    const currentUrl = session.page.url();
    this.onLog(`${session.key} login confirmed. current URL: ${currentUrl}`);

    if (currentUrl.includes("nidlogin.login")) {
      throw new Error("Login is not completed. cannot move to writer page.");
    }

    if (currentUrl.includes("signin/v3/finalize")) {
      this.onLog(`${session.key} finalize page detected. moving to Naver home first.`);
      await this.safeGoto(
        session.page,
        "https://www.naver.com",
        {
          waitUntil: "domcontentloaded",
          timeout: 30000
        },
        `${session.key} finalize goto home`
      );
      await session.page.waitForLoadState("networkidle").catch(() => {});
      this.onLog(`${session.key} after home move. current URL: ${session.page.url()}`);
    }

    return session;
  }

  async navigateToWriter(session) {
    session.page = this.getActivePage(session.context) || session.page;
    if (!this.headlessMode) {
      await session.page.bringToFront().catch(() => {});
    }
    this.onLog(`${session.key} moving to writer page.`);
    await this.safeGoto(
      session.page,
      "https://blog.naver.com/GoBlogWrite.naver",
      {
        waitUntil: "domcontentloaded",
        timeout: 30000
      },
      `${session.key} goto writer`
    );
    await session.page.waitForLoadState("networkidle").catch(() => {});

    const currentUrl = session.page.url();
    this.onLog(`${session.key} writer page result: ${currentUrl}`);
    return currentUrl;
  }

  async minimizePageWindow(page) {
    try {
      const cdp = await page.context().newCDPSession(page);
      const { windowId } = await cdp.send("Browser.getWindowForTarget");
      await cdp.send("Browser.setWindowBounds", {
        windowId,
        bounds: { windowState: "minimized" }
      });
    } catch (_error) {
      // ignore
    }
  }

  async dismissBlockingPopups(page) {
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(200);

    const genericSelectors = [
      ...(selectors.popupCloseButtons?.selectors || []),
      "button[aria-label*='닫기']",
      "button:has-text('닫기')",
      "button:has-text('취소')",
      "button:has-text('나중에')",
      "[role='dialog'] button"
    ];

    for (const selector of genericSelectors) {
      for (const context of this.getSearchContexts(page)) {
        const locator = context.locator(selector);
        const count = await locator.count().catch(() => 0);

        for (let index = 0; index < count; index += 1) {
          const item = locator.nth(index);
          const visible = await item.isVisible().catch(() => false);
          if (!visible) {
            continue;
          }

          const text = ((await item.textContent().catch(() => "")) || "").trim();
          if (text.includes("발행")) {
            continue;
          }

          await item.click().catch(async () => {
            await item.click({ force: true }).catch(() => {});
          });
          this.onLog(`팝업 닫기를 시도했습니다: ${selector}`);
          await sleep(300);
        }
      }
    }
  }

  async dismissDraftContinuePopup(page) {
    for (const context of this.getSearchContexts(page)) {
      const popupRoot = context.locator(".se-popup-container.__se-pop-layer").first();
      const popupVisible = await popupRoot.isVisible().catch(() => false);
      if (!popupVisible) {
        continue;
      }

      const titleVisible = await popupRoot
        .locator(".se-popup-title")
        .filter({ hasText: "작성 중인 글이 있습니다" })
        .first()
        .isVisible()
        .catch(() => false);

      if (!titleVisible) {
        continue;
      }

      const cancelCandidates = [
        popupRoot.locator("button.se-popup-button.se-popup-button-cancel").first(),
        popupRoot.locator(".se-popup-button-container button.se-popup-button-cancel").first(),
        context.locator(selectors.draftCancelButton.selectors[0]).first(),
        context.getByRole("button", { name: "취소" }).first()
      ];

      for (const locator of cancelCandidates) {
        const count = await locator.count().catch(() => 0);
        if (!count) {
          continue;
        }

        const visible = await locator.isVisible().catch(() => false);
        if (!visible) {
          continue;
        }

        await locator.click().catch(async () => {
          await locator.click({ force: true }).catch(() => {});
        });
        this.onLog("작성 중인 글이 있습니다 팝업에서 취소를 눌렀습니다.");
        await sleep(500);
        return true;
      }
    }

    return false;
  }

  async openWriter(account) {
    const session = await this.ensureSession(account);
    session.page = this.getActivePage(session.context) || session.page;
    if (!this.headlessMode) {
      await this.centerPageWindow(session.page);
      await session.page.bringToFront().catch(() => {});
    }

    this.onLog(`${session.key} trying direct move to writer page.`);
    const initialWriterUrl = await this.navigateToWriter(session);

    if (this.isLoginUrl(initialWriterUrl)) {
      this.onLog(`${session.key} login check required. retrying writer page after auth.`);
      await this.ensureAuthenticated(account);
      session.page = this.getActivePage(session.context) || session.page;
      if (!this.headlessMode) {
        await this.centerPageWindow(session.page);
        await session.page.bringToFront().catch(() => {});
      }
      const finalWriterUrl = await this.navigateToWriter(session);
      if (this.isLoginUrl(finalWriterUrl)) {
        throw new Error("Reached writer page while still logged out.");
      }
    }

    this.onLog(`${session.key} dismissing popups and waiting editor ready.`);
    await this.dismissDraftContinuePopup(session.page);
    await this.dismissBlockingPopups(session.page);
    await this.dismissDraftContinuePopup(session.page);
    await this.waitForEditorReady(session.page);
    await this.dismissDraftContinuePopup(session.page);
    await this.debugFrames(session.page);
    this.onLog(`${session.key} writer page is ready.`);

    if (this.headlessMode) {
      await this.movePageWindowOffscreen(session.page);
      this.onLog(`${session.key} headless mode window hidden (offscreen).`);
    } else if (this.backgroundMode && (!this.headlessMode || Boolean(session.preserveSessionAfterLogin))) {
      await this.minimizePageWindow(session.page);
      this.onLog(`${session.key} window moved to background.`);
    }
    return session;
  }

  async centerPageWindow(page, preferredWidth = 1280, preferredHeight = 900) {
    try {
      const cdp = await page.context().newCDPSession(page);
      const { windowId } = await cdp.send("Browser.getWindowForTarget");
      const metrics = await page
        .evaluate(() => ({
          width: window.screen?.availWidth || window.innerWidth || 1920,
          height: window.screen?.availHeight || window.innerHeight || 1080
        }))
        .catch(() => ({ width: 1920, height: 1080 }));

      const screenWidth = Math.max(800, Number(metrics?.width) || 1920);
      const screenHeight = Math.max(600, Number(metrics?.height) || 1080);
      const width = Math.min(Math.max(960, Number(preferredWidth) || 1280), screenWidth);
      const height = Math.min(Math.max(700, Number(preferredHeight) || 900), screenHeight);
      const left = Math.max(0, Math.floor((screenWidth - width) / 2));
      const top = Math.max(0, Math.floor((screenHeight - height) / 2));

      await cdp.send("Browser.setWindowBounds", {
        windowId,
        bounds: { windowState: "normal", left, top, width, height }
      });
    } catch (_error) {
      // ignore
    }
  }

  async prepareAccountsForManualLogin(accounts = [], options = {}) {
    this.backgroundMode = options.backgroundMode !== false;
    this.headlessMode = false;

    const enabledAccounts = (accounts || []).filter((account) => account?.enabled);
    for (const account of enabledAccounts) {
      const label = account?.label || account?.id || "account";
      this.onLog(`${label} 계정 수동 로그인 준비를 시작합니다.`);
      const session = await this.openWriter(account);
      session.manualLoginPrepared = true;
      session.preserveSessionAfterLogin = true;
      this.onLog(`${label} 계정 수동 로그인 확인 완료. 글쓰기 페이지 준비됨.`);
      if (this.backgroundMode && !Boolean(options.headlessMode)) {
        await this.minimizePageWindow(session.page);
      }
    }
  }

  async movePageWindowOffscreen(page) {
    try {
      const cdp = await page.context().newCDPSession(page);
      const { windowId } = await cdp.send("Browser.getWindowForTarget");
      await cdp.send("Browser.setWindowBounds", {
        windowId,
        bounds: { left: -32000, top: 0, width: 1280, height: 900, windowState: "normal" }
      });
    } catch (_error) {
      // ignore
    }
  }

  collectLocalImages(category) {
    const projectRoot = path.resolve(__dirname, "..", "..");
    const imageRoot = path.join(projectRoot, "storage", "images");
    if (!fs.existsSync(imageRoot)) {
      return [];
    }

    const allowed = new Set([".jpg", ".jpeg", ".png", ".webp"]);
    const matches = [];

    function walk(dirPath) {
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
        } else if (allowed.has(path.extname(entry.name).toLowerCase())) {
          matches.push(fullPath);
        }
      }
    }

    const categoryRegex = new RegExp(escapeRegExp(category), "i");
    walk(imageRoot);
    const prioritized = matches.filter((filePath) => categoryRegex.test(filePath));
    return prioritized.length ? prioritized : matches;
  }

  createTestPost(job, payload) {
    const categoryText = {
      entertainment: "Entertainment",
      economy: "Economy"
    }[job.category] || job.category;

    const imagePool = this.collectLocalImages(job.category);
    const shoppingLinks = (payload.shoppingLinks || []).filter(Boolean);

    return {
      title: `${categoryText} test post ${job.index + 1}`,
      sections: [
        {
          subtitle: `${categoryText} first point`,
          body: "Did you notice how quickly this topic started moving through the feed today? The main point is that readers react faster when the key detail appears in the opening lines.",
          image: imagePool[0] || "",
          shoppingLink: shoppingLinks[0] || ""
        },
        {
          subtitle: `${categoryText} second point`,
          body: "Another point is that short lines and steady pacing make the story easier to stay with on mobile. The final point is that structured paragraphs make repeated publishing and review much more reliable.",
          image: imagePool[1] || "",
          shoppingLink: shoppingLinks[1] || ""
        },
        {
          subtitle: `${categoryText} third point`,
          body: "Readers react strongly when the headline and the first few lines align clearly. That is why the section order should stay predictable.",
          image: imagePool[2] || "",
          shoppingLink: shoppingLinks[2] || ""
        },
        {
          subtitle: `${categoryText} fourth point`,
          body: "A stable writing structure reduces editing mistakes during repeated publishing. It also makes image and link insertion easier to verify.",
          image: imagePool[3] || "",
          shoppingLink: shoppingLinks[3] || ""
        }
      ]
    };
  }

  async resolveTitleTarget(page) {
    const context = await this.waitForEditorReady(page);
    const titleCandidates = [
      "p.se-text-paragraph:has(span.se-fs32)",
      "p.se-text-paragraph:has(span.__se_placeholder)",
      "span.__se_placeholder",
      "p.se-text-paragraph"
    ];

    for (const selector of titleCandidates) {
      const locator = context.locator(selector).first();
      const count = await locator.count().catch(() => 0);
      if (!count) {
        continue;
      }
      const visible = await locator.isVisible().catch(() => false);
      if (!visible) {
        continue;
      }
      this.onLog(`제목 입력 대상 선택: ${selector}`);
      return { context, locator };
    }

    throw new Error("제목 입력 대상을 찾지 못했습니다.");
  }

  async resolveBodyTarget(page) {
    const context = await this.waitForEditorReady(page);
    const paragraphLocator = context.locator("div.se-module-text p.se-text-paragraph, div.se-module.se-module-text p.se-text-paragraph");
    const paragraphCount = await paragraphLocator.count().catch(() => 0);

    if (paragraphCount > 0) {
      for (let index = paragraphCount - 1; index >= 0; index -= 1) {
        const candidate = paragraphLocator.nth(index);
        const visible = await candidate.isVisible().catch(() => false);
        if (!visible) {
          continue;
        }

        const className = ((await candidate.getAttribute("class").catch(() => "")) || "").trim();
        const text = ((await candidate.textContent().catch(() => "")) || "").trim();
        const hasLargeTitleSpan = await candidate.locator("span.se-fs32").count().catch(() => 0);
        const hasPlaceholder = await candidate.locator("span.__se_placeholder").count().catch(() => 0);

        if (text === "제목" || hasLargeTitleSpan > 0 || hasPlaceholder > 0 || className.includes("se-title")) {
          continue;
        }

        this.onLog(`본문 입력 대상 선택: 마지막 paragraph index ${index}`);
        return { context, locator: candidate };
      }
    }

    const editables = context.locator("[contenteditable='true']");
    const editableCount = await editables.count().catch(() => 0);
    if (editableCount > 0) {
      const editable = editables.nth(editableCount - 1);
      this.onLog("본문 입력 대상 선택: 마지막 contenteditable");
      return { context, locator: editable };
    }

    throw new Error("본문 입력 대상을 찾지 못했습니다.");
  }

  async typeTitle(page, title) {
    const { locator } = await this.resolveTitleTarget(page);
    await locator.click({ force: true }).catch(() => {});
    await page.keyboard.press("Control+A").catch(() => {});
    await page.keyboard.type(title, { delay: 20 });
    await page.keyboard.press("Enter").catch(() => {});
    await sleep(300);
    this.onLog(`제목 입력 완료: ${title}`);
  }

  async applyVerticalQuoteSubtitle(page) {
    await this.clickConfigured(page, "insertPointMarker");
    await sleep(900);
    const menuAppeared = await this.waitForInsertMenu(page);
    if (!menuAppeared) {
      this.onLog("삽입 메뉴가 열리지 않아 인용구 버튼을 직접 탐색합니다.");
    }
    await this.clickConfigured(page, "insertQuotationMenu");
    await sleep(300);
    await this.clickConfigured(page, "insertQuotationLine");
    await sleep(300);
    this.onLog("소제목 인용구 버티컬 라인 스타일을 적용했습니다.");
  }

  async waitForInsertMenu(page, timeoutMs = 3000) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      for (const context of this.getSearchContexts(page)) {
        const buttons = context.locator(
          "button.se-insert-menu-button, button[data-group='insertMenu'], .se-insert-menu-button-quotation"
        );
        const count = await buttons.count().catch(() => 0);
        if (count > 0) {
          return true;
        }
      }
      await sleep(150);
    }
    return false;
  }

  async applyBodyFormat(page) {
    await this.prepareBodyInsertionPoint(page);
    await this.clickConfigured(page, "textFormatOpen");
    await sleep(250);
    await this.clickConfigured(page, "textFormatBodyOption");
    await sleep(250);
    await this.clickConfigured(page, "fontSizeOpen");
    await sleep(250);
    await this.clickConfigured(page, "fontSize19Option");
    await sleep(350);
    this.onLog("본문 스타일을 본문 / 19pt로 적용했습니다.");
  }

  async clickFirstVisibleSelector(page, selectorList) {
    for (const selector of selectorList) {
      for (const context of this.getSearchContexts(page)) {
        const locator = context.locator(selector).first();
        const count = await locator.count().catch(() => 0);
        if (!count) {
          continue;
        }
        const visible = await locator.isVisible().catch(() => false);
        if (!visible) {
          continue;
        }
        await locator.click().catch(async () => {
          await locator.click({ force: true });
        });
        return true;
      }
    }
    return false;
  }

  async clickFirstSelectorForce(page, selectorList) {
    for (const selector of selectorList) {
      for (const context of this.getSearchContexts(page)) {
        const locator = context.locator(selector).first();
        const count = await locator.count().catch(() => 0);
        if (!count) {
          continue;
        }
        await locator.click({ force: true }).catch(() => {});
        return true;
      }
    }
    return false;
  }

  async setParagraphAlignment(page, value, maxAttempts = 3) {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const toggle = await this.findLocator(page, {
        selectors: [
          "div.se-property-toolbar-drop-down-container[data-name='align'] button.se-property-toolbar-drop-down-button[data-name='align-drop-down-with-justify']",
          "button.se-property-toolbar-drop-down-button[data-name='align-drop-down-with-justify']",
          "button[data-group='propertyToolbar'][data-name='align-drop-down-with-justify']"
        ]
      }, { visibleOnly: true }).catch(() => null);

      if (!toggle) {
        await sleep(120);
        continue;
      }

      const expanded = await toggle.getAttribute("aria-expanded").catch(() => "false");
      if (expanded !== "true") {
        await toggle.click({ force: true }).catch(() => {});
      } else {
        // Keep behavior identical for left/center: always open from the toggle step.
        await toggle.click({ force: true }).catch(() => {});
        await sleep(60);
        await toggle.click({ force: true }).catch(() => {});
      }

      await sleep(150);
      const clicked = await this.clickFirstSelectorForce(page, [
        `button[data-group='propertyToolbar'][data-role='option'][data-value='${value}']`,
        value === "center"
          ? "button.se-toolbar-option-align-center-button"
          : value === "left"
            ? "button.se-toolbar-option-align-left-button"
            : value === "right"
              ? "button.se-toolbar-option-align-right-button"
              : "button.se-toolbar-option-align-justify-button"
      ]);

      if (!clicked) {
        await sleep(120);
        continue;
      }

      const selected = await this.isAlignmentSelected(page, value);
      if (selected) {
        return true;
      }
      await sleep(120);
    }

    return false;
  }

  async isAlignmentSelected(page, value) {
    const selectors = [
      `button[data-group='propertyToolbar'][data-role='option'][data-value='${value}'][aria-current='true']`,
      value === "left"
        ? "button.se-toolbar-option-align-left-button.se-is-selected"
        : "button.se-toolbar-option-align-center-button.se-is-selected"
    ];
    for (const selector of selectors) {
      for (const context of this.getSearchContexts(page)) {
        const locator = context.locator(selector).first();
        const count = await locator.count().catch(() => 0);
        if (!count) {
          continue;
        }
        const visible = await locator.isVisible().catch(() => false);
        if (visible) {
          return true;
        }
      }
    }
    return false;
  }

  async insertFtcDisclosure(page, disclosureText) {
    const text = String(disclosureText || FTC_DISCLOSURE_TEXT).trim();
    if (!text) {
      return;
    }

    await this.applyBodyFormat(page);
    await this.prepareBodyInsertionPoint(page);

    const centered = await this.setParagraphAlignment(page, "center", 2);
    if (!centered) {
      this.onLog("공정위 문구 가운데 정렬 버튼을 찾지 못해 기본 정렬로 입력합니다.");
    }

    await page.keyboard.type(text, { delay: 18 });
    await page.keyboard.press("Enter").catch(() => {});
    await page.keyboard.press("Enter").catch(() => {});
    await sleep(180);
    await this.prepareBodyInsertionPoint(page).catch(() => {});
    const leftAligned = await this.setParagraphAlignment(page, "left", 2).catch(() => false);
    this.onLog("공정위 문구 입력 및 가운데 정렬을 적용했습니다.");
  }

  async __legacy_typeSubtitle(page, subtitle) {
    await this.applyVerticalQuoteSubtitle(page);
    const { locator } = await this.resolveBodyTarget(page);
    await locator.click({ force: true }).catch(() => {});
    await page.keyboard.type(subtitle, { delay: 18 });
    await page.keyboard.press("ArrowDown").catch(() => {});
    await page.keyboard.press("ArrowDown").catch(() => {});
    await page.keyboard.press("Enter").catch(() => {});
    await sleep(250);
    this.onLog(`소제목 입력 완료: ${subtitle}`);
    this.onLog("버티컬 라인 블록에서 본문 블록으로 이동했습니다.");
  }

  async __legacy_typeBody(page, bodyText) {
    await this.applyBodyFormat(page);
    const { locator } = await this.resolveBodyTarget(page);
    await locator.click({ force: true }).catch(() => {});

    const sentenceGroups = groupSentences(splitIntoSentences(bodyText), 2);
    for (const line of sentenceGroups) {
      await page.keyboard.type(line, { delay: 15 });
      await page.keyboard.press("Enter").catch(() => {});
      await page.keyboard.press("Enter").catch(() => {});
    }

    this.onLog(`본문 입력 완료: ${sentenceGroups.length}개 단락`);
  }

  async __legacy_moveToNextSection(page) {
    const { locator } = await this.resolveBodyTarget(page);
    await locator.click({ force: true }).catch(() => {});
    await page.keyboard.press("Enter").catch(() => {});
    await page.keyboard.press("Enter").catch(() => {});
    await page.keyboard.press("Enter").catch(() => {});
    await sleep(250);
    this.onLog("다음 문단 시작을 위해 빈 줄 3개를 추가했습니다.");
  }

  async __legacy_moveToNextSection2(page) {
    await this.prepareBodyInsertionPoint(page);
    await page.keyboard.press("Enter").catch(() => {});
    await page.keyboard.press("Enter").catch(() => {});
    await page.keyboard.press("Enter").catch(() => {});
    await sleep(250);
    this.onLog("다음 문단 시작을 위해 빈 줄 3개를 추가했습니다.");
  }

  async countParagraphs(page) {
    const context = await this.waitForEditorReady(page);
    return context.locator("p.se-text-paragraph").count().catch(() => 0);
  }

  async resolveBodyTarget(page) {
    const context = await this.waitForEditorReady(page);
    const paragraphs = context.locator("div.se-module-text p.se-text-paragraph, div.se-module.se-module-text p.se-text-paragraph, p.se-text-paragraph");
    const count = await paragraphs.count().catch(() => 0);

    for (let index = count - 1; index >= 0; index -= 1) {
      const candidate = paragraphs.nth(index);
      const visible = await candidate.isVisible().catch(() => false);
      if (!visible) {
        continue;
      }

      const text = ((await candidate.textContent().catch(() => "")) || "").trim();
      const hasLargeTitleSpan = await candidate.locator("span.se-fs32").count().catch(() => 0);
      const hasPlaceholder = await candidate.locator("span.__se_placeholder").count().catch(() => 0);

      if (text === "제목" || hasLargeTitleSpan > 0 || hasPlaceholder > 0) {
        continue;
      }

      this.onLog(`본문 입력 대상 선택: 마지막 paragraph index ${index}`);
      return { context, locator: candidate };
    }

    const editables = context.locator("[contenteditable='true']");
    const editableCount = await editables.count().catch(() => 0);
    if (editableCount > 0) {
      const editable = editables.nth(editableCount - 1);
      this.onLog("본문 입력 대상 선택: 마지막 contenteditable");
      return { context, locator: editable };
    }

    throw new Error("본문 입력 대상을 찾지 못했습니다.");
  }

  async resolveQuoteTarget(page, previousCount = 0) {
    const context = await this.waitForEditorReady(page);
    const quotes = context.locator("div.se-module.se-module-text.__se-unit.se-quote, div.se-module-text.__se-unit.se-quote, div.se-quote");
    const startedAt = Date.now();

    while (Date.now() - startedAt < 5000) {
      const quoteCount = await quotes.count().catch(() => 0);
      if (quoteCount > 0) {
        const quote = quotes.nth(quoteCount - 1);
        const visible = await quote.isVisible().catch(() => false);
        if (!visible) {
          await sleep(150);
          continue;
        }

        const paragraph = quote.locator("p.se-text-paragraph").first();
        const paragraphVisible = await paragraph.isVisible().catch(() => false);
        if (!paragraphVisible) {
          await sleep(150);
          continue;
        }

          this.onLog(`버티컬 라인 입력 대상 선택: se-quote block index ${quoteCount - 1}`);
          return { context, locator: paragraph };
      }

      await sleep(150);
    }
    throw new Error("버티컬 라인 입력용 se-quote 문단을 찾지 못했습니다.");
  }

  async prepareBodyInsertionPoint(page) {
    const { locator } = await this.resolveBodyTarget(page);
    await locator.click({ force: true }).catch(() => {});
    await page.keyboard.press("End").catch(() => {});
    await sleep(150);
    return locator;
  }

  async typeSubtitle(page, subtitle) {
    const previousCount = await this.countParagraphs(page);
    await this.applyVerticalQuoteSubtitle(page);
    const { locator } = await this.resolveQuoteTarget(page, previousCount);
    await locator.click({ force: true }).catch(() => {});
    await page.keyboard.type(subtitle, { delay: 18 });
    await sleep(500);
    await page.keyboard.press("ArrowDown").catch(() => {});
    await sleep(250);
    await page.keyboard.press("ArrowDown").catch(() => {});
    await sleep(250);
    await page.keyboard.press("Enter").catch(() => {});
    await sleep(250);
    await this.prepareBodyInsertionPoint(page);
    this.onLog(`소제목 입력 완료: ${subtitle}`);
    this.onLog("버티컬 라인 블록에서 본문 블록으로 이동했습니다.");
  }

  async typeBody(page, bodyText, accountLabel = "") {
    this.ensureNotStopped(accountLabel);
    await this.applyBodyFormat(page);
    await this.prepareBodyInsertionPoint(page);
    const alignedLeft = await this.setParagraphAlignment(page, "left").catch(() => false);
    if (!alignedLeft) {
      this.onLog("본문 입력 전 왼쪽 정렬 적용을 확인하지 못했습니다.");
    }

    const sentenceGroups = groupSentences(splitIntoSentences(bodyText), 2);
    for (const line of sentenceGroups) {
      this.ensureNotStopped(accountLabel);
      await page.keyboard.type(line, { delay: 15 });
      await page.keyboard.press("Enter").catch(() => {});
      await page.keyboard.press("Enter").catch(() => {});
    }

    this.onLog(`본문 입력 완료: ${sentenceGroups.length}개 단락`);
  }

  async moveToNextSection(page) {
    await this.prepareBodyInsertionPoint(page);
    await page.keyboard.press("Enter").catch(() => {});
    await page.keyboard.press("Enter").catch(() => {});
    await page.keyboard.press("Enter").catch(() => {});
    await page.keyboard.press("Enter").catch(() => {});
    await sleep(250);
    this.onLog("다음 문단 시작을 위해 빈 줄 4개를 추가했습니다.");
  }

  async waitForImageInsertion(page) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < 6000) {
      for (const context of this.getSearchContexts(page)) {
        const imageLikeCount = await context
          .locator("img, .se-image-resource, .se-module-image, .se-section-image")
          .count()
          .catch(() => 0);
        if (imageLikeCount > 0) {
          this.onLog("이미지 삽입이 에디터에 반영된 것을 확인했습니다.");
          return true;
        }
      }
      await sleep(300);
    }

    this.onLog("이미지 삽입 반영 대기 시간이 초과되었습니다.");
    return false;
  }

  async clickLastInsertedImage(page) {
    const context = await this.waitForEditorReady(page);
    const candidates = context.locator("img.se-image-resource, .se-module-image img, img");
    const count = await candidates.count().catch(() => 0);
    if (!count) {
      return false;
    }

    for (let index = count - 1; index >= 0; index -= 1) {
      const image = candidates.nth(index);
      const visible = await image.isVisible().catch(() => false);
      if (!visible) {
        continue;
      }
      await image.click({ force: true }).catch(() => {});
      await sleep(150);
      return true;
    }

    return false;
  }

  async applyImageDocumentFit(page) {
    const selected = await this.clickLastInsertedImage(page).catch(() => false);
    if (!selected) {
      return false;
    }

    let applied = false;
    try {
      await this.clickConfigured(page, "imageArrangementFitButton");
      await sleep(180);
      applied = true;
    } catch (_error) {
      applied = false;
    }

    if (!applied) {
      for (const context of this.getSearchContexts(page)) {
        const changed = await context.evaluate(() => {
          const buttons = Array.from(
            document.querySelectorAll(
              "button.se-object-arrangement-fit-toolbar-button[data-value='fit'], button[data-log='ct.arrfit'], button[data-value='fit']"
            )
          );
          const target = buttons.find((button) => {
            const element = button;
            return element instanceof HTMLElement && element.offsetParent !== null;
          });
          if (!target) {
            return false;
          }
          target.click();
          return true;
        }).catch(() => false);
        if (changed) {
          applied = true;
          break;
        }
      }
    }

    if (applied) {
      this.onLog("이미지 배치 적용: 문서 너비");
    }
    return applied;
  }

  async applyImageWidth(page, width = 600) {
    const targetWidth = Number(width) || 600;
    const selected = await this.clickLastInsertedImage(page).catch(() => false);
    if (!selected) {
      this.onLog(`이미지 크기 ${targetWidth} 적용 건너뜀: 대상 이미지를 찾지 못했습니다.`);
      return false;
    }

    let appliedByToolbar = false;
    try {
      await this.clickConfigured(page, "imageResizeToggle");
      await sleep(160);
      const input = await this.findLocator(page, selectors.imageResizeWidthInput, { visibleOnly: true });
      await input.click({ force: true }).catch(() => {});
      await input.fill("").catch(() => {});
      await input.type(String(targetWidth), { delay: 12 }).catch(() => {});
      await input.dispatchEvent("input").catch(() => {});
      await input.dispatchEvent("change").catch(() => {});
      await sleep(120);
      await this.clickConfigured(page, "imageResizeApplyButton");
      appliedByToolbar = true;
    } catch (_error) {
      appliedByToolbar = false;
    }

    if (!appliedByToolbar) {
      for (const context of this.getSearchContexts(page)) {
        const changed = await context.evaluate((target) => {
          const images = Array.from(document.querySelectorAll("img.se-image-resource, .se-module-image img, img"));
          for (let index = images.length - 1; index >= 0; index -= 1) {
            const image = images[index];
            if (!(image instanceof HTMLElement)) {
              continue;
            }
            const rect = image.getBoundingClientRect();
            if (!rect.width || !rect.height) {
              continue;
            }
            if (rect.width < 80 || rect.height < 80) {
              continue;
            }
            image.setAttribute("width", String(target));
            image.style.width = `${target}px`;
            return true;
          }
          return false;
        }, targetWidth).catch(() => false);
        if (changed) {
          break;
        }
      }
    }

    await sleep(180);
    this.onLog(`이미지 크기 고정: width ${targetWidth}`);
    return true;
  }

  async finalizeImageAfterUpload(page) {
    await sleep(800);
    await this.waitForImageInsertion(page);
    await this.applyImageDocumentFit(page).catch(() => {});
    await this.applyImageWidth(page, 600).catch(() => {});
    await page.keyboard.press("Enter").catch(() => {});
    await page.keyboard.press("Enter").catch(() => {});
    await sleep(250);
  }

  async publish(page, job) {
    this.onLog(`${job.id} 발행 팝업을 엽니다.`);
    await this.clickConfigured(page, "publishOpenButton");

    if (job.publishMode === "immediate") {
      this.onLog(`${job.id} 즉시발행 모드로 진행합니다.`);
    } else if (false && job.scheduledAt) {
      this.onLog(`${job.id} 예약발행 시간을 설정합니다.`);
      const parts = formatScheduleParts(job.scheduledAt);
      await this.clickConfigured(page, "scheduleRadio");
      const dateInput = await this.findLocator(page, selectors.scheduleDateInput, { visibleOnly: true });
      const hourSelect = await this.findLocator(page, selectors.scheduleHourSelect, { visibleOnly: true });
      const minuteSelect = await this.findLocator(page, selectors.scheduleMinuteSelect, { visibleOnly: true });
      await dateInput.click({ force: true }).catch(() => {});
      await dateInput.evaluate((element, value) => {
        element.value = value;
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
      }, parts.date).catch(() => {});
      await hourSelect.selectOption(parts.hour);
      await minuteSelect.selectOption(parts.minute);
    }

    await this.clickConfigured(page, "publishButton");
    this.onLog(`${job.id} 발행 요청을 제출했습니다.`);
    return {
      submittedAt: new Date().toISOString()
    };
  }

  async saveDraft(page, job) {
    this.onLog(`${job.id} 임시 저장을 진행합니다.`);
    await this.clickConfigured(page, "saveDraftButton");
    await sleep(300);
    this.onLog(`${job.id} 임시 저장 요청을 제출했습니다.`);
    return {
      submittedAt: new Date().toISOString()
    };
  }

  extractBlogIdFromWriterUrl(url) {
    const value = String(url || "").trim();
    if (!value) {
      return "";
    }
    try {
      const parsed = new URL(value);
      const queryBlogId = String(parsed.searchParams.get("blogId") || "").trim();
      if (queryBlogId) {
        return queryBlogId;
      }
      const pathname = String(parsed.pathname || "").replace(/^\/+/, "");
      if (pathname && !pathname.includes("/") && !pathname.endsWith(".naver")) {
        return pathname;
      }
      return "";
    } catch {
      return "";
    }
  }

  async resolveOwnBlogId(session, account) {
    const cacheKey = session?.key || account?.label || account?.id || "default";
    const cached = this.ownBlogIdCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const fallbackAccountId = String(account?.id || "").trim();
    const page = await session.context.newPage();
    page.setDefaultTimeout(15000);
    try {
      await this.safeGoto(
        page,
        "https://m.blog.naver.com/MyBlog.naver",
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${cacheKey} resolve-own-blog`
      );
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(600);

      const fromMyBlog = this.extractBlogIdFromWriterUrl(page.url());
      const extracted = await page.evaluate(() => {
        const out = [];
        const seen = new Set();
        const push = (href) => {
          try {
            const absolute = new URL(String(href || "").trim(), window.location.href).toString();
            const byQuery = absolute.match(/[?&]blogId=([^&#]+)/i);
            if (byQuery?.[1]) {
              const id = decodeURIComponent(byQuery[1]).trim();
              if (id && !seen.has(id)) {
                seen.add(id);
                out.push(id);
              }
            }
            const byPath = absolute.match(/m\.blog\.naver\.com\/([^/?#]+)/i);
            if (byPath?.[1]) {
              const id = decodeURIComponent(byPath[1]).trim();
              if (id && !seen.has(id) && id.toLowerCase() !== "myblog.naver") {
                seen.add(id);
                out.push(id);
              }
            }
          } catch {
          }
        };

        const selectors = [
          "a[href*='blogId=']",
          "a[href*='m.blog.naver.com/']",
          "a[href*='PostList.naver']",
          "a[href*='PostView.naver']"
        ];
        for (const selector of selectors) {
          const nodes = Array.from(document.querySelectorAll(selector));
          for (const node of nodes) {
            push(node.getAttribute("href"));
          }
          if (out.length >= 10) {
            break;
          }
        }
        return out;
      });

      const blogId = fromMyBlog || extracted[0] || fallbackAccountId || "";
      if (blogId) {
        this.ownBlogIdCache.set(cacheKey, blogId);
      }
      return blogId;
    } catch (error) {
      this.onLog(`내 블로그 ID 확인 실패: ${error.message}`);
      return fallbackAccountId;
    } finally {
      await page.close().catch(() => {});
    }
  }

  async legacyFetchRecentBlogPostLinksV1(session, account, maxLinks = 3) {
    const blogId = await this.resolveOwnBlogId(session, account);
    if (!blogId) {
      this.onLog("최근 글 링크 수집 건너뜀: blogId를 찾지 못했습니다.");
      return [];
    }

    const page = await session.context.newPage();
    page.setDefaultTimeout(15000);
    const targetUrl = `https://m.blog.naver.com/${blogId}?tab=1`;
    const links = [];

    try {
      await this.safeGoto(
        page,
        targetUrl,
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${session?.key || "session"} fetch-recent-links`
      );
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(800);

      const extracted = await page.evaluate((expectedBlogId) => {
        const out = [];
        const seen = new Set();
        const push = (href) => {
          try {
            const absolute = new URL(String(href || "").trim(), window.location.href).toString();
            if (!/PostView\.naver/i.test(absolute) && !/m\.blog\.naver\.com\/[^/?#]+\/\d+/i.test(absolute)) {
              return;
            }
            if (expectedBlogId && !absolute.includes(`blogId=${expectedBlogId}`) && !absolute.includes(`m.blog.naver.com/${expectedBlogId}/`)) {
              return;
            }
            if (seen.has(absolute)) {
              return;
            }
            seen.add(absolute);
            out.push(absolute);
          } catch {
          }
        };

        // 모바일 목록 카드(.card__reUkU) 기준으로 최신글 순서대로 수집
        const cards = Array.from(document.querySelectorAll("div.card__reUkU"));
        for (const card of cards) {
          const primary =
            card.querySelector("a.link__Vqgpc[href]") ||
            card.querySelector("a.link__Awlz5[href]") ||
            card.querySelector("a[href*='PostView.naver'][href]");
          if (!primary) {
            continue;
          }
          push(primary.getAttribute("href"));
          if (out.length >= 10) {
            break;
          }
        }

        // 카드 셀렉터로 못 찾은 경우에만 최소한의 폴백
        if (!out.length) {
          const fallbackNodes = Array.from(
            document.querySelectorAll("a.link__Vqgpc[href], a.link__Awlz5[href], a[href*='PostView.naver'][href]")
          );
          for (const node of fallbackNodes) {
            push(node.getAttribute("href"));
            if (out.length >= 10) {
              break;
            }
          }
        }

        return out;
      }, blogId);

      links.push(...extracted.slice(0, Math.max(1, Number(maxLinks) || 3)));
      this.onLog(`최근 글 링크 수집 완료: ${links.length}개`);
      return links;
    } catch (error) {
      this.onLog(`최근 글 링크 수집 실패: ${error.message}`);
      return [];
    } finally {
      await page.close().catch(() => {});
    }
  }

  async legacyInsertRecentLinksSectionV1(page, links, accountLabel = "") {
    const validLinks = (links || [])
      .map((item) => String(item || "").trim())
      .filter((item) => /^https?:\/\//i.test(item))
      .slice(0, 3);

    if (!validLinks.length) {
      return;
    }

    this.ensureNotStopped(accountLabel);
    await this.moveToNextSection(page);
    await this.typeSubtitle(page, "함께보면 좋은 글 / 소식");
    await this.insertShoppingLinks(page, validLinks, accountLabel);
  }


  async publishJob(session, account, job, payload, generated) {
    this.ensureNotStopped(account?.label || "");
    const page = session.page;
    const intermediate = generated?.intermediate;
    const imagePool = (intermediate?.imagePool || [])
      .map((item) => ({
        localPath: item?.localPath || ""
      }))
      .filter((item) => item.localPath);
    const csvShoppingLinks = Array.from(
      new Set(
        (payload.shoppingLinks || [])
          .map((item) => String(item || "").trim())
          .filter((item) => /^https?:\/\//i.test(item))
      )
    );
    let csvShoppingIndex = 0;

    const post = intermediate
      ? {
          title: intermediate.title || `자동 생성 글 ${job.index + 1}`,
          sections: (intermediate.sections || []).map((section) => ({
            subtitle: section.subtitle || "",
            body: section.body || "",
            image: "",
            shoppingLink: section.shoppingLink || ""
          }))
        }
      : this.createTestPost(job, payload);

    await this.dismissBlockingPopups(page);
    await this.dismissDraftContinuePopup(page);

    this.onLog(`${job.id} 제목 입력을 시작합니다.`);
    await this.typeTitle(page, post.title);
    if (csvShoppingLinks.length > 0) {
      await this.insertFtcDisclosure(page, intermediate?.disclosure || FTC_DISCLOSURE_TEXT);
    }

    for (let index = 0; index < post.sections.length; index += 1) {
      this.ensureNotStopped(account?.label || "");
      const section = post.sections[index];
      const resolvedImage = imagePool[index] || imagePool[0] || null;

      if (index > 0) {
        await this.moveToNextSection(page);
      }

      if (section.subtitle) {
        this.onLog(`${job.id} 소제목 입력을 시작합니다. ${section.subtitle}`);
        await this.typeSubtitle(page, section.subtitle);
      }

      if (resolvedImage) {
        this.onLog(`${job.id} 이미지 업로드를 시작합니다.`);
        await this.uploadImages(page, [resolvedImage], account?.label || "");
      }

      this.onLog(`${job.id} 본문 입력을 시작합니다.`);
      await this.typeBody(page, section.body, account?.label || "");

      const csvLink = csvShoppingLinks[csvShoppingIndex] || "";
      if (csvLink) {
        csvShoppingIndex += 1;
        await this.insertShoppingLinks(page, [csvLink], account?.label || "");
      }
    }

    const recentLinks = await this.fetchRecentBlogPostLinks(session, account, 3);
    await this.insertRecentLinksSection(page, recentLinks, account?.label || "");

    if (payload.publishAction === "draft") {
      return await this.saveDraft(page, job);
    }

    if (!payload.skipPublish) {
      return await this.publish(page, job);
    } else {
      this.onLog(`${job.id}는 테스트 모드라 최종 발행을 건너뜁니다.`);
      return {
        submittedAt: new Date().toISOString()
      };
    }
  }

  async waitForLinkPopup(page, timeoutMs = 3000) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      try {
        const locator = await this.findLocator(page, selectors.linkUrlInput, { visibleOnly: true });
        if (locator) {
          return locator;
        }
      } catch (_error) {
      }
      await sleep(150);
    }

    throw new Error(`No selector matched for ${JSON.stringify(selectors.linkUrlInput.selectors)}`);
  }

  async insertShoppingLinks(page, links, accountLabel = "") {
    for (const link of links) {
      this.ensureNotStopped(accountLabel);
      const normalizedLink = String(link || "").trim();
      if (!/^https?:\/\//i.test(normalizedLink)) {
        this.onLog(`링크 입력 건너뜀: 유효한 CSV URL이 아닙니다. ${normalizedLink || "빈 값"}`);
        continue;
      }

      await this.prepareBodyInsertionPoint(page);
      await this.clickConfigured(page, "linkButton");
      await sleep(300);
      const locator = await this.waitForLinkPopup(page);
      await locator.click({ force: true }).catch(() => {});
      await locator.fill("").catch(() => {});
      await locator.fill(normalizedLink).catch(() => {});
      await locator.dispatchEvent("input").catch(() => {});
      await locator.dispatchEvent("change").catch(() => {});
      await sleep(350);

      const inputValue = await locator.inputValue().catch(() => "");
      if (inputValue !== normalizedLink) {
        await locator.fill("").catch(() => {});
        await sleep(120);
        await locator.type(normalizedLink, { delay: 12 }).catch(() => {});
        await locator.dispatchEvent("input").catch(() => {});
        await locator.dispatchEvent("change").catch(() => {});
        await sleep(200);
      }

      await this.clickConfigured(page, "linkSearchButton").catch(() => {});
      await sleep(500);
      await this.clickConfigured(page, "linkConfirmButton").catch(async () => {
        await locator.press("Enter").catch(() => {});
        await sleep(250);
        await this.clickConfigured(page, "linkConfirmButton").catch(() => {});
      });

      await sleep(300);
      await page.keyboard.press("Enter").catch(() => {});
      await page.keyboard.press("Enter").catch(() => {});
      await sleep(200);
      this.onLog(`링크 입력 완료: ${normalizedLink}`);
    }
  }

  async uploadImages(page, imageItems, accountLabel = "") {
    for (const rawItem of imageItems) {
      this.ensureNotStopped(accountLabel);
      const item = typeof rawItem === "string"
        ? { localPath: rawItem }
        : {
            localPath: rawItem?.localPath || ""
          };

      if (!item.localPath || !fs.existsSync(item.localPath)) {
        this.onLog(`이미지 업로드 건너뜀: 파일이 없습니다. ${item.localPath || "경로 없음"}`);
        continue;
      }

      this.onLog(`이미지 업로드 준비: ${item.localPath}`);
      await this.prepareBodyInsertionPoint(page);
      let uploaded = false;

      // Try silent upload first using existing file input to avoid native chooser UI.
      for (const context of this.getSearchContexts(page)) {
        const input = context.locator("input[type='file'][accept*='image'], input[type='file']").last();
        const count = await input.count().catch(() => 0);
        if (!count) {
          continue;
        }
        await input.setInputFiles(item.localPath).catch(() => {});
        uploaded = true;
        this.onLog(`이미지 업로드 완료(silent-input): ${path.basename(item.localPath)}`);
        break;
      }

      if (uploaded) {
        await this.finalizeImageAfterUpload(page);
        continue;
      }

      this.onLog("사진 삽입 버튼 클릭을 시도합니다.");
      await this.clickConfigured(page, "insertPointMarker");
      await sleep(500);
      const menuAppeared = await this.waitForInsertMenu(page);
      if (!menuAppeared) {
        this.onLog("삽입 메뉴가 열리지 않아 사진 버튼을 직접 탐색합니다.");
      }
      let chooserPromise = null;
      try {
        chooserPromise = page.waitForEvent("filechooser", { timeout: 1000 }).catch(() => null);
      } catch {
        chooserPromise = null;
      }
      await this.clickConfigured(page, "insertImageMenu");
      await sleep(250);

      const chooser = chooserPromise ? await chooserPromise : null;
      if (chooser) {
        await chooser.setFiles(item.localPath).catch(() => {});
        uploaded = true;
        this.onLog(`??? ??? ??(filechooser): ${path.basename(item.localPath)}`);
      }

      if (uploaded) {
        await this.finalizeImageAfterUpload(page);
        continue;
      }

      this.onLog("input[type='file']를 탐색합니다.");
      for (const context of this.getSearchContexts(page)) {
        const input = context.locator("input[type='file']").last();
        const count = await input.count().catch(() => 0);
        if (!count) {
          continue;
        }
        await input.setInputFiles(item.localPath).catch(() => {});
        uploaded = true;
        this.onLog(`이미지 업로드 완료(input): ${path.basename(item.localPath)}`);
        break;
      }

      if (!uploaded) {
        this.onLog(`이미지 업로드 실패: ${path.basename(item.localPath)}`);
        continue;
      }

      await this.finalizeImageAfterUpload(page);
    }
  }

  async runQueue({ queue, accounts, generatedPosts = {}, payload = {} }) {
    this.isRunning = true;
    this.backgroundMode = payload.backgroundMode !== false;
    this.headlessMode = Boolean(payload.headlessMode);
    const headlessPreparedAccounts = new Set();

    const prepareHeadlessAfterLogin = async (account, options = {}) => {
      if (!this.headlessMode) {
        return;
      }

      const sessionKey = account?.label || account?.id || "default";
      const force = Boolean(options.force);
      if (!sessionKey) {
        return;
      }
      if (!force && headlessPreparedAccounts.has(sessionKey)) {
        return;
      }

      const existingSession = this.sessions.get(sessionKey) || (await this.ensureSession(account));
      if (existingSession) {
        existingSession.preserveSessionAfterLogin = true;
        existingSession.manualLoginPrepared = true;
      }
      headlessPreparedAccounts.add(sessionKey);
      this.onLog(`${account.label} account session preserved after manual login. running in background-hidden mode.`);
      return;

      const originalHeadlessMode = this.headlessMode;
      const originalBackgroundMode = this.backgroundMode;
      this.onLog(`${account.label} 계정 로그인 확인 후 헤드리스 모드로 전환합니다.`);

      this.headlessMode = false;
      this.backgroundMode = false;
      try {
        await this.ensureAuthenticated(account);
        const existing = this.sessions.get(sessionKey);
        if (existing) {
          existing.preserveSessionAfterLogin = true;
          existing.headlessMode = false;
        }
        headlessPreparedAccounts.add(sessionKey);
        this.onLog(`${account.label} 계정 로그인 확인 완료, 헤드리스 실행을 시작합니다.`);
      } finally {
        this.headlessMode = originalHeadlessMode;
        this.backgroundMode = originalBackgroundMode;
      }
    };

    const resetAccountSessionForRetry = async (account) => {
      const sessionKey = account?.label || account?.id || "default";
      headlessPreparedAccounts.delete(sessionKey);
      const existing = this.sessions.get(sessionKey);
      if (existing?.context) {
        await this.closeSession(existing).catch(() => {});
      }
      this.sessions.delete(sessionKey);
      this.onLog(`${account?.label || sessionKey} 계정 세션을 재시도용으로 초기화했습니다.`);
    };

    const processAccountQueue = async (account, jobs) => {
      let firstPublishedAt = null;
      this.stoppedAccounts.delete(account.label);
      this.onLog(`${account.label} 계정 워커를 시작합니다. 작업 ${jobs.length}건`);

      for (const job of jobs) {
        if (!this.isRunning || this.stoppedAccounts.has(account.label)) {
          break;
        }

        if (!generatedPosts[job.id]?.intermediate) {
          this.onLog(`${account.label} ${job.id} 생성 결과가 없어 발행을 건너뜁니다.`);
          continue;
        }

        if (false && job.publishMode === "scheduled" && firstPublishedAt) {
          const base = new Date(firstPublishedAt);
          const offsetMinutes = Number(job.scheduledOffsetMinutes || job.index * (job.intervalMinutes || 10));
          job.scheduledAt = new Date(base.getTime() + offsetMinutes * 60 * 1000).toISOString();
          this.onLog(`${job.id} 예약 기준 시각을 1번째 글 발행 기준으로 재설정했습니다: ${job.scheduledAt}`);
        }

        let completed = false;
        while (!completed && this.isRunning) {
          try {
            await prepareHeadlessAfterLogin(account);
            const session = await this.openWriter(account);
            this.onLog(`${job.id} 준비 완료: 카테고리=${job.category}, 계정=${account.label}`);
            const publishResult = await this.publishJob(session, account, job, payload, generatedPosts[job.id]);
            if (!firstPublishedAt && job.publishMode === "immediate" && publishResult?.submittedAt) {
              firstPublishedAt = publishResult.submittedAt;
              this.onLog(`${account.label} 1번째 글 실제 발행 시각을 저장했습니다: ${firstPublishedAt}`);
            }
            this.onLog(`💡${job.index + 1}번째 글 임시저장 완료`);
            completed = true;
          } catch (error) {
            const message = String(error?.message || "");
            if (message === "STOP_REQUESTED") {
              this.onLog(`${account.label} 계정 중지 요청으로 현재 작업을 즉시 종료합니다.`);
              completed = true;
              break;
            }
            const requiresVisibleRelogin =
              this.headlessMode &&
              (/headless|manual login|nidlogin|signin|로그인/i.test(message) ||
                /수동 로그인 모드에서는 헤드리스를 사용할 수 없습니다/.test(message));

            if (requiresVisibleRelogin) {
              await resetAccountSessionForRetry(account);
              this.onLog(`${account.label} 계정 헤드리스 인증을 다시 확인합니다. 화면 모드로 전환합니다.`);
              await prepareHeadlessAfterLogin(account, { force: true });
              continue;
            }
            const shouldRetry =
              /로그인|nidlogin|signin/i.test(String(error.message || "")) &&
              (await this.confirmRetry({ job, account, error }));

            if (!shouldRetry) {
              throw error;
            }

            await resetAccountSessionForRetry(account);

            this.onLog(`${account.label} 로그인에 실패하였습니다. 다시 시도합니다.`);
          }
        }
      }

      this.onLog(`${account.label} 계정 워커를 종료합니다.`);
    };

    const jobsByAccount = new Map();
    for (const job of queue) {
      const account = accounts.find((item) => item.label === job.accountLabel) || accounts[0];
      if (!account) {
        this.onLog(`${job.id}에서 사용할 계정이 없습니다.`);
        continue;
      }
      if (!jobsByAccount.has(account.label)) {
        jobsByAccount.set(account.label, { account, jobs: [] });
      }
      jobsByAccount.get(account.label).jobs.push(job);
    }

    const workers = Array.from(jobsByAccount.values()).map(({ account, jobs }) =>
      processAccountQueue(account, jobs)
    );

    this.onLog(`병렬 계정 워커 수: ${workers.length}`);

    if (workers.length) {
      try {
        await Promise.all(workers);
      } catch (error) {
        this.isRunning = false;
        throw error;
      }
      return;
    }

    let firstPublishedAt = null;

    for (const job of queue) {
      if (!this.isRunning) {
        this.onLog("사용자 요청으로 발행 작업을 중지했습니다.");
        break;
      }

      const account = accounts.find((item) => item.label === job.accountLabel) || accounts[0];
      if (!account) {
        this.onLog(`${job.id}에 사용할 계정이 없습니다.`);
        continue;
      }

      if (!generatedPosts[job.id]?.intermediate) {
        this.onLog(`${job.id} 생성 결과가 없어 발행을 건너뜁니다.`);
        continue;
      }

      if (false && job.publishMode === "scheduled" && firstPublishedAt) {
        const base = new Date(firstPublishedAt);
        const offsetMinutes = Number(job.scheduledOffsetMinutes || job.index * (job.intervalMinutes || 10));
        job.scheduledAt = new Date(base.getTime() + offsetMinutes * 60 * 1000).toISOString();
        this.onLog(`${job.id} 예약 기준 시각을 1번째 글 발행 기준으로 재설정했습니다: ${job.scheduledAt}`);
      }

      let completed = false;
      while (!completed && this.isRunning) {
        try {
          await prepareHeadlessAfterLogin(account);
          const session = await this.openWriter(account);
          this.onLog(`${job.id} 준비 완료: 카테고리=${job.category}, 계정=${account.label}`);
          const publishResult = await this.publishJob(session, account, job, payload, generatedPosts[job.id]);
          if (!firstPublishedAt && job.publishMode === "immediate" && publishResult?.submittedAt) {
            firstPublishedAt = publishResult.submittedAt;
            this.onLog(`1번째 글 실제 발행 시각을 저장했습니다: ${firstPublishedAt}`);
          }
          this.onLog(`💡${job.index + 1}번째 글 임시저장 완료`);
          completed = true;
        } catch (error) {
          if (String(error?.message || "") === "STOP_REQUESTED") {
            this.onLog(`${job.id} 중지 요청으로 현재 작업을 즉시 종료합니다.`);
            completed = true;
            break;
          }
          const shouldRetry =
            /로그인|nidlogin|signin/i.test(String(error.message || "")) &&
            (await this.confirmRetry({ job, account, error }));

          if (!shouldRetry) {
            throw error;
          }

          await resetAccountSessionForRetry(account);

          this.onLog("로그인에 실패하였습니다. 다시 시도합니다.");
        }
      }
    }
  }

  async legacyFetchRecentBlogPostLinksV2(session, account, maxLinks = 3) {
    const blogId = await this.resolveOwnBlogId(session, account);
    if (!blogId) {
      this.onLog("[related] 최신 글 링크 수집 건너뜀: blogId를 찾지 못했습니다.");
      return [];
    }

    const page = await session.context.newPage();
    page.setDefaultTimeout(15000);
    const targetUrl = `https://m.blog.naver.com/${blogId}?tab=1`;

    try {
      await this.safeGoto(
        page,
        targetUrl,
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${session?.key || "session"} fetch-recent-links`
      );
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(800);

      const links = await page.evaluate((expectedBlogId) => {
        const out = [];
        const seen = new Set();
        const push = (href) => {
          try {
            const absolute = new URL(String(href || "").trim(), window.location.href).toString();
            if (!/PostView\.naver/i.test(absolute)) {
              return;
            }
            if (
              expectedBlogId &&
              !absolute.includes(`blogId=${expectedBlogId}`) &&
              !absolute.includes(`m.blog.naver.com/${expectedBlogId}/`)
            ) {
              return;
            }
            if (seen.has(absolute)) {
              return;
            }
            seen.add(absolute);
            out.push(absolute);
          } catch {
          }
        };

        const cards = Array.from(document.querySelectorAll("div.card__reUkU"));
        for (const card of cards) {
          const primary =
            card.querySelector("a.link__Vqgpc[href]") ||
            card.querySelector("a.link__Awlz5[href]") ||
            card.querySelector("a[href*='PostView.naver'][href]");
          if (!primary) {
            continue;
          }
          push(primary.getAttribute("href"));
          if (out.length >= 10) {
            break;
          }
        }

        if (!out.length) {
          const fallbackNodes = Array.from(
            document.querySelectorAll("a.link__Vqgpc[href], a.link__Awlz5[href], a[href*='PostView.naver'][href]")
          );
          for (const node of fallbackNodes) {
            push(node.getAttribute("href"));
            if (out.length >= 10) {
              break;
            }
          }
        }

        return out;
      }, blogId);

      const normalized = Array.from(
        new Set(
          links
            .map((item) => String(item || "").trim())
            .filter((item) => /^https?:\/\//i.test(item))
        )
      ).slice(0, Math.max(1, Number(maxLinks) || 3));

      this.onLog(`[related] 최신 글 링크 수집 완료: ${normalized.length}건`);
      return normalized;
    } catch (error) {
      this.onLog(`[related] 최신 글 링크 수집 실패: ${error.message}`);
      return [];
    } finally {
      await page.close().catch(() => {});
    }
  }

  async insertPlainLinksList(page, links, accountLabel = "") {
    const validLinks = (links || [])
      .map((item) => String(item || "").trim())
      .filter((item) => /^https?:\/\//i.test(item))
      .slice(0, 3);

    if (!validLinks.length) {
      return;
    }

    await this.prepareBodyInsertionPoint(page);
    for (const link of validLinks) {
      this.ensureNotStopped(accountLabel);
      await page.keyboard.type(`- ${link}`, { delay: 10 });
      await page.keyboard.press("Enter").catch(() => {});
      await page.keyboard.press("Enter").catch(() => {});
    }
    this.onLog(`[related] 일반 텍스트 링크 목록 삽입 완료: ${validLinks.length}건`);
  }

  async legacyInsertRecentLinksSectionV2(page, links, accountLabel = "") {
    const validLinks = (links || [])
      .map((item) => String(item || "").trim())
      .filter((item) => /^https?:\/\//i.test(item))
      .slice(0, 3);

    if (!validLinks.length) {
      this.onLog("[related] 삽입할 최신 글 링크가 없어 섹션을 건너뜁니다.");
      return;
    }

    this.ensureNotStopped(accountLabel);
    await this.moveToNextSection(page);
    await this.typeSubtitle(page, "함께 보면 좋은 글");
    try {
      await this.insertShoppingLinks(page, validLinks, accountLabel);
      this.onLog(`[related] 카드형 링크 삽입 완료: ${validLinks.length}건`);
    } catch (error) {
      this.onLog(`[related] 카드형 링크 삽입 실패, 텍스트 링크로 대체합니다: ${error.message}`);
      await this.insertPlainLinksList(page, validLinks, accountLabel);
    }
  }

  async legacyFetchRecentBlogPostLinksV3(session, account, maxLinks = 3) {
    const blogId = await this.resolveOwnBlogId(session, account);
    const page = await session.context.newPage();
    page.setDefaultTimeout(15000);
    const targetUrl = "https://blog.naver.com/MyBlog.naver";

    try {
      await this.safeGoto(
        page,
        targetUrl,
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${session?.key || "session"} fetch-recent-links-v2`
      );
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(1200);

      const links = await page.evaluate((expectedBlogId) => {
        const out = [];
        const seen = new Set();

        const push = (href) => {
          try {
            const absolute = new URL(String(href || "").trim(), window.location.href).toString();
            const isDesktopPost = /blog\.naver\.com\/[^/?#]+\/\d+/i.test(absolute);
            const isPostView = /PostView\.naver/i.test(absolute);
            if (!isDesktopPost && !isPostView) {
              return;
            }
            if (
              expectedBlogId &&
              !absolute.includes(`blogId=${expectedBlogId}`) &&
              !absolute.includes(`m.blog.naver.com/${expectedBlogId}/`) &&
              !absolute.includes(`blog.naver.com/${expectedBlogId}/`)
            ) {
              return;
            }
            if (seen.has(absolute)) {
              return;
            }
            seen.add(absolute);
            out.push(absolute);
          } catch {
          }
        };

        const items = Array.from(
          document.querySelectorAll("div.blog2_albumlist ul.thumblist li.item, div.blog2_albumlist li.item")
        );
        for (const item of items) {
          const anchor =
            item.querySelector("a.link.pcol2[href]") ||
            item.querySelector("a[href*='blog.naver.com/'][href]") ||
            item.querySelector("a[href*='PostView.naver'][href]");
          if (!anchor) {
            continue;
          }
          push(anchor.getAttribute("href"));
          if (out.length >= 20) {
            break;
          }
        }

        if (!out.length) {
          const fallbackNodes = Array.from(
            document.querySelectorAll(
              "div.blog2_albumlist a.link.pcol2[href], div.blog2_albumlist a[href*='blog.naver.com/'][href], div.blog2_albumlist a[href*='PostView.naver'][href]"
            )
          );
          for (const node of fallbackNodes) {
            push(node.getAttribute("href"));
            if (out.length >= 20) {
              break;
            }
          }
        }

        return out;
      }, blogId);

      const normalized = Array.from(
        new Set(
          links
            .map((item) => String(item || "").trim())
            .filter((item) => /^https?:\/\//i.test(item))
        )
      ).slice(0, Math.max(1, Number(maxLinks) || 3));

      this.onLog(`[related] 최신 글 링크 수집 완료: ${normalized.length}건`);
      return normalized;
    } catch (error) {
      this.onLog(`[related] 최신 글 링크 수집 실패: ${error.message}`);
      return [];
    } finally {
      await page.close().catch(() => {});
    }
  }

  async legacyInsertRecentLinksSectionV3(page, links, accountLabel = "") {
    const validLinks = (links || [])
      .map((item) => String(item || "").trim())
      .filter((item) => /^https?:\/\//i.test(item))
      .slice(0, 3);

    if (!validLinks.length) {
      this.onLog("[related] 삽입할 최신 글 링크가 없어 섹션을 건너뜁니다.");
      return;
    }

    this.ensureNotStopped(accountLabel);
    await this.moveToNextSection(page);
    await this.typeSubtitle(page, "함께 보면 좋은 글");
    try {
      await this.insertShoppingLinks(page, validLinks, accountLabel);
      this.onLog(`[related] 카드형 링크 삽입 완료: ${validLinks.length}건`);
    } catch (error) {
      this.onLog(`[related] 카드형 링크 삽입 실패, 텍스트 링크로 대체합니다: ${error.message}`);
      await this.insertPlainLinksList(page, validLinks, accountLabel);
    }
  }

  async legacyFetchRecentBlogPostLinksV4(session, account, maxLinks = 3) {
    const blogId = await this.resolveOwnBlogId(session, account);
    const page = await session.context.newPage();
    page.setDefaultTimeout(15000);
    const targetUrl = "https://blog.naver.com/MyBlog.naver";

    const getBlogFrame = async () => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const frame =
          page.frames().find((item) => /blog\.naver\.com/i.test(item.url()) && !/MyBlog\.naver/i.test(item.url())) ||
          page.frames().find((item) => /PrologueList\.naver/i.test(item.url())) ||
          page.frames().find((item) => item.name() === "mainFrame");
        if (frame) {
          return frame;
        }
        await page.waitForTimeout(300);
      }
      return null;
    };

    try {
      await this.safeGoto(
        page,
        targetUrl,
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${session?.key || "session"} fetch-recent-links-v3`
      );
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(1200);

      const frame = (await getBlogFrame()) || page.mainFrame();
      const prologueUrl = await frame.evaluate(() => {
        const anchors = Array.from(
          document.querySelectorAll("#blog-menu div.border a[href], #blog-menu a[href]")
        );
        const preferred =
          anchors.find((node) => /프롤로그/.test((node.textContent || "").trim())) ||
          anchors.find((node) => /PrologueList\.naver/i.test(node.getAttribute("href") || ""));
        if (!preferred) {
          return "";
        }
        try {
          return new URL(preferred.getAttribute("href"), window.location.href).toString();
        } catch {
          return "";
        }
      });

      if (!prologueUrl) {
        this.onLog("[related] 프롤로그 링크를 찾지 못했습니다.");
        return [];
      }

      await this.safeGoto(
        page,
        prologueUrl,
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${session?.key || "session"} fetch-recent-links-v3-prologue`
      );
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(1200);

      const prologueFrame = (await getBlogFrame()) || page.mainFrame();
      const links = await prologueFrame.evaluate((expectedBlogId) => {
        const out = [];
        const seen = new Set();

        const push = (href) => {
          try {
            const absolute = new URL(String(href || "").trim(), window.location.href).toString();
            const isDesktopPost = /blog\.naver\.com\/[^/?#]+\/\d+/i.test(absolute);
            const isPostView = /PostView\.naver/i.test(absolute);
            if (!isDesktopPost && !isPostView) {
              return;
            }
            if (
              expectedBlogId &&
              !absolute.includes(`blogId=${expectedBlogId}`) &&
              !absolute.includes(`m.blog.naver.com/${expectedBlogId}/`) &&
              !absolute.includes(`blog.naver.com/${expectedBlogId}/`)
            ) {
              return;
            }
            if (seen.has(absolute)) {
              return;
            }
            seen.add(absolute);
            out.push(absolute);
          } catch {
          }
        };

        const listItems = Array.from(document.querySelectorAll("div.blog2_albumlist ul.thumblist li.item, ul.thumblist li.item, li.item"));
        for (const item of listItems) {
          const anchor =
            item.querySelector("a.link.pcol2[href]") ||
            item.querySelector("a[href*='blog.naver.com/'][href]") ||
            item.querySelector("a[href*='PostView.naver'][href]");
          if (!anchor) {
            continue;
          }
          push(anchor.getAttribute("href"));
          if (out.length >= 20) {
            break;
          }
        }

        if (!out.length) {
          const fallbackNodes = Array.from(
            document.querySelectorAll("a.link.pcol2[href], a[href*='blog.naver.com/'][href], a[href*='PostView.naver'][href]")
          );
          for (const node of fallbackNodes) {
            push(node.getAttribute("href"));
            if (out.length >= 20) {
              break;
            }
          }
        }

        return out;
      }, blogId);

      const normalized = Array.from(
        new Set(
          links
            .map((item) => String(item || "").trim())
            .filter((item) => /^https?:\/\//i.test(item))
        )
      ).slice(0, Math.max(1, Number(maxLinks) || 3));

      this.onLog(`[related] 최신 글 링크 수집 완료: ${normalized.length}건`);
      return normalized;
    } catch (error) {
      this.onLog(`[related] 최신 글 링크 수집 실패: ${error.message}`);
      return [];
    } finally {
      await page.close().catch(() => {});
    }
  }

  async insertRecentLinksSection(page, links, accountLabel = "") {
    const validLinks = (links || [])
      .map((item) => String(item || "").trim())
      .filter((item) => /^https?:\/\//i.test(item))
      .slice(0, 3);

    if (!validLinks.length) {
      this.onLog("[related] 삽입할 최신 글 링크가 없어 섹션을 건너뜁니다.");
      return;
    }

    this.ensureNotStopped(accountLabel);
    await this.moveToNextSection(page);
    await this.typeSubtitle(page, "함께 보면 좋은 글");
    await this.insertPlainLinksList(page, validLinks, accountLabel);
    this.onLog(`[related] 일반 링크 목록 삽입 완료: ${validLinks.length}건`);
  }

  async fetchRecentBlogPostLinks(session, account, maxLinks = 3) {
    const blogId = await this.resolveOwnBlogId(session, account);
    const page = await session.context.newPage();
    page.setDefaultTimeout(15000);
    const targetUrl = "https://blog.naver.com/MyBlog.naver";

    const getBlogFrame = async () => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const frame =
          page.frames().find((item) => /PrologueList\.naver/i.test(item.url())) ||
          page.frames().find((item) => /blog\.naver\.com/i.test(item.url()) && !/MyBlog\.naver/i.test(item.url())) ||
          page.frames().find((item) => item.name() === "mainFrame");
        if (frame) {
          return frame;
        }
        await page.waitForTimeout(300);
      }
      return null;
    };

    try {
      await this.safeGoto(
        page,
        targetUrl,
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${session?.key || "session"} fetch-recent-links-final`
      );
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(1200);

      const frame = (await getBlogFrame()) || page.mainFrame();
      const prologueUrl = await frame.evaluate(() => {
        const anchors = Array.from(document.querySelectorAll("#blog-menu div.border a[href], #blog-menu a[href]"));
        const preferred =
          anchors.find((node) => /프롤로그/.test((node.textContent || "").trim())) ||
          anchors.find((node) => /PrologueList\.naver/i.test(node.getAttribute("href") || ""));
        if (!preferred) {
          return "";
        }
        try {
          return new URL(preferred.getAttribute("href"), window.location.href).toString();
        } catch {
          return "";
        }
      });

      if (!prologueUrl) {
        this.onLog("[related] 프롤로그 링크를 찾지 못했습니다.");
        return [];
      }

      await this.safeGoto(
        page,
        prologueUrl,
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${session?.key || "session"} fetch-recent-links-final-prologue`
      );
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(1200);

      const prologueFrame = (await getBlogFrame()) || page.mainFrame();
      const links = await prologueFrame.evaluate((expectedBlogId) => {
        const out = [];
        const seen = new Set();

        const push = (href) => {
          try {
            const absolute = new URL(String(href || "").trim(), window.location.href).toString();
            const isDesktopPost = /blog\.naver\.com\/[^/?#]+\/\d+/i.test(absolute);
            const isPostView = /PostView\.naver/i.test(absolute);
            if (!isDesktopPost && !isPostView) {
              return;
            }
            if (
              expectedBlogId &&
              !absolute.includes(`blogId=${expectedBlogId}`) &&
              !absolute.includes(`m.blog.naver.com/${expectedBlogId}/`) &&
              !absolute.includes(`blog.naver.com/${expectedBlogId}/`)
            ) {
              return;
            }
            if (seen.has(absolute)) {
              return;
            }
            seen.add(absolute);
            out.push(absolute);
          } catch {
          }
        };

        const listItems = Array.from(
          document.querySelectorAll("div.blog2_albumlist ul.thumblist li.item, ul.thumblist li.item, li.item")
        );
        for (const item of listItems) {
          const anchor =
            item.querySelector("a.link.pcol2[href]") ||
            item.querySelector("a[href*='blog.naver.com/'][href]") ||
            item.querySelector("a[href*='PostView.naver'][href]");
          if (!anchor) {
            continue;
          }
          push(anchor.getAttribute("href"));
          if (out.length >= 20) {
            break;
          }
        }

        if (!out.length) {
          const fallbackNodes = Array.from(
            document.querySelectorAll("a.link.pcol2[href], a[href*='blog.naver.com/'][href], a[href*='PostView.naver'][href]")
          );
          for (const node of fallbackNodes) {
            push(node.getAttribute("href"));
            if (out.length >= 20) {
              break;
            }
          }
        }

        return out;
      }, blogId);

      const normalized = Array.from(
        new Set(
          links
            .map((item) => String(item || "").trim())
            .filter((item) => /^https?:\/\//i.test(item))
        )
      ).slice(0, Math.max(1, Number(maxLinks) || 3));

      this.onLog(`[related] 최신 글 링크 수집 완료: ${normalized.length}건`);
      return normalized;
    } catch (error) {
      this.onLog(`[related] 최신 글 링크 수집 실패: ${error.message}`);
      return [];
    } finally {
      await page.close().catch(() => {});
    }
  }

  async insertRecentLinksSection(page, links, accountLabel = "") {
    const validLinks = (links || [])
      .map((item) => String(item || "").trim())
      .filter((item) => /^https?:\/\//i.test(item))
      .slice(0, 3);

    if (!validLinks.length) {
      this.onLog("[related] together-links skipped: no recent links");
      return;
    }

    this.ensureNotStopped(accountLabel);
    await this.moveToNextSection(page);
    await this.typeSubtitle(page, "\ud568\uaed8 \ubcf4\uba74 \uc88b\uc740 \uae00");
    const csvPath = this.writeRelatedLinksCsv(validLinks, accountLabel);
    const csvLinks = this.readGenericLinksCsv(csvPath).slice(0, 3);
    await this.insertShoppingLinks(page, csvLinks, accountLabel);

    this.onLog(`[related] together-links inserted: ${csvLinks.length}`);
  }

  async fetchRecentBlogPostLinks(session, account, maxLinks = 3) {
    const resolvedBlogId = await this.resolveOwnBlogId(session, account);
    if (!resolvedBlogId) {
      this.onLog("[related] recent-links skipped: missing blogId");
      return [];
    }

    const page = await session.context.newPage();
    page.setDefaultTimeout(15000);
    const targetUrl = "https://blog.naver.com/MyBlog.naver";

    const getBlogFrame = async () => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const frame =
          page.frames().find((item) => /PrologueList\.naver/i.test(item.url())) ||
          page.frames().find((item) => /blog\.naver\.com/i.test(item.url())) ||
          page.frames().find((item) => item.name() === "mainFrame");
        if (frame) {
          return frame;
        }
        await page.waitForTimeout(300);
      }
      return null;
    };

    try {
      await this.safeGoto(
        page,
        targetUrl,
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${session?.key || "session"} fetch-recent-links-final-override`
      );
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(1200);

      const baseFrame = (await getBlogFrame()) || page.mainFrame();
      const framePool = Array.from(new Set([baseFrame, ...page.frames()].filter(Boolean)));

      let prologueUrl = "";
      for (const frame of framePool) {
        prologueUrl = await frame.evaluate(() => {
          const anchors = Array.from(
            document.querySelectorAll(
              "#blog-menu a[href*='PrologueList.naver'], td.nowrap a[href*='PrologueList.naver'], a[href*='PrologueList.naver']"
            )
          );
          const preferred =
            anchors.find((node) => String(node.textContent || "").trim().includes("프롤로그")) ||
            anchors.find((node) => String(node.className || "").includes("itemfont")) ||
            anchors[0];
          if (!preferred) {
            return "";
          }
          try {
            return new URL(preferred.getAttribute("href"), window.location.href).toString();
          } catch {
            return "";
          }
        });
        if (prologueUrl) {
          break;
        }
      }

      if (!prologueUrl) {
        prologueUrl = `https://blog.naver.com/prologue/PrologueList.naver?blogId=${encodeURIComponent(blogId)}&skinType=&skinId=&from=menu`;
      }

      this.onLog(`[related] prologue url: ${prologueUrl}`);

      await this.safeGoto(
        page,
        prologueUrl,
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${session?.key || "session"} fetch-recent-links-final-prologue`
      );
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(1200);

      const extractRecentLinks = async (frame) => {
        return frame.evaluate((expectedBlogId) => {
          const out = [];
          const seen = new Set();

          const push = (href) => {
            try {
              const absolute = new URL(String(href || "").trim(), window.location.href).toString();
              if (!/PostView\.naver/i.test(absolute)) {
                return;
              }
              if (expectedBlogId && !absolute.includes(`blogId=${expectedBlogId}`)) {
                return;
              }
              if (seen.has(absolute)) {
                return;
              }
              seen.add(absolute);
              out.push(absolute);
            } catch {
            }
          };

          const selectors = [
            "td.bcc #prologue a[href*='PostView.naver']",
            "td.bcc a[href*='PostView.naver']",
            "#prologue a[href*='PostView.naver']",
            "a[href*='PostView.naver']"
          ];

          for (const selector of selectors) {
            const nodes = Array.from(document.querySelectorAll(selector));
            for (const node of nodes) {
              push(node.getAttribute("href"));
              if (out.length >= 20) {
                return out;
              }
            }
            if (out.length) {
              return out;
            }
          }

          return out;
        }, blogId);
      };

      const prologueFrame = (await getBlogFrame()) || page.mainFrame();
      const prologueFrames = Array.from(new Set([prologueFrame, ...page.frames()].filter(Boolean)));
      let links = [];
      for (const frame of prologueFrames) {
        links = await extractRecentLinks(frame);
        if (links.length) {
          break;
        }
      }

      const normalized = Array.from(
        new Set(
          links
            .map((item) => String(item || "").trim())
            .filter((item) => /^https?:\/\//i.test(item))
        )
      ).slice(0, Math.max(1, Number(maxLinks) || 3));

      if (!normalized.length) {
        this.onLog(`[related] prologue current url: ${page.url()}`);
      }
      this.onLog(`[related] recent-links found: ${normalized.length}`);
      return normalized;
    } catch (error) {
      this.onLog(`[related] recent-links failed: ${error.message}`);
      return [];
    } finally {
      await page.close().catch(() => {});
    }
  }

  async resolveOwnBlogId(session, account) {
    const cacheKey = session?.key || account?.label || account?.id || "default";
    const cached = this.ownBlogIdCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const fallbackAccountId = String(account?.id || "").trim();
    const page = await session.context.newPage();
    page.setDefaultTimeout(15000);

    try {
      await this.safeGoto(
        page,
        "https://m.blog.naver.com/MyBlog.naver",
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${cacheKey} resolve-own-blog-final`
      );
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(800);

      const fromUrl = this.extractBlogIdFromWriterUrl(page.url());
      const extracted = await page.evaluate(() => {
        const out = [];
        const seen = new Set();

        const push = (href) => {
          try {
            const absolute = new URL(String(href || "").trim(), window.location.href).toString();
            const byQuery = absolute.match(/[?&]blogId=([^&#]+)/i);
            if (byQuery?.[1]) {
              const id = decodeURIComponent(byQuery[1]).trim();
              if (id && !seen.has(id)) {
                seen.add(id);
                out.push(id);
              }
            }
            const byMobilePath = absolute.match(/m\.blog\.naver\.com\/([^/?#]+)/i);
            if (byMobilePath?.[1]) {
              const id = decodeURIComponent(byMobilePath[1]).trim();
              if (id && id.toLowerCase() !== "myblog.naver" && !seen.has(id)) {
                seen.add(id);
                out.push(id);
              }
            }
            const byDesktopPath = absolute.match(/blog\.naver\.com\/([^/?#]+)/i);
            if (byDesktopPath?.[1]) {
              const id = decodeURIComponent(byDesktopPath[1]).trim();
              if (id && id.toLowerCase() !== "myblog.naver" && !seen.has(id)) {
                seen.add(id);
                out.push(id);
              }
            }
          } catch {
          }
        };

        const selectors = [
          "a[href*='blogId=']",
          "a[href*='m.blog.naver.com/']",
          "a[href*='blog.naver.com/']",
          "a[href*='PostList.naver']",
          "a[href*='PostView.naver']"
        ];
        for (const selector of selectors) {
          const nodes = Array.from(document.querySelectorAll(selector));
          for (const node of nodes) {
            push(node.getAttribute("href"));
          }
          if (out.length >= 10) {
            break;
          }
        }
        return out;
      });

      const blogId = fromUrl || extracted[0] || fallbackAccountId || "";
      if (blogId) {
        this.ownBlogIdCache.set(cacheKey, blogId);
      }
      this.onLog(`[related] resolved blogId: ${blogId || "none"}`);
      return blogId;
    } catch (error) {
      this.onLog(`[related] blogId resolve failed: ${error.message}`);
      return fallbackAccountId;
    } finally {
      await page.close().catch(() => {});
    }
  }

  async fetchRecentBlogPostLinks(session, account, maxLinks = 3) {
    const blogId = await this.resolveOwnBlogId(session, account);
    if (!blogId) {
      this.onLog("[related] recent-links skipped: missing blogId");
      return [];
    }

    const page = await session.context.newPage();
    page.setDefaultTimeout(15000);

    const getBlogFrame = async () => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const frame =
          page.frames().find((item) => /blog\.naver\.com/i.test(item.url())) ||
          page.frames().find((item) => item.name() === "mainFrame");
        if (frame) {
          return frame;
        }
        await page.waitForTimeout(300);
      }
      return null;
    };

    try {
      await this.safeGoto(
        page,
        "https://section.blog.naver.com/BlogHome.naver?directoryNo=0&currentPage=1&groupId=0",
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${session?.key || "session"} fetch-recent-links-section-home-final`
      );
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(1200);

      const myBlogUrl = await page
        .locator("#container > div > aside > div > div:nth-child(1) > nav > a:nth-child(1)")
        .evaluate((node) => node.href)
        .catch(() => "");

      if (!myBlogUrl) {
        this.onLog("[related] my-blog link not found");
        return [];
      }

      this.onLog(`[related] my-blog url: ${myBlogUrl}`);

      await this.safeGoto(
        page,
        myBlogUrl,
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${session?.key || "session"} fetch-recent-links-myblog-final`
      );
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(1200);

      const myBlogFrame = (await getBlogFrame()) || page.mainFrame();
      const prologueUrl =
        (await myBlogFrame
          .locator("#blog-menu > div > table > tbody > tr > td.menu1 > ul > li:nth-child(1) > a")
          .evaluate((node) => node.href)
          .catch(() => "")) ||
        `https://blog.naver.com/prologue/PrologueList.naver?blogId=${encodeURIComponent(blogId)}&skinType=&skinId=&from=menu`;

      this.onLog(`[related] prologue url: ${prologueUrl}`);

      await this.safeGoto(
        page,
        prologueUrl,
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${session?.key || "session"} fetch-recent-links-prologue-final`
      );
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(1200);

      const extractLinks = async (frame) => {
        return frame.evaluate((expectedBlogId) => {
          const selectors = [
            "#prologue > dl > dd.pro_sy1 a[href*='PostView.naver']",
            "#prologue > dl > dd.pro_sy4 > div:nth-child(1) > ul a[href*='PostView.naver']",
            "#prologue > dl > dd.pro_sy4 > div:nth-child(2) > ul a[href*='PostView.naver']",
            "#prologue > dl > dd.pro_sy4 > div:nth-child(3) > ul a[href*='PostView.naver']",
            "#prologue > dl > dd.pro_sy2_1 > div:nth-child(1) > ul a[href*='PostView.naver']",
            "#prologue > dl > dd.pro_sy2_1 > div:nth-child(2) > ul a[href*='PostView.naver']",
            "#prologue > dl > dd.pro_sy2_1 > div:nth-child(3) > ul a[href*='PostView.naver']",
            "td.bcc #prologue a[href*='PostView.naver']",
            "a[href*='PostView.naver']"
          ];

          const out = [];
          const seen = new Set();

          const push = (href) => {
            try {
              const absolute = new URL(String(href || "").trim(), window.location.href).toString();
              if (!/PostView\.naver/i.test(absolute)) {
                return;
              }
              if (expectedBlogId && !absolute.includes(`blogId=${expectedBlogId}`)) {
                return;
              }
              if (seen.has(absolute)) {
                return;
              }
              seen.add(absolute);
              out.push(absolute);
            } catch {
            }
          };

          for (const selector of selectors) {
            const nodes = Array.from(document.querySelectorAll(selector));
            for (const node of nodes) {
              push(node.getAttribute("href"));
            }
            if (out.length) {
              break;
            }
          }

          return out;
        }, blogId);
      };

      const prologueFrame = (await getBlogFrame()) || page.mainFrame();
      const candidateFrames = Array.from(new Set([prologueFrame, ...page.frames()].filter(Boolean)));
      let links = [];
      for (const frame of candidateFrames) {
        links = await extractLinks(frame);
        if (links.length) {
          break;
        }
      }

      if (!links.length) {
        this.onLog(`[related] prologue current url: ${page.url()}`);
        return [];
      }

      const uniqueLinks = Array.from(
        new Set(
          links
            .map((item) => String(item || "").trim())
            .filter((item) => /^https?:\/\//i.test(item))
        )
      );

      for (let index = uniqueLinks.length - 1; index > 0; index -= 1) {
        const swapIndex = Math.floor(Math.random() * (index + 1));
        [uniqueLinks[index], uniqueLinks[swapIndex]] = [uniqueLinks[swapIndex], uniqueLinks[index]];
      }

      const selected = uniqueLinks.slice(0, Math.max(1, Number(maxLinks) || 3));
      this.onLog(`[related] recent-links found: ${selected.length}`);
      return selected;
    } catch (error) {
      this.onLog(`[related] recent-links failed: ${error.message}`);
      return [];
    } finally {
      await page.close().catch(() => {});
    }
  }

  async fetchRecentBlogPostLinks(session, account, maxLinks = 3) {
    const resolvedBlogId = await this.resolveOwnBlogId(session, account);
    if (!resolvedBlogId) {
      this.onLog("[related] recent-links skipped: missing blogId");
      return [];
    }

    const sectionPage = await session.context.newPage();
    sectionPage.setDefaultTimeout(15000);

    try {
      await this.safeGoto(
        sectionPage,
        "https://section.blog.naver.com/BlogHome.naver?directoryNo=0&currentPage=1&groupId=0",
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${session?.key || "session"} together-links-section-home-click`
      );
      await sectionPage.waitForLoadState("networkidle").catch(() => {});
      await sectionPage.waitForTimeout(1200);

      const myBlogSelector = "#container > div > aside > div > div:nth-child(1) > nav > a:nth-child(1)";
      const popupPromise = session.context.waitForEvent("page", { timeout: 5000 }).catch(() => null);
      await sectionPage.locator(myBlogSelector).click().catch(() => {});
      let myBlogPage = await popupPromise;
      if (!myBlogPage) {
        myBlogPage = sectionPage;
      }

      await myBlogPage.waitForLoadState("domcontentloaded").catch(() => {});
      await myBlogPage.waitForLoadState("networkidle").catch(() => {});
      await myBlogPage.waitForTimeout(1200);
      await myBlogPage
        .locator("#personalNoticeLayer > div > div.popup_da_layer > div > div.popup_da_btn_area > button")
        .click({ timeout: 2000 })
        .catch(() => {});
      await myBlogPage.waitForTimeout(300).catch(() => {});
      this.onLog(`[related] my-blog current url: ${myBlogPage.url()}`);
      const activeBlogId = this.extractBlogIdFromWriterUrl(myBlogPage.url()) || resolvedBlogId;
      this.onLog(`[related] active blogId: ${activeBlogId}`);

      const mobileUrl = myBlogPage.url().replace("https://blog.naver.com/", "https://m.blog.naver.com/");
      this.onLog(`[related] mobile-blog url: ${mobileUrl}`);

      await this.safeGoto(
        myBlogPage,
        mobileUrl,
        { waitUntil: "domcontentloaded", timeout: 30000 },
        `${session?.key || "session"} together-links-mobile-blog`
      );
      await myBlogPage.waitForLoadState("networkidle").catch(() => {});
      await myBlogPage.waitForTimeout(1200);

      const links = await myBlogPage.evaluate((expectedBlogId) => {
        const selectors = [
          "#contentslist_block > div.list_block__XlpUJ > div > div.list__A6ta5 > ul > li:nth-child(1) > div:nth-child(1) > div:nth-child(2) > div.text_area__mOuKZ > a",
          "#contentslist_block > div.list_block__XlpUJ > div > div.list__A6ta5 > ul > li:nth-child(1) > div:nth-child(2) > div:nth-child(2) > div.thumb_area__IdmrJ > a",
          "#contentslist_block > div.list_block__XlpUJ > div > div.list__A6ta5 > ul > li:nth-child(2) > div:nth-child(1) > div:nth-child(2) > div.thumb_area__IdmrJ > a",
          "#contentslist_block > div.list_block__XlpUJ > div > div.list__A6ta5 > ul > li:nth-child(2) > div:nth-child(2) > div:nth-child(2) > div.thumb_area__IdmrJ > a"
        ];

        const out = [];
        const seen = new Set();

        const push = (href) => {
          try {
            const absolute = new URL(String(href || "").trim(), window.location.href).toString();
            if (!/PostView\.naver/i.test(absolute)) {
              return;
            }
            if (
              expectedBlogId &&
              !absolute.includes(`blogId=${expectedBlogId}`) &&
              !absolute.includes(`m.blog.naver.com/${expectedBlogId}/`)
            ) {
              return;
            }
            if (seen.has(absolute)) {
              return;
            }
            seen.add(absolute);
            out.push(absolute);
          } catch {
          }
        };

        for (const selector of selectors) {
          const anchor = document.querySelector(selector);
          if (anchor) {
            push(anchor.getAttribute("href"));
          }
        }

        return out;
      }, activeBlogId);

      if (!links.length) {
        this.onLog(`[related] mobile-blog current url: ${myBlogPage.url()}`);
        this.onLog("[related] recent-links found: 0");
        return [];
      }

      const uniqueLinks = Array.from(
        new Set(
          links
            .map((item) => String(item || "").trim())
            .filter((item) => /^https?:\/\//i.test(item))
        )
      );

      for (let index = uniqueLinks.length - 1; index > 0; index -= 1) {
        const swapIndex = Math.floor(Math.random() * (index + 1));
        [uniqueLinks[index], uniqueLinks[swapIndex]] = [uniqueLinks[swapIndex], uniqueLinks[index]];
      }

      const selected = uniqueLinks.slice(0, Math.max(1, Number(maxLinks) || 3));
      this.onLog(`[related] recent-links found: ${selected.length}`);
      return selected;
    } catch (error) {
      this.onLog(`[related] recent-links failed: ${error.message}`);
      return [];
    } finally {
      await sectionPage.close().catch(() => {});
    }
  }

  writeRelatedLinksCsv(links, accountLabel = "") {
    const folder = path.join(this.baseDir, "storage", "related-links");
    fs.mkdirSync(folder, { recursive: true });
    const safeAccount = String(accountLabel || "default").replace(/[^\w.-]+/g, "_");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filePath = path.join(folder, `related_links_${safeAccount}_${stamp}.csv`);
    const rows = ["link", ...links.map((item) => `"${String(item || "").replace(/"/g, '""')}"`)];
    fs.writeFileSync(filePath, `${rows.join("\n")}\n`, "utf8");
    this.onLog(`[related] csv saved: ${filePath}`);
    return filePath;
  }

  readGenericLinksCsv(filePath) {
    try {
      if (!filePath || !fs.existsSync(filePath)) {
        return [];
      }
      const text = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
      const rows = text.split(/\r?\n/).slice(1);
      const links = [];
      for (const row of rows) {
        const cell = String(row || "").trim().replace(/^"|"$/g, "").replace(/""/g, '"');
        if (/^https?:\/\//i.test(cell)) {
          links.push(cell);
        }
      }
      this.onLog(`[related] csv loaded: ${links.length}`);
      return links;
    } catch (error) {
      this.onLog(`[related] csv load failed: ${error.message}`);
      return [];
    }
  }

  stop() {
    this.isRunning = false;
  }

  stopAccount(accountLabel) {
    if (!accountLabel) {
      this.stop();
      return;
    }
    this.stoppedAccounts.add(accountLabel);
  }

  async closeAll() {
    for (const session of this.sessions.values()) {
      await this.closeSession(session);
    }
    this.sessions.clear();
  }
}

module.exports = {
  PlaywrightRunner
};
