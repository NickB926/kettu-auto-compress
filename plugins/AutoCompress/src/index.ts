import { logger } from "@vendetta";

import { ensureSettings } from "./config";
import { patchUploader } from "./patch";
import { mountProgressHost } from "./progress";
import SettingsPanel from "./SettingsPanel";

const unpatches: Array<() => void> = [];

export default {
  onLoad: () => {
    ensureSettings();
    unpatches.push(patchUploader());
    unpatches.push(mountProgressHost());
    logger.log(
      "[AutoCompress] loaded (Gofile, target",
      ensureSettings().maxMB,
      "MB)"
    );
  },
  onUnload: () => {
    for (const u of unpatches.splice(0)) {
      try {
        u();
      } catch {}
    }
    logger.log("[AutoCompress] unloaded");
  },
  settings: SettingsPanel,
};
