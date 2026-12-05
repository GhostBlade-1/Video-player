const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  onOpenVideo: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("open-video", handler);
    return () => ipcRenderer.removeListener("open-video", handler);
  },
  getPendingFile: () => ipcRenderer.invoke("get-pending-file"),
  media: {
    openDialog: () => ipcRenderer.invoke("media:open-dialog"),
    openPath: (filePath) => ipcRenderer.invoke("media:open-path", filePath),
    probe: (filePath) => ipcRenderer.invoke("media:probe", filePath),
    stopTranscode: () => ipcRenderer.invoke("media:stop-transcode"),
    listSubtitles: (filePath) => ipcRenderer.invoke("media:list-subtitles", filePath),
    extractSubtitle: (filePath, streamIndex) =>
      ipcRenderer.invoke("media:extract-subtitle", filePath, streamIndex),
    findSidecarSubtitles: (filePath) =>
      ipcRenderer.invoke("media:find-sidecar-subtitles", filePath),
  },
  isElectron: true,
});
