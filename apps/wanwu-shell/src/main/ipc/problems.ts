import { ipcMain } from "electron";
import { scanWorkspaceProblemsAsync } from "../workspaceProblems.js";

export function registerProblemsIpc(getRoot: () => string | null): void {
  ipcMain.handle("problems:scan", async () => {
    const root = getRoot();
    if (!root) return { available: false, problems: [], note: "" };
    return scanWorkspaceProblemsAsync(root);
  });
}
