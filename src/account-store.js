const fs = require("fs");
const path = require("path");

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (_error) {
    return fallback;
  }
}

function writeJson(filePath, value) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
}

function parseEnvFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const out = {};
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = String(line || "").trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, "");
      out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function setEnvKeyInFile(filePath, key, value) {
  const normalizedKey = String(key || "").trim();
  if (!normalizedKey) return;

  let lines = [];
  try {
    lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  } catch {
    lines = [];
  }

  const encodedValue = String(value || "");
  let found = false;
  const nextLines = lines.map((line) => {
    const raw = String(line || "");
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      return raw;
    }
    const eq = raw.indexOf("=");
    if (eq <= 0) {
      return raw;
    }
    const currentKey = raw.slice(0, eq).trim();
    if (currentKey !== normalizedKey) {
      return raw;
    }
    found = true;
    return `${normalizedKey}=${encodedValue}`;
  });

  if (!found) {
    if (nextLines.length && nextLines[nextLines.length - 1] !== "") {
      nextLines.push("");
    }
    nextLines.push(`${normalizedKey}=${encodedValue}`);
  }

  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, `${nextLines.join("\n").replace(/\n+$/g, "")}\n`, "utf8");
}

function resolveEnvPaths(baseDir) {
  const desktopAppEnv = path.resolve(__dirname, "..", ".env.local");
  const repoEnv = path.resolve(__dirname, "..", "..", ".env.local");
  const userDataEnv = path.resolve(baseDir, ".env.local");
  const exeDirEnv = path.resolve(path.dirname(process.execPath || ""), ".env.local");
  const cwdEnv = path.resolve(process.cwd(), ".env.local");
  return [repoEnv, desktopAppEnv, exeDirEnv, cwdEnv, userDataEnv];
}

function loadEnvSecrets(baseDir) {
  const fileEnv = {};
  for (const envPath of resolveEnvPaths(baseDir)) {
    Object.assign(fileEnv, parseEnvFile(envPath));
  }
  return { ...process.env, ...fileEnv };
}

function buildEnvAccounts(env) {
  const accounts = [];
  for (let i = 1; i <= 10; i += 1) {
    const id = String(env[`NAVER_ACCOUNT_${i}_ID`] || env[`NAVER_ID_${i}`] || "").trim();
    const password = String(
      env[`NAVER_ACCOUNT_${i}_PW`] || env[`NAVER_ACCOUNT_${i}_PASSWORD`] || env[`NAVER_PW_${i}`] || ""
    );
    if (!id && !password) continue;
    accounts.push({
      label: `계정${i}`,
      id,
      password,
      enabled: false
    });
  }
  return accounts;
}

function createStore(baseDir) {
  ensureDir(baseDir);

  const settingsFile = path.join(baseDir, "settings.json");
  const accountsFile = path.join(baseDir, "accounts.json");
  const runtimeFile = path.join(baseDir, "runtime.json");
  const userDataEnvFile = path.join(baseDir, ".env.local");

  return {
    loadSettings() {
      const env = loadEnvSecrets(baseDir);
      const stored = readJson(settingsFile, {
        shoppingLinks: [],
        shoppingCsvFiles: [],
        imageBaseDir: "",
        geminiModel: "gemini-3.1-flash-lite-preview",
        brandConnectNaverId: "",
        brandConnectNaverPassword: "",
        brandConnectKeyword: ""
      });
      return {
        ...stored,
        geminiApiKey: String(env.GEMINI_API_KEY || ""),
        brandConnectNaverId: String(env.BRAND_CONNECT_NAVER_ID || stored.brandConnectNaverId || ""),
        brandConnectNaverPassword: String(env.BRAND_CONNECT_NAVER_PASSWORD || stored.brandConnectNaverPassword || "")
      };
    },

    saveSettings(nextSettings) {
      const current = this.loadSettings();
      const merged = { ...current, ...nextSettings };

      const geminiApiKey =
        typeof nextSettings?.geminiApiKey === "string"
          ? nextSettings.geminiApiKey.trim()
          : String(current.geminiApiKey || "").trim();
      setEnvKeyInFile(userDataEnvFile, "GEMINI_API_KEY", geminiApiKey);
      // 쇼핑 커넥트 ID/PW는 앱에서 파일로 저장하지 않는다.
      setEnvKeyInFile(userDataEnvFile, "BRAND_CONNECT_NAVER_ID", "");
      setEnvKeyInFile(userDataEnvFile, "BRAND_CONNECT_NAVER_PASSWORD", "");

      // 민감 정보는 JSON에 저장하지 않는다.
      delete merged.geminiApiKey;
      delete merged.brandConnectNaverId;
      delete merged.brandConnectNaverPassword;
      delete merged.openLlmImageEnabled;
      delete merged.openLlmImageApiUrl;
      writeJson(settingsFile, merged);
      return this.loadSettings();
    },

    loadAccounts() {
      const saved = readJson(accountsFile, []);
      const env = loadEnvSecrets(baseDir);
      const envAccounts = buildEnvAccounts(env);
      const byLabel = new Map();

      saved.forEach((item) => {
        const label = String(item?.label || "").trim();
        if (!label) return;
        byLabel.set(label, {
          label,
          id: String(item?.id || "").trim(),
          password: String(item?.password || ""),
          enabled: Boolean(item?.enabled)
        });
      });

      envAccounts.forEach((item) => {
        const prev = byLabel.get(item.label) || {
          label: item.label,
          id: "",
          password: "",
          enabled: false
        };
        byLabel.set(item.label, {
          ...prev,
          id: prev.id || item.id,
          password: prev.password || item.password
        });
      });

      return Array.from(byLabel.values());
    },

    saveAccounts(accounts) {
      // ID/PW는 저장하지 않고 enabled / label만 저장한다.
      const sanitized = (accounts || [])
        .map((item) => ({
          label: String(item?.label || "").trim(),
          id: String(item?.id || "").trim(),
          password: String(item?.password || ""),
          enabled: Boolean(item?.enabled)
        }))
        .filter((item) => item.label);
      writeJson(accountsFile, sanitized);
      return this.loadAccounts();
    },

    loadRuntime() {
      return readJson(runtimeFile, {
        isRunning: false,
        remainingJobs: 0,
        nextPublishAt: null,
        logLines: []
      });
    },

    saveRuntime(runtime) {
      const current = this.loadRuntime();
      const merged = { ...current, ...runtime };
      writeJson(runtimeFile, merged);
      return merged;
    },

    appendLog(message) {
      const runtime = this.loadRuntime();
      const nextLogs = [...runtime.logLines, `[${new Date().toISOString()}] ${message}`].slice(-300);
      return this.saveRuntime({ ...runtime, logLines: nextLogs });
    }
  };
}

module.exports = {
  createStore
};
