import { app } from "electron";
import { isUnsupportedComActivation } from "./lifecycle/notification-activation";

// Electron's toast COM registration can outlive this process. Reject that launch
// before importing the application: no storage, task recovery, windows or locks.
if (
  isUnsupportedComActivation(process.platform, app.isPackaged, process.argv)
) {
  app.exit(0);
} else {
  void import("./bootstrap");
}
