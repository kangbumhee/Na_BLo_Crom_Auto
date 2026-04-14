const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desktopApp", {
  version: "0.1.0",
  loadState: () => ipcRenderer.invoke("app:load-state"),
  getLicenseStatus: () => ipcRenderer.invoke("license:get-status"),
  startTrial: () => ipcRenderer.invoke("license:start-trial"),
  activateLicenseKey: (key) => ipcRenderer.invoke("license:activate-key", { key }),
  markTrialOfferShown: () => ipcRenderer.invoke("license:mark-offer-shown"),
  saveGeminiApiKey: (apiKey) => ipcRenderer.invoke("settings:save-gemini-key", apiKey),
  saveGeminiSettings: (payload) => ipcRenderer.invoke("settings:save-gemini-settings", payload),
  chooseImageFolder: () => ipcRenderer.invoke("settings:choose-image-folder"),
  chooseCsvFiles: () => ipcRenderer.invoke("settings:choose-csv-files"),
  saveImageFolder: (folderPath) => ipcRenderer.invoke("settings:save-image-folder", folderPath),
  generateSampleContent: () => ipcRenderer.invoke("content:generate-sample"),
  saveAccounts: (accounts) => ipcRenderer.invoke("accounts:save", accounts),
  saveCsvFiles: (files) => ipcRenderer.invoke("settings:save-csv-files", files),
  saveBrandConnectSettings: (payload) => ipcRenderer.invoke("settings:save-brand-connect", payload),
  collectBrandConnectLinks: (payload) => ipcRenderer.invoke("brandconnect:collect-links", payload),
  openUrlInChrome: (url) => ipcRenderer.invoke("app:open-url-in-chrome", url),
  openFolder: (folderPath) => ipcRenderer.invoke("app:open-folder", folderPath),
  buildQueue: (payload) => ipcRenderer.invoke("queue:build", payload),
  previewArticles: (payload) => ipcRenderer.invoke("articles:preview", payload),
  fetchReplacementArticle: (payload) => ipcRenderer.invoke("articles:replacement", payload),
  fetchShortentsSection: (payload) => ipcRenderer.invoke("shortents:fetch", payload),
  startQueue: (payload) => ipcRenderer.invoke("queue:start", payload),
  stopQueue: (payload) => ipcRenderer.invoke("queue:stop", payload),
  onLog: (callback) => {
    ipcRenderer.removeAllListeners("runner:log");
    ipcRenderer.on("runner:log", (_event, message) => callback(message));
  }
});
