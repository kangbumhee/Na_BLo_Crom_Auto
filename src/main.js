const { app, BrowserWindow, ipcMain, dialog, shell, clipboard } = require("electron");
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");
const iconv = require("iconv-lite");
const { createStore } = require("./account-store");
const { buildQueue } = require("./queue-manager");
const { PlaywrightRunner } = require("./playwright-runner");
const { ContentService } = require("./content-service");
const { TrendService } = require("./trend-service");
const { CrawlerService } = require("./crawler-service");
const { ImageService } = require("./image-service");
const { BrandConnectService } = require("./brand-connect-service");
const { ShortentsService } = require("./shortents-service");

let mainWindow;
let store;
let runner;
let contentService;
let trendService;
let crawlerService;
let imageService;
let brandConnectService;
let shortentsService;

const TRIAL_DURATION_MS = 3 * 24 * 60 * 60 * 1000;
const UNLIMITED_LICENSE_KEYS = [
  "AHDN-UNL-6K2Q-9M7P",
  "AHDN-UNL-T4VX-3R8C",
  "AHDN-UNL-P9ZW-7H5L"
];

function normalizeHttpUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  if (!value) {
    return "";
  }
  try {
    const parsed = new URL(value);
    if (!/^https?:$/i.test(parsed.protocol)) {
      return "";
    }
    return parsed.toString();
  } catch {
    return "";
  }
}

function normalizeShoppingConnectLink(rawUrl) {
  const normalized = normalizeHttpUrl(rawUrl);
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

function formatRemaining(ms) {
  const safe = Math.max(0, Number(ms) || 0);
  const total = Math.floor(safe / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function normalizeLicense(settings = {}) {
  const raw = settings?.license || {};
  const mode = raw.mode === "unlimited" ? "unlimited" : raw.mode === "trial" ? "trial" : "none";
  const trialStartedAt = Number(raw.trialStartedAt || 0);
  const trialEndsAt = Number(raw.trialEndsAt || 0);
  const activatedAt = Number(raw.activatedAt || 0);
  const activatedKey = String(raw.activatedKey || "");
  const trialOfferShown = Boolean(raw.trialOfferShown);

  return {
    mode,
    trialStartedAt,
    trialEndsAt,
    activatedAt,
    activatedKey,
    trialOfferShown
  };
}

function buildLicenseStatus(settings = {}) {
  const now = Date.now();
  const license = normalizeLicense(settings);

  if (license.mode === "unlimited") {
    return {
      ...license,
      active: true,
      expired: false,
      remainingMs: Number.MAX_SAFE_INTEGER,
      remainingText: "무제한",
      message: "무제한 라이센스 활성화"
    };
  }

  if (license.mode === "trial" && license.trialEndsAt > 0) {
    const remainingMs = Math.max(0, license.trialEndsAt - now);
    const active = remainingMs > 0;
    return {
      ...license,
      active,
      expired: !active,
      remainingMs,
      remainingText: formatRemaining(remainingMs),
      message: active ? "체험판 사용 중" : "체험판이 만료되었습니다"
    };
  }

  return {
    ...license,
    active: false,
    expired: false,
    remainingMs: 0,
    remainingText: "00:00:00",
    message: "라이센스 필요"
  };
}

function ensureLicensed(featureName = "기능") {
  const status = buildLicenseStatus(store?.loadSettings?.() || {});
  if (status.active) {
    return status;
  }
  if (status.mode === "trial" && status.expired) {
    throw new Error(`체험판이 만료되었습니다. 라이센스 키를 입력하세요. (${featureName})`);
  }
  throw new Error(`라이센스가 필요합니다. 체험판을 시작하거나 라이센스 키를 입력하세요. (${featureName})`);
}

function resolveReleaseBaseDir() {
  if (app.isPackaged) {
    return path.resolve(path.dirname(process.execPath || ""));
  }
  return path.resolve(__dirname, "..", "release");
}

async function openUrlInChrome(url) {
  const chromeCandidates = [
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
    process.env["PROGRAMFILES(X86)"] &&
      path.join(process.env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe"),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")
  ].filter(Boolean);

  for (const chromePath of chromeCandidates) {
    if (!fs.existsSync(chromePath)) {
      continue;
    }
    await new Promise((resolve, reject) => {
      const child = spawn(chromePath, [url], {
        detached: true,
        stdio: "ignore"
      });
      child.on("error", reject);
      child.unref();
      resolve();
    });
    return { opened: true, mode: "chrome", path: chromePath };
  }

  await shell.openExternal(url);
  return { opened: true, mode: "default-browser" };
}

function decodeCsvBuffer(buffer) {
  const utf8 = buffer.toString("utf8").replace(/^\uFEFF/, "");
  if (!utf8.includes("\uFFFD")) {
    return utf8;
  }

  return iconv.decode(buffer, "cp949").replace(/^\uFEFF/, "");
}

function extractFirstCell(row) {
  const trimmed = String(row || "").trim().replace(/^\uFEFF/, "");
  if (!trimmed) {
    return "";
  }

  const delimiter = trimmed.includes("\t")
    ? "\t"
    : trimmed.includes(";")
      ? ";"
      : ",";

  return trimmed
    .split(delimiter)[0]
    ?.trim()
    .replace(/^"|"$/g, "")
    .replace(/^\uFEFF/, "");
}

function parseCsvLinks(files) {
  const links = new Set();
  const fileNames = [];

  for (const file of files) {
    const fileName = typeof file === "string" ? path.basename(file) : file?.name || "";
    const filePath = typeof file === "string" ? file : file?.path || "";
    const fileContent = typeof file === "object" ? file?.content || "" : "";

    if (!fileName.toLowerCase().endsWith(".csv") && !filePath.toLowerCase().endsWith(".csv")) {
      continue;
    }

    fileNames.push(fileName || path.basename(filePath));

    let text = "";
    if (fileContent) {
      text = String(fileContent).replace(/^\uFEFF/, "");
    } else if (filePath && fs.existsSync(filePath)) {
      text = decodeCsvBuffer(fs.readFileSync(filePath));
    } else {
      continue;
    }

    const rows = text.split(/\r?\n/);
    for (let index = 1; index < rows.length; index += 1) {
      const cell = extractFirstCell(rows[index]);
      const link = normalizeShoppingConnectLink(cell);
      if (link) {
        links.add(link);
      }
    }
  }

  return {
    shoppingLinks: Array.from(links),
    shoppingCsvFiles: fileNames
  };
}

function shuffleArray(items) {
  const next = [...items];
  for (let index = next.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [next[index], next[swapIndex]] = [next[swapIndex], next[index]];
  }
  return next;
}

function normalizeArticleUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    url.hash = "";
    const keepParams = ["logNo", "blogId", "article_id", "articleId", "aid", "oid", "sid1"];
    const kept = [];
    for (const key of keepParams) {
      const v = url.searchParams.get(key);
      if (v) {
        kept.push([key, v]);
      }
    }
    kept.sort((a, b) => a[0].localeCompare(b[0]));
    const query = kept.length
      ? `?${kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
      : "";
    const pathname = url.pathname.replace(/\/+$/, "");
    return `${url.origin}${pathname}${query}`.toLowerCase();
  } catch (_) {
    return raw.split("#")[0].replace(/\/+$/, "").toLowerCase();
  }
}

function normalizeImageFolderName(value) {
  return String(value || "")
    .replace(/\s+/g, "_")
    .replace(/[^\p{L}\p{N}_]/gu, "")
    .slice(0, 80);
}

function resolvePreviewImageFolder(baseDir, category, title) {
  const folder = normalizeImageFolderName(`${category}_${title}`);
  return path.join(baseDir, folder);
}

function emitLog(message) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("runner:log", message);
  }

  if (store) {
    store.appendLog(message);
  }
}

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function prepareCategoryPool(category, requiredCount) {
  emitLog(`[${category}] 카테고리 수집을 시작합니다.`);
  const candidates = await withTimeout(
    trendService.fetchCategory(category),
    45000,
    `${category} trend fetch`
  ).catch((error) => {
    emitLog(`[${category}] 카테고리 수집 실패: ${error.message}`);
    return [];
  });

  emitLog(
    `[${category}] 기사 후보 ${candidates.length}건을 찾았습니다. 요청한 본문 수집 목표는 ${requiredCount}건입니다.`
  );

  const crawled = [];
  for (const candidate of candidates) {
    if (crawled.length >= requiredCount) {
      break;
    }

    const article = await withTimeout(
      crawlerService.crawlCandidate(candidate),
      60000,
      `${category} crawl`
    ).catch((error) => {
      emitLog(`[${category}] 기사 수집 실패: ${error.message}`);
      return null;
    });

    if (article) {
      crawled.push(article);
      emitLog(`[${category}] 수집 성공: ${article.title}`);
    }
  }

  emitLog(`[${category}] 사용 가능한 기사 ${crawled.length}건을 확보했습니다.`);
  return crawled;
}

async function collectArticlePreviews(queue, excludedUrls = []) {
  const previews = [];
  const candidatePools = new Map();
  const excludedSet = new Set((excludedUrls || []).map((url) => String(url || "").trim()).filter(Boolean));
  const requiredCounts = queue.reduce((accumulator, job) => {
    accumulator[job.category] = (accumulator[job.category] || 0) + 1;
    return accumulator;
  }, {});

  for (const [category, requiredCount] of Object.entries(requiredCounts)) {
    emitLog(`[${category}] 기사 미리보기를 준비합니다.`);
    const candidates = await withTimeout(
      trendService.fetchCategory(category),
      45000,
      `${category} preview fetch`
    ).catch((error) => {
      emitLog(`[${category}] 기사 미리보기 수집 실패: ${error.message}`);
      return [];
    });

    const filteredCandidates = candidates.filter((candidate) => !excludedSet.has(String(candidate?.url || "").trim()));
    candidatePools.set(category, filteredCandidates.slice(0, requiredCount));
    emitLog(`[${category}] 기사 미리보기 후보 ${Math.min(candidates.length, requiredCount)}건을 준비했습니다.`);
  }

  for (const job of queue) {
    const pool = candidatePools.get(job.category) || [];
    const candidate = pool.shift() || null;
    if (!candidate) {
      continue;
    }

    const previewDetails = await withTimeout(
      crawlerService.previewCandidate(candidate),
      20000,
      `${job.category} preview`
    ).catch(() => null);
    const suggestedKeywords = previewDetails?.suggestedKeywords || crawlerService.deriveImageKeywords(candidate);
    const mergedKeywords = Array.isArray(suggestedKeywords) && suggestedKeywords.length
      ? suggestedKeywords
      : Array.isArray(candidate?.suggestedKeywords)
        ? candidate.suggestedKeywords
        : crawlerService.deriveImageKeywords(candidate);
    previews.push({
      jobId: job.id,
      category: job.category,
      title: previewDetails?.title || candidate.title,
      excerpt: previewDetails?.excerpt || "",
      url: candidate.url,
      imageFolderPath: "",
      suggestedKeywords: mergedKeywords,
      selectedKeywords: mergedKeywords,
      excludedUrls: [candidate.url]
    });
  }

  return previews;
}

async function fetchReplacementPreview(category, excludedUrls = []) {
  emitLog(`[${category}] 대체 기사 후보를 찾습니다.`);
  const candidates = await withTimeout(
    trendService.fetchCategory(category),
    45000,
    `${category} replacement fetch`
  ).catch((error) => {
    emitLog(`[${category}] 대체 기사 수집 실패: ${error.message}`);
    return [];
  });

  const excludeSet = new Set((excludedUrls || []).map(normalizeArticleUrl).filter(Boolean));
  const candidate =
    candidates.find((item) => {
      const normalized = normalizeArticleUrl(item?.url);
      return normalized && !excludeSet.has(normalized);
    }) || null;
  if (!candidate) {
    return null;
  }

  const preview = await crawlerService.previewCandidate(candidate).catch(() => null);

  return {
    category,
    title: preview?.title || candidate.title,
    url: preview?.url || candidate.url,
    excerpt: preview?.excerpt || "",
    suggestedKeywords:
      (Array.isArray(candidate?.suggestedKeywords) && candidate.suggestedKeywords.length
        ? candidate.suggestedKeywords
        : crawlerService.deriveImageKeywords(candidate)),
    selectedKeywords: Array.isArray(candidate?.suggestedKeywords) ? candidate.suggestedKeywords : []
  };
}

async function buildGeneratedPosts(queue, settings, articleSelections = []) {
  const generatedPosts = {};
  const selectionMap = new Map(
    (articleSelections || []).map((selection) => [selection.jobId, selection])
  );

  imageService.setImageBaseDir(settings.imageBaseDir || "");
  emitLog(
    `이미지 저장 경로: ${
      settings.imageBaseDir || path.join(crawlerService.projectRoot, "storage", "images")
    }`
  );

  const processJob = async (job) => {
    const sourceJobId = job.sourceJobId || job.id;
    const selected = selectionMap.get(sourceJobId) || null;
    let article = null;

    emitLog(
      `[${job.category}][${job.accountLabel || "preview"}] 생성 작업을 시작합니다: ${job.id} (source=${sourceJobId})`
    );

    if (selected?.url && selected?.title) {
      emitLog(`[${job.category}][${job.accountLabel || "preview"}] 선택 기사 수집을 시작합니다: ${selected.title}`);
      emitLog(`[${job.category}] 사용자가 선택한 기사로 수집합니다: ${selected.title}`);
      article = await withTimeout(
        crawlerService.crawlCandidate({
          category: job.category,
          title: selected.title,
          url: selected.url
        }, {
          allowDuplicate: true,
          imageNamespace: job.accountLabel || ""
        }),
        60000,
        `${job.category} selected crawl`
      ).catch((error) => {
        emitLog(`[${job.category}][${job.accountLabel || "preview"}] 선택 기사 수집 실패: ${error.message}`);
        emitLog(`[${job.category}] 선택 기사 수집 실패: ${error.message}`);
        return null;
      });

      if (article) {
        article.manualImageKeywords = Array.isArray(selected.selectedKeywords)
          ? selected.selectedKeywords.map((item) => String(item || "").trim()).filter(Boolean)
          : [];
      }
    } else {
      const categoryPool = await prepareCategoryPool(job.category, 1);
      article = categoryPool.shift() || null;
    }

    if (!article) {
      emitLog(`[${job.category}][${job.accountLabel || "preview"}] 기사 확보 실패`);
      emitLog(`[${job.category}] 실제 수집 결과가 부족해 이번 작업은 건너뜁니다.`);
      return null;
    }

    emitLog(`[${job.category}][${job.accountLabel || "preview"}] 기준 기사 선택: ${article.title}`);
    emitLog(`[${job.category}] 기준 기사 선택: ${article.title}`);
    emitLog(`[${job.category}][${job.accountLabel || "preview"}] 비서2 이미지 수집을 시작합니다.`);
    emitLog(`[${job.category}] 비서2 이미지 수집을 시작합니다.`);
    const enrichedArticle = await imageService.prepareImageSet(article, [], 5);
    emitLog(`[${job.category}][${job.accountLabel || "preview"}] 이미지 수집 결과: ${(enrichedArticle.images || []).length}장`);

    emitLog(
      `[${job.category}][${job.accountLabel || "preview"}] 비서2 이미지 수집 결과: ${
        (enrichedArticle.images || []).length
      }장`
    );
    if ((enrichedArticle.images || []).length < 1) {
      emitLog(`[${job.category}][${job.accountLabel || "preview"}] 이미지 부족으로 생성 중단`);
      emitLog(`[${job.category}] 이미지 5장을 확보하지 못해 이번 작업은 건너뜁니다.`);
      return null;
    }

    const randomizedLinks = shuffleArray(
      (settings.shoppingLinks || [])
        .map((item) => normalizeShoppingConnectLink(item))
        .filter(Boolean)
    );
    emitLog(`[${job.category}][${job.accountLabel || "preview"}] Gemini 재생성을 시작합니다.`);
    emitLog(`[${job.category}] CSV 링크 ${randomizedLinks.length}개를 불러왔습니다.`);
    emitLog(`[${job.category}] Gemini 재생성을 시작합니다.`);

    const request = {
      ...enrichedArticle,
      shoppingLinks: randomizedLinks,
      accountContext: {
        label: job.accountLabel,
        variantSeed: `${job.accountLabel}:${sourceJobId}`
      }
    };

    const generated = await withTimeout(
      contentService.generate(settings, request),
      Number(settings.geminiTimeoutMs || 150000),
      `${job.category} gemini generate`
    ).catch((error) => {
      emitLog(`[${job.category}][${job.accountLabel || "preview"}] Gemini 실패: ${error.message}`);
      emitLog(`[${job.category}] Gemini 재생성 실패: ${error.message}`);
      return null;
    });

    if (!generated?.intermediate) {
      emitLog(`[${job.category}][${job.accountLabel || "preview"}] 생성 결과 없음`);
      emitLog(`[${job.category}] 생성 결과가 없어 이번 작업은 건너뜁니다.`);
      return null;
    }

    imageService.saveGeneratedPost(enrichedArticle, generated, job.accountLabel);
    emitLog(`[${job.category}][${job.accountLabel || "preview"}] 재생성 완료: ${generated.intermediate.title || "제목 없음"}`);
    emitLog(`[${job.category}] 재생성 완료: ${generated.intermediate.title || "제목 없음"}`);
    emitLog(`[${job.category}] 발행에 사용할 이미지 폴더: ${imageService.resolveBundleDir(enrichedArticle)}`);
    return { jobId: job.id, generated };
  };

  const jobsByAccount = new Map();
  queue.forEach((job) => {
    const key = job.accountLabel || "preview";
    if (!jobsByAccount.has(key)) {
      jobsByAccount.set(key, []);
    }
    jobsByAccount.get(key).push(job);
  });

  const processAccountGeneration = async (accountLabel, jobs) => {
    emitLog(`[generation][${accountLabel}] 생성 워커를 시작합니다. 작업 ${jobs.length}건`);
    for (const job of jobs) {
      const result = await processJob(job);
      if (result) {
        generatedPosts[result.jobId] = result.generated;
      }
    }
    emitLog(`[generation][${accountLabel}] 생성 워커를 종료합니다.`);
  };

  await Promise.all(
    Array.from(jobsByAccount.entries()).map(([accountLabel, jobs]) =>
      processAccountGeneration(accountLabel, jobs)
    )
  );

  return generatedPosts;
}

function buildSelectedQueue(baseQueue, articleSelections = []) {
  const hasExplicitSelections = Array.isArray(articleSelections);
  const selectionIds = new Set(
    (articleSelections || [])
      .map((selection) => selection?.jobId)
      .filter(Boolean)
  );

  if (!selectionIds.size) {
    return hasExplicitSelections ? [] : baseQueue;
  }

  return baseQueue.filter((job) => selectionIds.has(job.id));
}

function sanitizeAccountKey(label = "") {
  return String(label || "account")
    .replace(/[^\p{L}\p{N}_-]/gu, "_")
    .replace(/\s+/g, "_");
}

function buildExecutionQueueForAccounts(selectedQueue, enabledAccounts = []) {
  if (!enabledAccounts.length) {
    return selectedQueue;
  }

  const expanded = [];
  for (const account of enabledAccounts) {
    selectedQueue.forEach((job, index) => {
      expanded.push({
        ...job,
        id: `${job.id}__${sanitizeAccountKey(account.label)}`,
        sourceJobId: job.id,
        index,
        publishMode: "immediate",
        accountLabel: account.label
      });
    });
  }

  return expanded;
}

function summarizeQueueByAccount(queue = []) {
  const summary = new Map();
  queue.forEach((job) => {
    const key = job.accountLabel || "unassigned";
    summary.set(key, (summary.get(key) || 0) + 1);
  });
  return Array.from(summary.entries())
    .map(([label, count]) => `${label}:${count}`)
    .join(", ");
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 980,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, "..", "renderer", "dist", "index.html"));
}

app.whenReady().then(() => {
  const baseDir = path.join(app.getPath("userData"), "naver-blog-automation");
  const projectRoot = path.resolve(__dirname, "..", "..");
  const releaseBaseDir = resolveReleaseBaseDir();

  store = createStore(baseDir);
  const defaultImageDir = path.join(baseDir, "image");
  fs.mkdirSync(defaultImageDir, { recursive: true });
  const existingSettings = store.loadSettings();
  if (!existingSettings.imageBaseDir) {
    store.saveSettings({ imageBaseDir: defaultImageDir });
  }
  const sanitizedStoredLinks = (existingSettings.shoppingLinks || [])
    .map((item) => normalizeShoppingConnectLink(item))
    .filter(Boolean);
  if (sanitizedStoredLinks.length !== (existingSettings.shoppingLinks || []).length) {
    store.saveSettings({ shoppingLinks: sanitizedStoredLinks });
    emitLog(`[쇼핑 커넥트] 저장된 링크를 정리했습니다. 유효 링크 ${sanitizedStoredLinks.length}건`);
  }
  runner = new PlaywrightRunner({
    baseDir,
    onLog: emitLog,
    confirmRetry: async ({ job, account, error }) => {
      const result = await dialog.showMessageBox(mainWindow, {
        type: "warning",
        buttons: ["다시 시도", "중지"],
        defaultId: 0,
        cancelId: 1,
        message: "로그인에 실패하였습니다. 다시 시도하시겠습니까?",
        detail: `${account?.label || "계정"} / ${job?.id || "job"}\n${error.message || ""}`
      });
      return result.response === 0;
    }
  });
  contentService = new ContentService({ onLog: emitLog });
  trendService = new TrendService({ onLog: emitLog });
  crawlerService = new CrawlerService({ projectRoot, onLog: emitLog });
  imageService = new ImageService({ projectRoot, onLog: emitLog, crawlerService });
  brandConnectService = new BrandConnectService({
    projectRoot,
    outputBaseDir: baseDir,
    clipboard,
    onLog: emitLog
  });
  shortentsService = new ShortentsService({ onLog: emitLog });

  ipcMain.handle("app:load-state", async () => {
    const settings = store.loadSettings();
    return {
      settings,
      accounts: store.loadAccounts(),
      runtime: store.loadRuntime(),
      licenseStatus: buildLicenseStatus(settings)
    };
  });

  ipcMain.handle("license:get-status", async () => {
    const settings = store.loadSettings();
    return buildLicenseStatus(settings);
  });

  ipcMain.handle("license:mark-offer-shown", async () => {
    const settings = store.loadSettings();
    const current = normalizeLicense(settings);
    const merged = await store.saveSettings({
      license: {
        ...current,
        trialOfferShown: true
      }
    });
    return buildLicenseStatus(merged);
  });

  ipcMain.handle("license:start-trial", async () => {
    const settings = store.loadSettings();
    const current = normalizeLicense(settings);
    if (current.mode === "unlimited") {
      return buildLicenseStatus(settings);
    }
    if (current.mode === "trial" && current.trialStartedAt > 0) {
      return buildLicenseStatus(settings);
    }
    const now = Date.now();
    const merged = await store.saveSettings({
      license: {
        ...current,
        mode: "trial",
        trialStartedAt: now,
        trialEndsAt: now + TRIAL_DURATION_MS,
        trialOfferShown: true,
        activatedAt: 0,
        activatedKey: ""
      }
    });
    emitLog("[license] 3일 체험판이 시작되었습니다.");
    return buildLicenseStatus(merged);
  });

  ipcMain.handle("license:activate-key", async (_event, payload) => {
    const rawKey = String(payload?.key || "").trim().toUpperCase();
    if (!rawKey) {
      throw new Error("라이센스 키를 입력하세요.");
    }
    const matched = UNLIMITED_LICENSE_KEYS.includes(rawKey);
    if (!matched) {
      throw new Error("유효하지 않은 라이센스 키입니다.");
    }
    const settings = store.loadSettings();
    const current = normalizeLicense(settings);
    const now = Date.now();
    const merged = await store.saveSettings({
      license: {
        ...current,
        mode: "unlimited",
        activatedAt: now,
        activatedKey: rawKey,
        trialOfferShown: true
      }
    });
    emitLog("[license] 무제한 라이센스가 활성화되었습니다.");
    return buildLicenseStatus(merged);
  });

  ipcMain.handle("app:open-url-in-chrome", async (_event, rawUrl) => {
    const url = normalizeHttpUrl(rawUrl);
    if (!url) {
      throw new Error("유효한 URL이 아닙니다.");
    }
    return openUrlInChrome(url);
  });

  ipcMain.handle("settings:save-gemini-key", async (_event, apiKey) => {
    return store.saveSettings({ geminiApiKey: apiKey || "" });
  });

  ipcMain.handle("settings:save-gemini-settings", async (_event, payload) => {
    const safe = payload || {};
    return store.saveSettings({
      geminiApiKey: String(safe.apiKey || ""),
      geminiModel: String(safe.model || "").trim() || "gemini-3.1-flash-lite-preview"
    });
  });

  ipcMain.handle("settings:choose-image-folder", async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ["openDirectory", "createDirectory"]
    });

    if (result.canceled || !result.filePaths?.length) {
      return { canceled: true, folderPath: "" };
    }

    return { canceled: false, folderPath: result.filePaths[0] };
  });

  ipcMain.handle("settings:choose-csv-files", async () => {
    const settings = store.loadSettings();
    const shopFolder = path.join(releaseBaseDir, "shop");
    const lastFolder = String(settings?.lastBrandConnectCsvFolder || "");
    const defaultPath = fs.existsSync(shopFolder)
      ? shopFolder
      : (lastFolder && fs.existsSync(lastFolder) ? lastFolder : projectRoot);

    const result = await dialog.showOpenDialog(mainWindow, {
      title: "CSV 파일 선택",
      defaultPath,
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "CSV", extensions: ["csv"] }]
    });

    if (result.canceled || !result.filePaths?.length) {
      return { canceled: true, filePaths: [] };
    }

    return { canceled: false, filePaths: result.filePaths };
  });

  ipcMain.handle("settings:save-image-folder", async (_event, folderPath) => {
    const nextPath = folderPath || "";
    if (nextPath) {
      fs.mkdirSync(nextPath, { recursive: true });
    }

    emitLog(`이미지 저장 폴더를 설정했습니다: ${nextPath || "기본 경로 사용"}`);
    return store.saveSettings({ imageBaseDir: nextPath });
  });

  ipcMain.handle("content:generate-sample", async () => {
    ensureLicensed("샘플 생성");
    const settings = store.loadSettings();
    const request = contentService.createSampleRequest("entertainment", settings.shoppingLinks || []);
    const generated = await contentService.generate(settings, request);
    emitLog(`샘플 생성 테스트가 완료됐습니다. 모델: ${generated.model}`);
    return generated;
  });

  ipcMain.handle("accounts:save", async (_event, accounts) => {
    return store.saveAccounts(accounts || []);
  });

  ipcMain.handle("settings:save-csv-files", async (_event, files) => {
    ensureLicensed("CSV 업로드");
    const parsed = parseCsvLinks(files || []);
    emitLog(`CSV 파싱 결과: 파일 ${parsed.shoppingCsvFiles.length}개, 링크 ${parsed.shoppingLinks.length}개`);
    return store.saveSettings(parsed);
  });

  ipcMain.handle("settings:save-brand-connect", async (_event, payload) => {
    ensureLicensed("쇼핑 커넥트 설정");
    const safe = payload || {};
    return store.saveSettings({
      brandConnectKeyword: String(safe.brandConnectKeyword || "").trim()
    });
  });

  ipcMain.handle("brandconnect:collect-links", async (_event, payload) => {
    ensureLicensed("쇼핑 커넥트 링크 수집");
    const settings = store.loadSettings();
    const safe = payload || {};
    const hasKeyword = Object.prototype.hasOwnProperty.call(safe, "keyword");
    const requestedKeyword = hasKeyword ? String(safe.keyword || "").trim() : String(settings.brandConnectKeyword || "").trim();

    const result = await brandConnectService.collectLinks({
      naverId: safe.naverId || settings.brandConnectNaverId || "",
      naverPassword: safe.naverPassword || settings.brandConnectNaverPassword || "",
      keyword: requestedKeyword,
      top100Mode: String(safe.top100Mode || "").trim(),
      maxLinks: Number(safe.maxLinks || 10),
      headless: Boolean(safe.headless),
      imageBaseDir: settings.imageBaseDir || ""
    });
    const filteredLinks = (result.links || [])
      .map((item) => normalizeShoppingConnectLink(item))
      .filter(Boolean);

    const merged = await store.saveSettings({
      shoppingLinks: filteredLinks,
      shoppingCsvFiles: [result.fileName],
      lastBrandConnectCsvPath: result.csvPath,
      lastBrandConnectCsvFolder: result.csvFolder,
      // "전체"는 파일명용 내부 키워드일 뿐, 입력창 기본값으로 저장하지 않는다.
      brandConnectKeyword: requestedKeyword
    });

    return {
      ...result,
      links: filteredLinks,
      settings: merged
    };
  });

  ipcMain.handle("queue:build", async (_event, payload) => {
    ensureLicensed("큐 생성");
    return buildQueue(payload || {});
  });

  ipcMain.handle("articles:preview", async (_event, payload) => {
    ensureLicensed("기사 수집");
    const safePayload = payload || {};
    const settings = store.loadSettings();
    const imageBaseDir = settings.imageBaseDir || path.join(crawlerService.projectRoot, "storage", "images");
    imageService.setImageBaseDir(imageBaseDir);
    trendService.setBenchmarkConfig(safePayload.benchmarkConfig || {});
    trendService.setKeywordBlogConfig?.(safePayload.keywordBlogConfig || {});
    const queue = buildQueue({
      categoryCounts: safePayload.categoryCounts,
      accountLabels: ["preview"]
    });
    const previews = (await collectArticlePreviews(queue, safePayload.excludedUrls || [])).map((item) => ({
      ...item,
      imageFolderPath: resolvePreviewImageFolder(imageBaseDir, item.category, item.title)
    }));
    emitLog(`기사 미리보기 ${previews.length}건을 준비했습니다.`);
    return { queue, previews };
  });

  ipcMain.handle("articles:replacement", async (_event, payload) => {
    ensureLicensed("대체 기사 수집");
    const safePayload = payload || {};
    trendService.setBenchmarkConfig(safePayload.benchmarkConfig || {});
    trendService.setKeywordBlogConfig?.(safePayload.keywordBlogConfig || {});
    const preview = await fetchReplacementPreview(
      safePayload.category,
      safePayload.excludedUrls || []
    );
    if (preview) {
      emitLog(`[${safePayload.category}] 대체 기사 후보를 불러왔습니다: ${preview.title}`);
    } else {
      emitLog(`[${safePayload.category}] 대체 기사 후보를 더 찾지 못했습니다.`);
    }
    return preview;
  });

  ipcMain.handle("app:open-folder", async (_event, folderPath) => {
    const target = String(folderPath || "").trim();
    if (!target) {
      throw new Error("폴더 경로가 없습니다.");
    }
    const resolved = path.resolve(target);
    fs.mkdirSync(resolved, { recursive: true });
    const result = await shell.openPath(resolved);
    if (result) {
      throw new Error(result);
    }
    return { opened: true, path: resolved };
  });

  ipcMain.handle("shortents:fetch", async (_event, payload) => {
    ensureLicensed("실시간 인기글 수집");
    const sectionKey = String(payload?.sectionKey || "").trim();
    return shortentsService.fetchSection(sectionKey);
  });

  ipcMain.handle("queue:start", async (_event, payload) => {
    ensureLicensed("발행 실행");
    const safePayload = payload || {};
    trendService.setBenchmarkConfig(safePayload.benchmarkConfig || {});
    trendService.setKeywordBlogConfig?.(safePayload.keywordBlogConfig || {});
    const publishAction = "draft";
    const enabledAccounts = (safePayload.accounts || []).filter((account) => account?.enabled);
    const previewQueue = buildQueue({
      categoryCounts: safePayload.categoryCounts,
      accountLabels: ["preview"]
    });
    const selectedQueue = buildSelectedQueue(previewQueue, safePayload.articleSelections || []);
    const queue = buildExecutionQueueForAccounts(selectedQueue, enabledAccounts);
    emitLog(`선택된 계정 수: ${enabledAccounts.length}`);
    emitLog(`계정별 실행 큐: ${summarizeQueueByAccount(queue) || "없음"}`);
    const settings = store.loadSettings();

    store.saveRuntime({
      isRunning: true,
      remainingJobs: queue.length,
      nextPublishAt: null,
      logLines: []
    });

    emitLog(`임시 저장 큐가 생성되었습니다. 총 ${queue.length}건`);

    try {
      emitLog("수동 로그인 단계를 먼저 진행합니다.");
      await runner.prepareAccountsForManualLogin(enabledAccounts, {
        backgroundMode: safePayload.backgroundMode !== false,
        headlessMode: Boolean(safePayload.headlessMode)
      });
      emitLog("수동 로그인 확인이 완료되어 원고 생성을 시작합니다.");
      const generatedPosts = await buildGeneratedPosts(queue, settings, safePayload.articleSelections || []);
      emitLog(`재생성 완료 작업 수: ${Object.keys(generatedPosts).length}건`);

        await runner.runQueue({
        queue,
        accounts: enabledAccounts,
        generatedPosts,
        payload: {
          publishAction,
          testMode: safePayload.testMode !== false,
          backgroundMode: safePayload.backgroundMode !== false,
          headlessMode: Boolean(safePayload.headlessMode),
          shoppingLinks: settings.shoppingLinks || []
        }
      });

      return queue;
    } catch (error) {
      emitLog(`큐 실행 실패: ${error.message}`);
      throw error;
    } finally {
      store.saveRuntime({ isRunning: false });
    }
  });

  ipcMain.handle("queue:stop", async (_event, payload) => {
    const accountLabel = payload?.accountLabel || "";
    if (accountLabel) {
      runner.stopAccount(accountLabel);
      store.saveRuntime({ isRunning: false, remainingJobs: 0, nextPublishAt: null });
      emitLog(`${accountLabel} 계정 중지 요청을 접수했습니다.`);
      return { ok: true };
    }
    runner.stop();
    store.saveRuntime({ isRunning: false, remainingJobs: 0, nextPublishAt: null });
    emitLog("중지 요청을 접수했습니다.");
    return { ok: true };
  });

  createWindow();
});

app.on("window-all-closed", async () => {
  if (runner) {
    await runner.closeAll();
  }
  if (process.platform !== "darwin") {
    app.quit();
  }
});
