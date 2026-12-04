// The dashboard window's preload. Runs sandboxed (CommonJS, as sandboxed preloads must) and gives the dashboard page
// one function, window.gongbang.chooseFolder(): it asks the main process (./folder-picker.js) for the native folder
// picker and resolves to the chosen absolute path or null. The page gets no other Electron or Node API.
"use strict";
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("gongbang", {
  chooseFolder: () => ipcRenderer.invoke("dashboard:choose-folder"),
});
