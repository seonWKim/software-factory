// The folder picker behind the dashboard's "Choose folder…" (Settings > Contexts > Add context). The dashboard
// window's preload (preload.cjs) exposes window.gongbang.chooseFolder(), which invokes FOLDER_PICKER; this module
// answers it only for the dashboard's own page (the sending frame's URL is on the dashboard origin), opens the native
// folder picker and returns the first chosen path, or null on Cancel or for any other sender. It does nothing else:
// the path is only typed into the field, and contexts.set still checks the folder.

/** The one channel between the dashboard's preload and this module. */
export const FOLDER_PICKER = "dashboard:choose-folder";

/** True when `url` is a page on `origin`. */
const onOrigin = (url, origin) => {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
};

/** Registers the channel on `ipcMain`; `origin` is the dashboard's origin, such as http://127.0.0.1:4310. */
export function createFolderPicker({ ipcMain, dialog, origin }) {
  ipcMain.handle(FOLDER_PICKER, async (e) => {
    if (!onOrigin(e.senderFrame?.url ?? "", origin)) return null;
    const r = await dialog.showOpenDialog({ properties: ["openDirectory"] });
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
}
